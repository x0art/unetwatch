"""Domain Deep Dive backend — GET /api/domains/{domain}.

Answers "which client IP accessed this domain, and the analytics for both":
the domain header, the client IPs that reached it (per-client counts,
last_seen, ALLOW/DENY action breakdown), plus domain analytics (top URLs,
hourly timeline, total_requests, unique_ips, enforcements).

Prefers live Elasticsearch (block-pattern or full stream filtered to the
domain's base_url), falls back to the persisted findings table (SQLite)
WHERE base_url matches the domain. Never 500 — degrades to es_online:false /
empty lists.
"""

from collections import defaultdict
from datetime import UTC, datetime

from fastapi import APIRouter, Query

from app.config import get_settings

router = APIRouter(prefix="/api/domains", tags=["domains"])

LIVE_WINDOW_SOURCE = "live Elasticsearch (block-pattern window)"
PERSISTED_SOURCE = "persisted findings (SQLite)"

_DOMAIN_TIME_FIELDS = ("@timestamp", "log_timestamp")


def _normalize_minutes(minutes: int) -> int:
    return {
        "1h": 60, "24h": 1440, "3d": 4320, "7d": 10080,
        "30d": 43200, "90d": 129600, "1y": 525600,
    }.get(minutes, minutes)


def _window_label(minutes: int) -> str:
    if minutes <= 0:
        return "all time"
    if minutes % 1440 == 0:
        return f"{minutes // 1440}d"
    if minutes % 60 == 0:
        return f"{minutes // 60}h"
    return f"{minutes}m"


def _parse_ts(ts: str | None) -> datetime | None:
    if not ts:
        return None
    try:
        parsed = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed


async def _fetch_findings_rows(db, domain: str, minutes: int) -> list[dict]:
    """Every persisted findings row whose base_url matches ``domain``."""
    clause = "WHERE base_url = ?"
    params: list = [domain]
    if minutes > 0:
        clause += " AND log_timestamp >= strftime('%Y-%m-%dT%H:%M:%SZ', 'now', ?)"
        params.append(f"-{minutes} minutes")
    cursor = await db.execute(f"SELECT * FROM findings {clause}", params)
    return [dict(row) for row in await cursor.fetchall()]


async def _aggregate_domain_from_findings(domain: str, minutes: int) -> dict | None:
    """Grade the PERSISTED findings table for one domain — the fallback source.

    Returns None when the domain has no persisted row in the window.
    """
    from app.database import get_db
    from app.routes.analytics import _column_names, _row_is_enforced, _row_is_risk

    db = await get_db()
    try:
        rows = await _fetch_findings_rows(db, domain, minutes)
        if not rows:
            return None
        columns = await _column_names(db)
    finally:
        await db.close()

    has_action_col = "action" in columns

    total_requests = len(rows)
    risk_requests = sum(1 for r in rows if _row_is_risk(r, has_action_col))
    enforcements = sum(1 for r in rows if _row_is_enforced(r, has_action_col))

    # Per-client aggregation from persisted rows.
    clients: dict[str, dict] = {}
    top_urls: dict[str, dict] = {}
    timeline: dict[str, int] = defaultdict(int)

    for r in rows:
        ip = r.get("client_ip") or "unknown"
        c = clients.setdefault(ip, {"client_ip": ip, "requests": 0, "last_seen": None, "allow": 0, "deny": 0})
        c["requests"] += 1
        ts = _parse_ts(r.get("log_timestamp"))
        if c["last_seen"] is None or (ts is not None and ts > c["last_seen"]):
            c["last_seen"] = ts
        action = (r.get("action") or "").strip().upper()
        if action in ("ALLOW", ""):
            c["allow"] += 1
        elif action in ("DENY", "FLAG"):
            c["deny"] += 1

        url = r.get("url") or r.get("base_url") or "unknown"
        u = top_urls.setdefault(url, {"url": url, "count": 0, "last_seen": None})
        u["count"] += 1
        if u["last_seen"] is None or (ts is not None and ts > u["last_seen"]):
            u["last_seen"] = ts

        bucket = None
        for f in _DOMAIN_TIME_FIELDS:
            v = r.get(f)
            if v:
                bucket = str(v)[:13]  # YYYY-MM-DDTHH
                break
        if bucket:
            timeline[bucket] += 1

    client_rows = sorted(
        clients.values(),
        key=lambda c: (-c["requests"], c["client_ip"]),
    )
    for c in client_rows:
        c["last_seen"] = c["last_seen"].isoformat() if c["last_seen"] else None

    url_rows = sorted(
        top_urls.values(),
        key=lambda u: (-u["count"], u["url"]),
    )
    for u in url_rows:
        u["last_seen"] = u["last_seen"].isoformat() if u["last_seen"] else None

    timeline_points = [
        {"bucket": b, "count": n} for b, n in sorted(timeline.items())
    ]

    unique_ips = len(clients)

    return {
        "domain": domain,
        "total_requests": total_requests,
        "unique_ips": unique_ips,
        "enforcements": enforcements,
        "risk_requests": risk_requests,
        "clients": client_rows,
        "top_urls": url_rows,
        "timeline": timeline_points,
        "es_online": False,
        "persisted": True,
    }


