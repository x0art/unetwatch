"""Tests for the upstream jaillist sync (single feed, every 5 min)."""
import asyncio
import itertools

JAIL_FEED = "https://example.com/jail.txt"


def _reset_last_sync():
    import app.services.upstream_jaillist as uj

    uj._LAST_SYNC.update(
        {
            "last_sync": None,
            "last_added": 0,
            "last_skipped": 0,
            "last_errors": 0,
            "last_error": None,
            "last_deleted": 0,
            "last_deleted_sample": [],
        }
    )


async def test_sync_disabled_when_env_empty(monkeypatch):
    from app.config import get_settings
    from app.services.upstream_jaillist import sync_upstream_jaillist

    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", "")
    get_settings.cache_clear()
    try:
        result = await sync_upstream_jaillist()
    finally:
        get_settings.cache_clear()
    assert result == {"ok": False, "reason": "disabled"}


async def _run_sync(monkeypatch, body: str, db_path, allow_empty_prune: bool = False):
    """Run a jaillist sync with the fetch layer stubbed.

    Takes the ``db_path`` fixture so each test syncs against an isolated
    temp DB — exact added/skipped counts never leak across tests.
    """
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        assert url == JAIL_FEED
        return body

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        await init_db()
        return await uj.sync_upstream_jaillist(
            allow_empty_prune=allow_empty_prune
        )
    finally:
        get_settings.cache_clear()


async def _all_entries():
    """All ``(value, source)`` rows ordered by value."""
    from app.database import get_db

    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT value, source FROM jaillist_entries ORDER BY value"
        )
        return [(row[0], row[1]) for row in await cursor.fetchall()]
    finally:
        await db.close()


async def test_sync_inserts_and_dedups(monkeypatch, db_path):
    body = (
        "# comment\n"
        "; another comment\n"
        "10.9.9.9\n"
        "10.9.9.10:8080\n"
        "\n"
    )
    first = await _run_sync(monkeypatch, body, db_path)
    assert first["ok"] is True
    assert first["added"] == 2
    assert first["skipped"] == 0
    assert first["errors"] == []
    assert first["fetched"] == 2

    # Second run of the same body adds nothing (dedup via INSERT OR IGNORE).
    second = await _run_sync(monkeypatch, body, db_path)
    assert second["ok"] is True
    assert second["added"] == 0
    assert second["skipped"] == 2
    assert second["errors"] == []


async def test_sync_invalid_lines_are_errors_not_crashes(monkeypatch, db_path):
    from app.database import get_db

    body = (
        "10.8.8.8\n"
        "evil.example.com\n"  # hostname -> error
        "not an ip at all\n"  # spaces -> error
        "10.0.0.0/24\n"  # CIDR -> error
        "garbage!!!\n"  # not an IP -> error
        "10.8.8.9\n"
    )
    result = await _run_sync(monkeypatch, body, db_path)
    assert result["ok"] is True
    assert result["added"] == 2
    assert len(result["errors"]) == 4

    # The valid IPs were committed despite the bad lines.
    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT value FROM jaillist_entries WHERE source = 'upstream'"
            " ORDER BY value"
        )
        values = [row[0] for row in await cursor.fetchall()]
    finally:
        await db.close()
    assert values == ["10.8.8.8/32", "10.8.8.9/32"]