async def _aggregate_domain_live(domain: str, minutes: int) -> dict | None:
    """Run the ES query filtered to the domain and aggregate."""
    try:
        import pandas as pd  # noqa: I001

        from app.database import get_db
        from app.services.es_client import es_client
        from app.services.es_fields import get_mode
        from app.services.monitor import (
            build_logs_query,
            get_block_patterns,
            get_whitelist_patterns,
        )
        from app.services.result_processor import apply_filters

        if get_mode() == "UNKNOWN":
            return None

        settings = get_settings()
        db = await get_db()
        try:
            block_patterns = await get_block_patterns(db)
            whitelist_patterns = await get_whitelist_patterns(db)
        finally:
            await db.close()
        if not block_patterns:
            return None

        whitelist_regex = ""
        # Build the block-pattern query narrowed to this domain's base_url via
        # a `search` token — build_logs_query's search runs substring matches
        # over url/client_ip/server_ip, not base_url. Instead we run the full
        # block-pattern frame and filter client-side by base_url == domain so
        # the per-client / top-URL views are exact for the domain.
        reach_query = build_logs_query(
            block_patterns, minutes, settings.es_query_size,
        )

        async with es_client(settings, timeout=30) as es:
            res = await es.search(index=settings.elastic_index, body=reach_query)

        hits = res.get("hits", {}).get("hits", [])
        if not hits:
            return {
                "domain": domain,
                "total_requests": 0,
                "unique_ips": 0,
                "enforcements": 0,
                "risk_requests": 0,
                "clients": [],
                "top_urls": [],
                "timeline": [],
                "es_online": True,
            }

        df = apply_filters(
            pd.DataFrame([h["_source"] for h in hits]),
            whitelist_regex,
            actions=None,
        )
        # Narrow to this exact domain (base_url match).
        if "base_url" in df.columns:
            df = df[df["base_url"].astype(str) == domain]
        total = int(len(df))

        # Enforcements: counted from the already-fetched domain frame (DENY/FLAG
        # rows), exact domain scope, no extra ES round-trip. Keeps the per-domain
        # contract honest — never counts all DENY/FLAG rows across the whole index.
        if "action" in df.columns:
            den_actions = df["action"].fillna("").astype(str).str.strip().str.upper()
            enforcements = int(den_actions.isin(["DENY", "FLAG"]).sum())
        else:
            enforcements = 0

        if total == 0:
            return {
                "domain": domain,
                "total_requests": 0,
                "unique_ips": 0,
                "enforcements": enforcements,
                "risk_requests": 0,
                "clients": [],
                "top_urls": [],
                "timeline": [],
                "es_online": True,
            }

        if "action" in df.columns:
            actions = df["action"].fillna("").astype(str).str.strip().str.upper()
            reach_mask = actions.isin(["ALLOW", ""])
            risk_requests = int(reach_mask.sum())
        else:
            reach_mask = pd.Series(True, index=df.index)
            risk_requests = total

        # Per-client breakdown from the domain frame.
        clients: dict[str, dict] = {}
        top_urls: dict[str, dict] = {}
        timeline: dict[str, int] = defaultdict(int)

        for _, row in df.iterrows():
            ip = str(row.get("client_ip") or "unknown")
            c = clients.setdefault(ip, {"client_ip": ip, "requests": 0, "last_seen": None, "allow": 0, "deny": 0})
            c["requests"] += 1
            ts = _parse_ts(row.get("@timestamp"))
            if c["last_seen"] is None or (ts is not None and ts > c["last_seen"]):
                c["last_seen"] = ts
            action = str(row.get("action") or "").strip().upper()
            if action in ("ALLOW", ""):
                c["allow"] += 1
            elif action in ("DENY", "FLAG"):
                c["deny"] += 1

            url = str(row.get("url") or row.get("base_url") or "unknown")
            u = top_urls.setdefault(url, {"url": url, "count": 0, "last_seen": None})
            u["count"] += 1
            if u["last_seen"] is None or (ts is not None and ts > u["last_seen"]):
                u["last_seen"] = ts

            bucket = None
            for f in _DOMAIN_TIME_FIELDS:
                v = row.get(f)
                if v:
                    bucket = str(v)[:13]
                    break
            if bucket:
                timeline[bucket] += 1

        client_rows = sorted(
            clients.values(),
            key=lambda c: (-c["requests"], c["client_ip"]),
        )
        for c in client_rows:
            c["last_seen"] = c["last_seen"].isoformat() if c["last_seen"] else None

        url_rows = sorted(
            top_urls.values(),
            key=lambda u: (-u["count"], u["url"]),
        )
        for u in url_rows:
            u["last_seen"] = u["last_seen"].isoformat() if u["last_seen"] else None

        timeline_points = [
            {"bucket": b, "count": n} for b, n in sorted(timeline.items())
        ]

        unique_ips = len(clients)

        return {
            "domain": domain,
            "total_requests": total,
            "unique_ips": unique_ips,
            "enforcements": enforcements,
            "risk_requests": risk_requests,
            "clients": client_rows,
            "top_urls": url_rows,
            "timeline": timeline_points,
            "es_online": True,
        }
    except Exception:
        return None