async def test_sync_http_error_returns_reason(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        raise RuntimeError("http_404")

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        await init_db()
        result = await uj.sync_upstream_jaillist()
    finally:
        get_settings.cache_clear()
    assert result == {"ok": False, "reason": "http_404"}
    assert uj._LAST_SYNC["last_error"] == "http_404"


async def test_upstream_status_shape(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    await _run_sync(monkeypatch, "10.7.7.7\n", db_path)
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()
    try:
        await init_db()
        status = await uj.get_upstream_status()
    finally:
        get_settings.cache_clear()
    assert set(status) == {
        "enabled",
        "urls_configured",
        "last_sync",
        "last_added",
        "last_skipped",
        "last_errors",
        "last_error",
        "last_deleted",
        "last_deleted_sample",
        "upstream_count",
    }
    assert status["enabled"] is True
    assert status["urls_configured"] is True
    assert status["last_sync"] is not None
    assert status["last_added"] == 1
    assert status["last_skipped"] == 0
    assert status["last_errors"] == 0
    assert status["last_error"] is None
    assert status["last_deleted"] == 0
    assert status["last_deleted_sample"] == []
    assert status["upstream_count"] >= 1


async def test_upstream_status_disabled_when_env_empty(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", "")
    get_settings.cache_clear()
    try:
        await init_db()
        status = await uj.get_upstream_status()
    finally:
        get_settings.cache_clear()
    assert status["enabled"] is False
    assert status["urls_configured"] is False
    assert status["last_sync"] is None


async def _seed(rows):
    """Insert ``(value, source)`` rows directly into jaillist_entries."""
    from app.database import get_db

    db = await get_db()
    try:
        for value, source in rows:
            await db.execute(
                "INSERT OR IGNORE INTO jaillist_entries (value, source)"
                " VALUES (?, ?)",
                (value, source),
            )
        await db.commit()
    finally:
        await db.close()


async def _upstream_count():
    from app.database import get_db

    db = await get_db()
    try:
        cursor = await db.execute(
            "SELECT COUNT(*) FROM jaillist_entries WHERE source = 'upstream'"
        )
        row = await cursor.fetchone()
        return row[0] if row else 0
    finally:
        await db.close()


async def test_sync_prune_removes_upstream_missing_row(monkeypatch, db_path):
    from app.database import init_db

    await init_db()
    await _seed([
        ("10.1.1.1/32", "upstream"),
        ("10.1.1.2/32", "upstream"),
        ("10.1.1.3/32", "upstream"),
    ])
    # Feed lists only two of the three seeded upstream IPs.
    result = await _run_sync(monkeypatch, "10.1.1.1\n10.1.1.2\n", db_path)
    assert result["ok"] is True
    assert result["deleted"] == 1
    assert await _upstream_count() == 2


async def test_sync_prune_keeps_manual_and_finding_rows(monkeypatch, db_path):
    from app.database import init_db

    await init_db()
    await _seed([
        ("10.2.1.1", "upstream"),
        ("10.2.1.2", "upstream"),
        ("10.2.1.3", "upstream"),
        ("10.2.9.9", "manual"),
        ("10.2.9.8", "finding"),
    ])
    # Startup rewrites legacy bare rows to canonical host CIDR first.
    await init_db()
    result = await _run_sync(monkeypatch, "10.2.1.1\n10.2.1.2\n", db_path)
    # Only the missing upstream row is deleted; manual/finding survive and
    # are never counted.
    assert result["deleted"] == 1
    rows = {v: s for v, s in await _all_entries()}
    assert rows["10.2.9.9/32"] == "manual"
    assert rows["10.2.9.8/32"] == "finding"
    assert "10.2.1.3/32" not in rows


async def test_sync_prune_keeps_colliding_manual_row(monkeypatch, db_path):
    from app.database import init_db

    await init_db()
    # A pre-existing manual entry whose value ALSO appears in the feed.
    await _seed([
        ("10.3.1.1/32", "manual"),
        ("10.3.1.2/32", "upstream"),
        ("10.3.1.3/32", "upstream"),
    ])
    result = await _run_sync(monkeypatch, "10.3.1.1\n10.3.1.2\n", db_path)
    assert result["deleted"] == 1  # only 10.3.1.3 pruned
    rows = {v: s for v, s in await _all_entries()}
    # The manual row stays manual (INSERT OR IGNORE leaves it untouched)
    # and survives the prune because its value is present in the feed.
    assert rows["10.3.1.1/32"] == "manual"


async def test_sync_prune_disabled_preserves_rows(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    await _seed([
        ("10.4.1.1/32", "upstream"),
        ("10.4.1.2/32", "upstream"),
        ("10.4.1.3/32", "upstream"),
    ])
    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", "")
    get_settings.cache_clear()
    try:
        result = await uj.sync_upstream_jaillist()
    finally:
        get_settings.cache_clear()
    assert result == {"ok": False, "reason": "disabled"}
    # No DB open / no prune — all seeded rows survive.
    assert await _upstream_count() == 3


async def test_sync_prune_fetch_failure_preserves_rows(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    await _seed([
        ("10.5.1.1/32", "upstream"),
        ("10.5.1.2/32", "upstream"),
        ("10.5.1.3/32", "upstream"),
    ])
    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        raise RuntimeError("http_404")

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        result = await uj.sync_upstream_jaillist()
    finally:
        get_settings.cache_clear()
    assert result == {"ok": False, "reason": "http_404"}
    # Zero deletes: _LAST_SYNC preserved, rows intact.
    assert uj._LAST_SYNC["last_deleted"] == 0
    assert uj._LAST_SYNC["last_error"] == "http_404"
    assert await _upstream_count() == 3


async def test_sync_prune_empty_valid_feed_skips(monkeypatch, db_path):
    from app.database import init_db

    await init_db()
    await _seed([
        ("10.6.1.1", "upstream"),
        ("10.6.1.2", "upstream"),
        ("10.6.1.3", "upstream"),
    ])
    # Startup rewrites legacy bare rows to canonical host CIDR first.
    await init_db()
    # Comments + an invalid line only -> empty parsed set.
    body = "# just a comment\n; another\nnot-an-ip-at-all!!!\n"
    result = await _run_sync(monkeypatch, body, db_path)
    assert result["ok"] is True
    assert result["deleted"] == 0
    assert result["prune_skipped"] == "empty-feed"
    # Rows preserved.
    assert await _upstream_count() == 3


async def test_sync_prune_allow_empty_wipes(monkeypatch, db_path):
    from app.database import init_db

    await init_db()
    await _seed([
        ("10.7.1.1", "upstream"),
        ("10.7.1.2", "upstream"),
        ("10.7.1.3", "upstream"),
    ])
    # Startup rewrites legacy bare rows to canonical host CIDR first.
    await init_db()
    # Comment-only feed + explicit wipe.
    result = await _run_sync(
        monkeypatch, "# comment only\n", db_path, allow_empty_prune=True
    )
    assert result["ok"] is True
    assert result["deleted"] == 3
    assert await _upstream_count() == 0


async def test_sync_prune_regen_reflects_deletions(monkeypatch, db_path):
    from app.database import init_db
    from app.services.feeds import jail_feed_path

    await init_db()
    await _seed([
        ("10.8.1.1", "upstream"),
        ("10.8.1.2", "upstream"),
        ("10.8.1.3", "upstream"),
    ])
    # Startup rewrites legacy bare rows to canonical host CIDR first.
    await init_db()
    result = await _run_sync(monkeypatch, "10.8.1.1\n10.8.1.2\n", db_path)
    assert result["deleted"] == 1
    content = jail_feed_path().read_text()
    assert "10.8.1.3" not in content
    assert "10.8.1.1" in content
    assert "10.8.1.2" in content

async def test_sync_prune_status_reflects_deleted(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    await _seed([
        ("10.9.1.1", "upstream"),
        ("10.9.1.2", "upstream"),
        ("10.9.1.3", "upstream"),
    ])
    # Startup rewrites legacy bare rows to canonical host CIDR first.
    await init_db()
    result = await _run_sync(monkeypatch, "10.9.1.1\n10.9.1.2\n", db_path)
    assert result["deleted"] == 1
    assert result["deleted_sample"] == ["10.9.1.3/32"]

    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()
    try:
        status = await uj.get_upstream_status()
    finally:
        get_settings.cache_clear()
    # New keys exposed; legacy keys unchanged in shape.
    assert status["last_deleted"] == 1
    assert status["last_deleted_sample"] == ["10.9.1.3/32"]
    assert status["upstream_count"] == 2
    assert set(status) == {
        "enabled",
        "urls_configured",
        "last_sync",
        "last_added",
        "last_skipped",
        "last_errors",
        "last_error",
        "last_deleted",
        "last_deleted_sample",
        "upstream_count",
    }

async def _run_sync_cycling(monkeypatch, bodies, db_path, allow_empty_prune=False):
    """Two concurrent syncs via ``asyncio.gather`` with a ``_fetch_text`` stub
    that cycles through ``bodies`` on each invocation. Returns the final set of
    upstream jaillist values.
    """
    import app.services.upstream_jaillist as uj
    from app.config import get_settings
    from app.database import get_db, init_db

    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()
    import os
    if os.path.exists(db_path):
        os.remove(db_path)

    it = itertools.cycle(list(bodies))

    async def fake_fetch(url):
        assert url == JAIL_FEED
        return next(it)

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        await init_db()
        await asyncio.gather(
            uj.sync_upstream_jaillist(allow_empty_prune=allow_empty_prune),
            uj.sync_upstream_jaillist(allow_empty_prune=allow_empty_prune),
        )
        db = await get_db()
        try:
            cursor = await db.execute(
                "SELECT value FROM jaillist_entries WHERE source='upstream'"
            )
            return {row[0] for row in await cursor.fetchall()}
        finally:
            await db.close()
    finally:
        get_settings.cache_clear()


    bodies = ["1.2.3.4\n2.3.4.5\n3.4.5.6", "2.3.4.5\n3.4.5.6\n4.5.6.7"]
    expected = [
        {"1.2.3.4/32", "2.3.4.5/32", "3.4.5.6/32"},
        {"2.3.4.5/32", "3.4.5.6/32", "4.5.6.7/32"},
    ]
    finals = []
    for _ in range(3):
        final = await _run_sync_cycling(monkeypatch, bodies, db_path)
        assert final in expected, f"unexpected interleaved set: {final}"
        finals.append(frozenset(final))
    # Determinism: every repeat must converge to the same final set.
    assert len(set(finals)) == 1, f"non-deterministic final sets across repeats: {finals}"
# ----- Upstream vs local diff (read-only compare) -----


async def _run_diff(monkeypatch, db_path, body=None, seed=None):
    """Run get_upstream_jaillist_diff with the fetch layer stubbed."""
    from app.config import get_settings
    from app.database import get_db, init_db
    from app.services import upstream_jaillist as uj

    _reset_last_sync()
    if body is None:
        monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", "")
    else:
        monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        assert url == JAIL_FEED
        return body

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        await init_db()
        if seed:
            db = await get_db()
            try:
                for value, source in seed:
                    await db.execute(
                        "INSERT OR IGNORE INTO jaillist_entries (value, source)"
                        " VALUES (?, ?)",
                        (value, source),
                    )
                await db.commit()
            finally:
                await db.close()
        return await uj.get_upstream_jaillist_diff()
    finally:
        get_settings.cache_clear()


async def test_diff_disabled_when_env_empty(monkeypatch, db_path):
    result = await _run_diff(monkeypatch, db_path)
    assert result == {
        "ok": True,
        "reason": None,
        "disabled": True,
        "upstream_count": 0,
        "local_count": 0,
        "to_add": [],
        "to_prune": [],
        "unchanged_count": 0,
        "local_only_count": 0,
        "deleted_from_upstream": 0,
        "deleted_from_upstream_list": [],
        "errors": [],
    }


async def test_diff_computes_adds_prunes_unchanged_and_local_only(monkeypatch, db_path):
    seed = [
        ("10.8.8.8/32", "upstream"),
        ("10.8.8.7/32", "upstream"),
        ("10.8.8.9/32", "manual"),
        ("10.8.8.6/32", "finding"),
    ]
    result = await _run_diff(
        monkeypatch,
        db_path,
        body="10.8.8.8\n10.8.8.10\nbad\n",
        seed=seed,
    )
    assert result["disabled"] is False
    assert result["ok"] is True
    assert result["upstream_count"] == 2
    assert result["local_count"] == 4
    assert result["to_add"] == ["10.8.8.10/32"]
    assert result["to_prune"] == ["10.8.8.7/32"]
    assert result["unchanged_count"] == 1
    assert result["local_only_count"] == 2
    assert result["errors"] == [
        {"value": "bad", "error": "value must be a single IP address"}
    ]


async def test_diff_fetch_error(monkeypatch, db_path):
    from app.config import get_settings
    from app.database import init_db
    from app.services import upstream_jaillist as uj

    async def fake_fetch(url: str) -> str:
        raise RuntimeError("http_502")

    _reset_last_sync()
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()
    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        await init_db()
        result = await uj.get_upstream_jaillist_diff()
    finally:
        get_settings.cache_clear()

    assert result["disabled"] is False
    assert result["ok"] is False
    assert result["reason"] == "http_502"
    assert result["to_add"] == []
    assert result["errors"] == []


async def test_upstream_diff_route(monkeypatch, client):
    from app.config import get_settings
    from app.services import upstream_jaillist as uj

    async def fake_fetch(url: str) -> str:
        return "10.9.9.9\n"

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()
    try:
        resp = client.get("/api/jaillist/upstream-diff")
        assert resp.status_code == 200
        body = resp.json()
        assert body["ok"] is True
        assert body["disabled"] is False
        assert body["upstream_count"] == 1
        assert body["local_count"] == 0
        assert body["to_add"] == ["10.9.9.9/32"]
        assert body["to_prune"] == []
        assert body["unchanged_count"] == 0
        assert body["local_only_count"] == 0
        assert body["errors"] == []
    finally:
        get_settings.cache_clear()


async def test_bulk_delete_actually_deletes_entries(client):
    client.post("/api/jaillist/bulk", json={"values": ["1.2.3.4", "5.6.7.8"]})

    resp = client.post(
        "/api/jaillist/bulk-delete",
        json={"values": ["1.2.3.4", "5.6.7.8"]},
    )
    assert resp.status_code == 200
    assert resp.json()["deleted"] == 2

    entries = client.get("/api/jaillist/entries").json()["ips"]
    assert "1.2.3.4/32" not in entries
    assert "5.6.7.8/32" not in entries


async def test_bulk_delete_nonexistent_ip_returns_zero(client):
    resp = client.post(
        "/api/jaillist/bulk-delete",
        json={"values": ["9.9.9.9"]},
    )
    assert resp.status_code == 200
    assert resp.json()["deleted"] == 0


async def test_diff_local_count_when_upstream_disabled(monkeypatch, db_path):
    seed = [
        ("1.2.3.4/32", "manual"),
        ("5.6.7.8/32", "finding"),
    ]
    result = await _run_diff(monkeypatch, db_path, seed=seed)
    assert result["disabled"] is True
    assert result["ok"] is True
    assert result["upstream_count"] == 0
    assert result["local_count"] == 2
    assert result["to_add"] == []
    assert result["to_prune"] == []
    assert result["unchanged_count"] == 0
    assert result["local_only_count"] == 2
    assert result["errors"] == []


async def test_diff_local_count_when_upstream_disabled_empty_db(monkeypatch, db_path):
    result = await _run_diff(monkeypatch, db_path)
    assert result["disabled"] is True
    assert result["ok"] is True
    assert result["upstream_count"] == 0
    assert result["local_count"] == 0
    assert result["to_add"] == []
    assert result["to_prune"] == []
    assert result["unchanged_count"] == 0
    assert result["local_only_count"] == 0
    assert result["errors"] == []
# ----- Permanent delete of upstream IPs (deleted_upstream tracking) -----


async def test_delete_upstream_ip_is_permanent(monkeypatch, client, db_path):
    """Operator-deleted upstream IP must never reappear on a later sync."""
    from app.config import get_settings
    from app.database import get_db, init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    db = await get_db()
    await db.execute(
        "INSERT INTO jaillist_entries (value, source) VALUES (?, 'upstream')",
        ("1.2.3.4/32",),
    )
    await db.commit()
    await db.close()

    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        assert url == JAIL_FEED
        return "1.2.3.4\n"

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        resp = client.delete("/api/jaillist/?value=1.2.3.4")
        assert resp.status_code == 204

        db = await get_db()
        try:
            cur = await db.execute(
                "SELECT value FROM jaillist_entries WHERE value = ?",
                ("1.2.3.4/32",),
            )
            assert await cur.fetchone() is None
            cur = await db.execute(
                "SELECT value FROM jaillist_deleted_upstream ORDER BY value"
            )
            assert [row[0] for row in await cur.fetchall()] == ["1.2.3.4/32"]
        finally:
            await db.close()

        # The next sync must not re-add an operator-deleted upstream IP.
        result = await uj.sync_upstream_jaillist()
        assert result["ok"] is True
        db = await get_db()
        try:
            cur = await db.execute(
                "SELECT value, source FROM jaillist_entries WHERE value = ?",
                ("1.2.3.4/32",),
            )
            assert await cur.fetchone() is None
        finally:
            await db.close()
    finally:
        get_settings.cache_clear()


async def test_delete_non_upstream_ip_stays_deleted(monkeypatch, client, db_path):
    """Deleting a manual row just deletes it; the diff must not count it."""
    from app.database import get_db, init_db

    await init_db()
    db = await get_db()
    await db.execute(
        "INSERT INTO jaillist_entries (value, source) VALUES (?, 'manual')",
        ("1.2.3.4/32",),
    )
    await db.commit()
    await db.close()

    assert client.delete("/api/jaillist/?value=1.2.3.4").status_code == 204

    db = await get_db()
    try:
        cur = await db.execute(
            "SELECT value FROM jaillist_entries WHERE value = ?",
            ("1.2.3.4/32",),
        )
        assert await cur.fetchone() is None
    finally:
        await db.close()

    result = await _run_diff(monkeypatch, db_path)  # upstream disabled
    assert result["disabled"] is True
    assert result["local_count"] == 0


async def test_diff_shows_deleted_from_upstream(monkeypatch, client, db_path):
    """Diff lists permanently deleted upstream IPs and excludes them from
    local_count."""
    from app.config import get_settings
    from app.database import get_db, init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    db = await get_db()
    await db.execute(
        "INSERT INTO jaillist_entries (value, source) VALUES (?, 'upstream')",
        ("1.2.3.4/32",),
    )
    await db.commit()
    await db.close()

    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        assert url == JAIL_FEED
        return "1.2.3.4\n"

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        assert client.delete("/api/jaillist/?value=1.2.3.4").status_code == 204

        result = await _run_diff(monkeypatch, db_path, body="1.2.3.4\n")
        assert result["disabled"] is False
        assert result["ok"] is True
        assert result["upstream_count"] == 1
        assert result["local_count"] == 0
        assert result["to_add"] == ["1.2.3.4/32"]
        assert result["deleted_from_upstream"] == 1
        assert result["deleted_from_upstream_list"] == ["1.2.3.4/32"]
    finally:
        get_settings.cache_clear()


async def test_manual_add_can_readd_deleted_upstream_ip(monkeypatch, client, db_path):
    """After permanent delete, a manual re-add keeps source='manual' across
    syncs (sync skips re-inserting it as upstream)."""
    from app.config import get_settings
    from app.database import get_db, init_db
    from app.services import upstream_jaillist as uj

    await init_db()
    db = await get_db()
    await db.execute(
        "INSERT INTO jaillist_entries (value, source) VALUES (?, 'upstream')",
        ("1.2.3.4/32",),
    )
    await db.commit()
    await db.close()

    monkeypatch.setenv("UPSTREAM_JAILLIST_URLS", JAIL_FEED)
    get_settings.cache_clear()

    async def fake_fetch(url: str) -> str:
        assert url == JAIL_FEED
        return "1.2.3.4\n"

    monkeypatch.setattr(uj, "_fetch_text", fake_fetch)
    try:
        assert client.delete("/api/jaillist/?value=1.2.3.4").status_code == 204

        db = await get_db()
        await db.execute(
            "INSERT OR IGNORE INTO jaillist_entries (value, source)"
            " VALUES (?, 'manual')",
            ("1.2.3.4/32",),
        )
        await db.commit()
        await db.close()

        result = await uj.sync_upstream_jaillist()
        assert result["ok"] is True

        db = await get_db()
        try:
            cur = await db.execute(
                "SELECT source FROM jaillist_entries WHERE value = ?",
                ("1.2.3.4/32",),
            )
            row = await cur.fetchone()
            assert row is not None
            assert row["source"] == "manual"
        finally:
            await db.close()
    finally:
        get_settings.cache_clear()