@router.get("/{domain}")
async def domain_breakdown(
    domain: str,
    minutes: int = Query(1440, ge=0, le=525600),
    timeRange: str = Query("24h", max_length=8),
):
    """Domain deep dive for one base_url.

    Returns ``{ domain, total_requests, unique_ips, enforcements,
    risk_requests, clients: [{client_ip, requests, last_seen, allow, deny}],
    top_urls: [{url, count, last_seen}], timeline: [{bucket, count}],
    es_online }``.

    Prefer live Elasticsearch (block-pattern window narrowed to the domain's
    base_url), fall back to the persisted findings table
    (WHERE base_url = domain). Never 500 — degrades to es_online:false /
    empty lists.
    """
    settings = get_settings()

    if minutes == 1440 and timeRange:
        minutes = {
            "1h": 60, "24h": 1440, "3d": 4320, "7d": 10080,
            "30d": 43200, "90d": 129600, "1y": 525600,
        }.get(timeRange, 1440)

    live_agg = await _aggregate_domain_live(domain, minutes)

    agg = live_agg
    if agg is None:
        agg = await _aggregate_domain_from_findings(domain, minutes)

    es_online = bool(live_agg and live_agg["es_online"])
    from_persisted = bool(agg and agg.get("persisted"))

    if agg is None:
        agg = {
            "domain": domain,
            "total_requests": 0,
            "unique_ips": 0,
            "enforcements": 0,
            "risk_requests": 0,
            "clients": [],
            "top_urls": [],
            "timeline": [],
            "es_online": es_online,
        }

    return {
        "domain": domain,
        "total_requests": agg.get("total_requests", 0),
        "unique_ips": agg.get("unique_ips", 0),
        "enforcements": agg.get("enforcements", 0),
        "risk_requests": agg.get("risk_requests", 0),
        "clients": agg.get("clients", []),
        "top_urls": agg.get("top_urls", []),
        "timeline": agg.get("timeline", []),
        "es_online": es_online,
        "source": PERSISTED_SOURCE if from_persisted else (
            LIVE_WINDOW_SOURCE if es_online else None
        ),
        "window": _window_label(_normalize_minutes(minutes)),
    }
