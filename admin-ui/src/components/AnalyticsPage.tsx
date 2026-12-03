import { useCallback, useEffect, useMemo, useState } from "react"
import {
  Activity,
  ArrowDownToLine,
  Clock,
  Database,
  Download,
  Globe,
  Printer,
  Search,
  SearchX,
  Server,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from "lucide-react"
import {
  Button,
  Callout,
  HeaderStatus,
  IconButton,
  Label,
  PageHeader,
  Panel,
  SearchInput,
  Select,
  SkeletonShape,
  StatCard,
  useToast,
  Badge,
  TimestampCell,
  Toolbar,
  type SelectOption,
} from "./ui"
import { DataTable, type DataTableColumn } from "./DataTable"
import { TrendCharts, type TrendPoint } from "./TrendCharts"
import { getDestDomain, actionVariant } from "../lib/logRow"
import { formatInstant, useAbortable, useAutoRefresh, useGeneration } from "../lib/utils"
import { LoadingIndicator, useElapsed } from "./loading"
import { useFilter } from "../contexts/FilterContext"
import { useZone } from "../contexts/ZoneContext"
import {
  getAnalyticsSummary,
  getAnalyticsBandwidth,
  getAnalyticsEnforcements,
  getAnalyticsTopDomains,
  getAnalyticsTopClients,
  getFindings,
  bulkDeleteFindings,
  formatBytes,
  type AnalyticsSummary,
  type AnalyticsBandwidth,
  type AnalyticsEnforcements,
  type AnalyticsTopDomains,
  type AnalyticsTopClients,
  type TopDomainRow,
  type TopFindingsClient,
  type Finding,
} from "../api"

/* ── Selector options ─────────────────────────────────────────────── */

// Ranges match the app-wide FilterContext presets (1h/24h/3d/7d/30d/90d/1y).
const RANGE_OPTIONS: SelectOption[] = [
  { value: "1h", label: "Last 1h" },
  { value: "24h", label: "Last 24h" },
  { value: "3d", label: "Last 3 Days" },
  { value: "7d", label: "Last 7 Days" },
  { value: "30d", label: "Last 30 Days" },
  { value: "90d", label: "Last 90 Days" },
  { value: "1y", label: "Last 1 Year" },
]

const COMPARE_OPTIONS: SelectOption[] = [
  { value: "none", label: "No Comparison" },
  { value: "previous", label: "Previous Period" },
]

const RANGE_MINUTES: Record<string, number> = { "1h": 60, "24h": 1440, "3d": 4320, "7d": 10080, "30d": 43200, "90d": 129600, "1y": 525600 }

function rangeLabel(r: string): string {
  return RANGE_OPTIONS.find((o) => o.value === r)?.label ?? r
}

function pctArrow(pct: number | null): string | null {
  if (pct == null) return null
  return `${pct >= 0 ? "^" : "v"} ${Math.abs(pct)}%`
}

function downloadCsv(filename: string, csv: string) {
  const blob = new Blob([csv], { type: "text/csv;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  URL.revokeObjectURL(url)
}

function csvCell(v: unknown): string {
  const s = v == null ? "" : String(v)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function csvRows(header: string[], rows: unknown[][]): string {
  return [header.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))].join("\n")
}

/** Collapse rows to one per unique domain (base_url), keeping the first. */
function dedupeByDomain<T extends { base_url?: string; url?: string }>(rows: T[]): T[] {
  const seen = new Set<string>()
  const out: T[] = []
  for (const r of rows) {
    const key = r.base_url || r.url || ""
    if (seen.has(key)) continue
    seen.add(key)
    out.push(r)
  }
  return out
}

/* ── Page ───────────────────────────────────────────────────────────── */

export function AnalyticsPage({
  onNavigate,
  active = true,
}: {
  onNavigate?: (view: "host" | "url") => void
  // Whether this page is the in-app view on screen. App.tsx keeps every
  // visited page mounted behind a CSS `hidden` wrapper, which stops painting
  // but not JS — so without this gate a hidden Analytics page would keep its
  // mount fetch and its auto-refresh interval hammering the API forever.
  active?: boolean
} = {}) {
  const { setGlobalFilter, timeRange: range, setTimeRange: setRange } = useFilter()
  const { toast } = useToast()
  const zone = useZone()

  const [compare, setCompare] = useState("none")

  const [summary, setSummary] = useState<AnalyticsSummary | null>(null)
  const [bandwidth, setBandwidth] = useState<AnalyticsBandwidth | null>(null)
  const [enforcements, setEnforcements] = useState<AnalyticsEnforcements | null>(null)
  const [topDomains, setTopDomains] = useState<AnalyticsTopDomains | null>(null)
  const [topClients, setTopClients] = useState<AnalyticsTopClients | null>(null)
  const [raw, setRaw] = useState<Finding[]>([])
  const [rawTotal, setRawTotal] = useState(0)

  const openHost = useCallback((ip: string) => {
    setGlobalFilter(ip)
    try { window.localStorage.setItem("unetwatch_view", "host") } catch { /* ignore */ }
    onNavigate?.("host")
  }, [setGlobalFilter, onNavigate])
  const openUrl = useCallback((url: string) => {
    setGlobalFilter(url)
    try { window.localStorage.setItem("unetwatch_view", "url") } catch { /* ignore */ }
    onNavigate?.("url")
  }, [setGlobalFilter, onNavigate])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [rawLoading, setRawLoading] = useState(false)
  const [rawSearch, setRawSearch] = useState("")
  const [rawPage, setRawPage] = useState(0)
  const [rawUniqueDomains, setRawUniqueDomains] = useState(false)
  const [rawError, setRawError] = useState<string | null>(null)
  // Epoch-ms the current analytics aggregate left for ES; reset per run so the
  // elapsed figure never inherits a previous read's clock.
  const [loadingStartedAt, setLoadingStartedAt] = useState<number | undefined>(undefined)
  // True once the first summary has painted. A later refetch (range/compare
  // change or the auto-refresh tick) keeps every panel mounted and lights the
  // quiet banner instead of re-skeletoning.
  const [hasLoaded, setHasLoaded] = useState(false)
  const { elapsed } = useElapsed(loading)
  const refreshing = loading && hasLoaded
  const rawPageSize = 50

  // Two independent abort points: the 5-request aggregate fan-out and the raw
  // table. A newer range/compare/search supersedes the previous read.
  const runAll = useAbortable()
  // Destructure the two STABLE useCallback functions, not the `useGeneration()`
  // object — that object is a fresh literal each render, so depending on it
  // would make `fetchAll`/`fetchRaw` new every render and refetch in a loop.
  const { next: allNext, isCurrent: allCurrent } = useGeneration()
  const runRaw = useAbortable()
  const { next: rawNext, isCurrent: rawCurrent } = useGeneration()

  // Returns its promise so useAutoRefresh can skip a tick while this 5-request
  // read is pending (a poll tick must skip, never overlap). The generation is
  // the ordering guard: the poll's returned cleanup is discarded, so an abort
  // alone could not stop a slow tick from overwriting a newer one.
  const fetchAll = useCallback(() => {
    const g = allNext()
    setLoading(true)
    setLoadingStartedAt(Date.now())
    return runAll((signal) =>
      Promise.all([
        getAnalyticsSummary({ range, compare }, { signal }),
        getAnalyticsBandwidth({ range, compare }, { signal }),
        getAnalyticsEnforcements({ range, compare }, { signal }),
        getAnalyticsTopDomains({ range, compare, limit: 10 }, { signal }),
        getAnalyticsTopClients({ range, compare, limit: 10 }, { signal }),
      ]),
    )
      .then((res) => {
        if (res === undefined || !allCurrent(g)) return
        const [s, b, e, td, tc] = res
        setSummary(s)
        setBandwidth(b)
        setEnforcements(e)
        setTopDomains(td)
        setTopClients(tc)
        setError(null)
      })
      .catch((err) => {
        if (!allCurrent(g)) return
        if ((err as Error).name === "AbortError") return
        const msg = (err as Error).message || "Failed to load analytics"
        setError(msg)
        toast({ title: "Analytics load failed", description: msg, variant: "error" })
      })
      .finally(() => {
        if (!allCurrent(g)) return
        setLoading(false)
        setHasLoaded(true)
      })
  }, [runAll, allNext, allCurrent, range, compare, toast])

  useEffect(() => {
    // Gate on the in-app view, not the mount: skipping while inactive and
    // re-running when `active` flips true gives the first visit (active is
    // already true on navigate) an immediate load and every later visit a
    // fresh one. `fetchAll` carries the range/compare deps, so including it
    // is what makes a range or compare change refetch.
    if (!active) return
    void fetchAll()
  }, [active, fetchAll])

  useAutoRefresh(fetchAll, "analytics", 0, active)

  // Raw-data table — the persisted findings in the selected window.
  const fetchRaw = useCallback(() => {
    const g = rawNext()
    setRawLoading(true)
    setRawError(null)
    return runRaw((signal) =>
      getFindings({
        search: rawSearch.trim() || undefined,
        minutes: RANGE_MINUTES[range] ?? 1440,
        limit: rawPageSize,
        offset: rawPage * rawPageSize,
      }, { signal }),
    )
      .then((res) => {
        if (res === undefined || !rawCurrent(g)) return
        setRaw(res.items)
        setRawTotal(res.total)
      })
      .catch((e) => {
        if (!rawCurrent(g)) return
        if ((e as Error).name === "AbortError") return
        const msg = (e as Error).message || "Raw data load failed"
        setRawError(msg)
        toast({ title: "Raw data load failed", description: msg, variant: "error" })
      })
      .finally(() => {
        if (rawCurrent(g)) setRawLoading(false)
      })
  }, [runRaw, rawNext, rawCurrent, range, rawSearch, rawPage, toast])

  useEffect(() => {
    // Same active gate as the aggregate fan-out: the raw table is a second
    // hidden-page poll source with its own abort/generation guard. `fetchRaw`
    // carries the range/raw-search/raw-page deps, so including it refetches
    // when the raw controls change.
    if (!active) return
    void fetchRaw()
  }, [active, fetchRaw])

  const handleBulkDelete = async (ids: Set<string | number>) => {
    const numericIds = [...ids].map((id) => Number(id)).filter((n) => Number.isFinite(n))
    if (numericIds.length === 0) return
    try {
      const res = await bulkDeleteFindings(numericIds)
      setRaw((prev) => prev.filter((r) => !numericIds.includes(r.id)))
      setRawTotal((prev) => prev - res.deleted)
      toast({ title: "Deleted findings", description: `${res.deleted} finding(s) removed`, variant: "success" })
      void fetchRaw()
    } catch (e) {
      toast({ title: "Delete failed", description: (e as Error).message, variant: "error" })
    }
  }

  // Refetch when search/range/page changes (search is server-side per page fetch).
  /* ── Stat card values ──────────────────────────────────────────────── */

  const hasRealData = !!summary?.has_data
  // Counts are nullable: the backend reports "not computed" as null (e.g. an
  // ES window whose enforcement count could not be answered), which is a
  // legitimate state distinct from 0. Never dereference a maybe-null count —
  // render "—" instead.
  const countOrDash = (v: number | null | undefined): string =>
    typeof v === "number" ? v.toLocaleString() : "—"
  const hasVolume = typeof summary?.totalVolume === "number"
  const volumeValue = hasRealData && hasVolume ? formatBytes(summary!.totalVolume as number) : "—"
  const riskValue = hasRealData ? countOrDash(summary!.totalRisk) : "—"
  const enforcedValue = hasRealData ? countOrDash(summary!.totalEnforcements) : "—"
  const hostValue = hasRealData && summary!.topBandwidthHost ? summary!.topBandwidthHost : "—"
  const peakValue = hasRealData && summary!.peakTrafficTime ? summary!.peakTrafficTime : "—"

  const volumeHint = hasRealData
    ? `${pctArrow(summary!.volumeDeltaPct) ?? rangeLabel(range)} · ${summary!.source === "es" ? "live ES" : "findings table"} · bytes + 8 KiB fallback`
    : rangeLabel(range)
  const riskHint = hasRealData
    ? summary!.totalBlacklistedRisk
      ? `${summary!.totalBlacklistedRisk} blacklisted still allowed`
      : rangeLabel(range)
    : rangeLabel(range)
  const enforcedHint = hasRealData
    ? pctArrow(summary!.enforcementsDeltaPct) ?? (compare === "previous" ? "no prev data" : "handled")
    : "handled"
  const hostHint = hasRealData ? rangeLabel(range) : rangeLabel(range)
  // The hint must never contradict the value beside it: the backend always
  // ends the peak value with its zone label (format_peak → "Tue 14:00 +07:00"),
  // so derive the zone from the value itself instead of a hardcoded word.
  const peakZoneLabel = peakValue === "—" ? null : peakValue.trim().split(/\s+/).slice(-1)[0]
  const peakHint = peakZoneLabel ? `${peakZoneLabel} hour with most requests` : "busiest hour"

  /* ── Trend chart data ──────────────────────────────────────────────── */

  const bandwidthPoints = useMemo<TrendPoint[]>(
    () =>
      (bandwidth?.points ?? []).map((p) => ({
        bucket: p.bucket,
        inbound: Number((p.inbound / 1024 ** 3).toFixed(3)),
        outbound: Number((p.outbound / 1024 ** 3).toFixed(3)),
      })),
    [bandwidth],
  )

  const enforcementPoints = useMemo<TrendPoint[]>(
    () => (enforcements?.points ?? []).map((p) => ({ bucket: p.bucket, allow: p.allow, deny: p.deny })),
    [enforcements],
  )

  /* ── Aggregation table columns ────────────────────────────────────── */

  const domainColumns = useMemo<DataTableColumn<TopDomainRow>[]>(
    () => [
      {
        id: "domain",
        slot: "identity",
        header: "Domain",
        filterType: "text",
        accessor: (r) => r.domain,
        cell: (r) => (
          <span className="block max-w-[240px] truncate font-mono text-[13px] font-semibold" title={r.domain}>
            {r.domain}
          </span>
        ),
      },
      {
        id: "count",
        slot: "measures",
        header: "Requests",
        filterType: "number",
        accessor: (r) => r.count,
        align: "right",
        cell: (r) => <span className="font-mono text-xs tabular-nums">{r.count.toLocaleString()}</span>,
        width: "w-20",
      },
      {
        id: "volume",
        slot: "measures",
        header: "Volume",
        filterType: "number",
        accessor: (r) => r.volume,
        align: "right",
        cell: (r) => (
          <span className="whitespace-nowrap font-mono text-xs tabular-nums text-muted-foreground">
            {formatBytes(r.volume)}
          </span>
        ),
        width: "w-28",
      },
      {
        id: "pct",
        slot: "measures",
        header: "Share",
        filterType: "number",
        accessor: (r) => r.pct,
        align: "right",
        // `pct` is null when the window has no measured volume — "not
        // computed", never 0 and never a crash (see `pct` in the backend).
        cell: (r) =>
          typeof r.pct === "number" ? (
            <span className="font-mono text-xs font-bold tabular-nums">{r.pct.toFixed(1)}%</span>
          ) : (
            <span className="text-xs text-muted-foreground/60">—</span>
          ),
        width: "w-20",
      },
    ],
    [],
  )

  const clientsColumns = useMemo<DataTableColumn<TopFindingsClient>[]>(
    () => [
      {
        id: "client_ip",
        slot: "identity",
        header: "Client IP",
        filterType: "text",
        accessor: (r) => r.client_ip,
        cell: (r) => (
          <span className="flex items-center gap-1.5">
            <span className="block max-w-[220px] truncate font-mono text-[13px] font-semibold" title={r.client_ip}>
              {r.client_ip}
            </span>
            <IconButton
              icon={Search}
              label="Open in Host Inspector"
              onClick={() => openHost(r.client_ip)}
            />
          </span>
        ),
      },
      {
        id: "count",
        slot: "measures",
        header: "Requests",
        filterType: "number",
        accessor: (r) => r.count,
        align: "right",
        cell: (r) => <span className="font-mono text-xs tabular-nums">{r.count.toLocaleString()}</span>,
        width: "w-20",
      },
      {
        id: "last_seen",
        slot: "measures",
        header: "Last seen",
        filterType: "datetime",
        accessor: (r) => r.last_seen,
        cell: (r) => <TimestampCell value={r.last_seen} />,
      },
    ],
    [openHost],
  )

  const rawColumns = useMemo<DataTableColumn<Finding>[]>(
    () => [
      {
        id: "log_timestamp",
        slot: "identity",
        header: "Timestamp",
        filterType: "datetime",
        accessor: (r) => r.log_timestamp,
        cell: (r) => <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">{formatInstant(r.log_timestamp, zone)}</span>,
        width: "w-44",
        defaultSortDir: "desc",
      },
      {
        id: "client_ip",
        slot: "subject",
        header: "Client IP",
        filterType: "text",
        accessor: (r) => r.client_ip,
        cell: (r) => (
          <span className="flex items-center gap-1.5">
            <span className="font-mono text-xs font-semibold">{r.client_ip}</span>
            <IconButton
              icon={Search}
              label="Open in Host Inspector"
              onClick={() => openHost(r.client_ip)}
            />
          </span>
        ),
      },
      {
        id: "url",
        slot: "object",
        header: "URL",
        filterType: "text",
        accessor: (r) => r.url,
        cell: (r) => (
          <span className="flex items-center gap-1.5">
            <span className="block max-w-[320px] truncate font-mono text-xs" title={r.url}>
              {r.url}
            </span>
            <IconButton
              icon={Search}
              label="Open in URL Investigation"
              onClick={() => openUrl(r.url)}
            />
          </span>
        ),
      },
      {
        id: "base_url",
        slot: "object",
        header: "Destination",
        filterType: "text",
        accessor: (r) => getDestDomain(r),
        cell: (r) => {
          const domain = getDestDomain(r)
          return (
            <span className="flex items-center gap-1.5">
              <span className="block max-w-[200px] truncate font-mono text-xs text-muted-foreground" title={domain}>{domain || "—"}</span>
              <IconButton
                icon={Search}
                label="Open in URL Investigation"
                onClick={() => openUrl(domain)}
              />
            </span>
          )
        },
      },
      {
        id: "action",
        slot: "verdict",
        header: "Action",
        filterType: "enum",
        accessor: (r) => r.action,
        cell: (r) => <Badge variant={actionVariant(r.action ?? "")}>{r.action || "ALLOW"}</Badge>,
        width: "w-24",
      },
      {
        id: "pattern",
        slot: "evidence",
        header: "Pattern",
        enableSorting: false,
        filterType: "text",
        accessor: (r) => {
          try {
            const parsed = r.matched_patterns ? JSON.parse(r.matched_patterns) : []
            return Array.isArray(parsed) ? parsed : []
          } catch {
            return []
          }
        },
        cell: (r) => {
          let pats: string[] = []
          try {
            const parsed = r.matched_patterns ? JSON.parse(r.matched_patterns) : []
            pats = Array.isArray(parsed) ? parsed : []
          } catch {
            pats = []
          }
          const label = pats.join(", ") || "—"
          return (
            <span className="block max-w-[180px] truncate font-mono text-xs text-muted-foreground" title={label}>
              {label}
            </span>
          )
        },
        width: "w-40",
      },
      {
        id: "volume",
        slot: "measures",
        header: "Bytes",
        filterType: "number",
        accessor: (r) => {
          const dn = Number(r.bytes_downloaded) || 0
          const up = Number(r.bytes_uploaded) || 0
          if (dn || up) return dn + up
          const dur = Number(r.duration_seconds) || 0
          return dur > 0 ? Math.max(1, Math.round(dur)) * 8192 : 8192
        },
        align: "right",
        cell: (r) => {
          const dn = Number(r.bytes_downloaded) || 0
          const up = Number(r.bytes_uploaded) || 0
          const hasBytes = !!(dn || up)
          const dur = Number(r.duration_seconds) || 0
          const vol = hasBytes ? dn + up : dur > 0 ? Math.max(1, Math.round(dur)) * 8192 : 8192
          const title = hasBytes
            ? `Real bytes: ↓ ${dn.toLocaleString()} + ↑ ${up.toLocaleString()}`
            : `Estimated: duration ${dur || 0}s × 8 KiB`
          return (
            <span className="inline-flex items-center gap-1.5" title={title}>
              <span className="whitespace-nowrap font-mono text-xs tabular-nums">{formatBytes(vol)}</span>
              <Badge variant={hasBytes ? "success" : "secondary"}>{hasBytes ? "Real" : "Estimated"}</Badge>
            </span>
          )
        },
        width: "w-32",
      },
      {
        id: "duration",
        slot: "measures",
        header: "Duration",
        filterType: "number",
        accessor: (r) => r.duration_seconds,
        align: "right",
        cell: (r) =>
          r.duration_seconds != null && String(r.duration_seconds) !== ""
            ? <span className="font-mono text-xs tabular-nums">{Number(r.duration_seconds).toFixed(2)}s</span>
            : <span className="text-xs text-muted-foreground">—</span>,
        width: "w-24",
      },
    ],
    [openHost, openUrl, zone],
  )

  /* ── Export handlers ──────────────────────────────────────────────── */

  const handleExportCsv = () => {
    try {
      const sections: string[] = []
      sections.push("Analytics Report — uNetWatch")
      sections.push(
        csvRows(["Metric", "Value"], [
          ["Range", range],
          ["Compare", compare],
          ["Generated (UTC)", new Date().toISOString()],
          ["Total Volume Transferred (bytes)", summary?.totalVolume ?? ""],
          ["Risks (ALLOW pattern matches)", summary?.totalRisk ?? ""],
          ["Enforcements (DENY — handled)", summary?.totalEnforcements ?? ""],
          ["Top Bandwidth Host", summary?.topBandwidthHost ?? ""],
          ["Peak Traffic Time", summary?.peakTrafficTime ?? ""],
        ]),
      )
      sections.push("Daily Bandwidth (bytes)")
      sections.push(
        csvRows(
          ["bucket", "inbound", "outbound"],
          (bandwidth?.points ?? []).map((p) => [p.bucket, p.inbound, p.outbound]),
        ),
      )
      sections.push("Daily Enforcements")
      sections.push(
        csvRows(
          ["bucket", "allow", "deny"],
          (enforcements?.points ?? []).map((p) => [p.bucket, p.allow, p.deny]),
        ),
      )
      sections.push("Top Bandwidth Consuming Domains")
      sections.push(
        csvRows(
          ["domain", "count", "volume_bytes", "pct"],
          (topDomains?.items ?? []).map((r) => [r.domain, r.count, r.volume, r.pct]),
        ),
      )
      sections.push("Top findings clients")
      sections.push(
        csvRows(
          ["client_ip", "count", "last_seen"],
          (topClients?.items ?? []).map((r) => [r.client_ip, r.count, r.last_seen]),
        ),
      )
      sections.push("Raw Findings")
      sections.push(
        csvRows(
          ["log_timestamp", "client_ip", "server_ip", "url", "base_url", "action", "category", "bytes_down", "bytes_up", "rule"],
          raw.map((r) => [
            r.log_timestamp,
            r.client_ip,
            r.server_ip,
            r.url,
            r.base_url,
            r.action ?? "",
            r.category ?? "",
            Number(r.bytes_downloaded) || 0,
            Number(r.bytes_uploaded) || 0,
            r.rule_name ?? r.rule_info ?? "",
          ]),
        ),
      )
      downloadCsv(`unetwatch-analytics-${range}-${Date.now()}.csv`, sections.join("\n\n"))
      toast({ title: "CSV exported", variant: "success" })
    } catch {
      toast({ title: "CSV export failed", variant: "error" })
    }
  }

  const handleExportPdf = () => {
    toast({ title: "Opening print dialog — Save as PDF", variant: "info" })
    window.print()
  }

  return (
    <div className="space-y-5">
      <PageHeader title="Analytics & Reports" description="Usage, enforcements, and raw findings.">
        <span className="text-xs font-medium text-muted-foreground">
          {rangeLabel(range)} · {summary?.source === "es" ? "live ES" : "findings table"}
        </span>
        {/* The auto-refresh tick is silent by design, so surface it beside the
            range label — the banner below carries the announced sentence.
            The slot is ALWAYS mounted and always occupies the same box, so a
            fetch coming or going can never insert a flex item and re-wrap the
            row. On narrow viewports it gets its own fixed-height line under
            the controls; at `lg` and up it joins the control row with a
            reserved width. Either way the element set, the order, and every
            className are identical in both states — only the text changes. */}
        <HeaderStatus active={loading} icon={Activity}>
          Loading analytics · <span className="font-mono tabular-nums">{elapsed}</span>
        </HeaderStatus>
        <Button variant="outline" onClick={handleExportPdf} aria-label="Export PDF">
          <Printer className="h-4 w-4" aria-hidden="true" />
          Export PDF
        </Button>
        <Button variant="outline" onClick={handleExportCsv} aria-label="Export CSV">
          <Download className="h-4 w-4" aria-hidden="true" />
          CSV
        </Button>
      </PageHeader>

      {/* ── Date range & comparison controls ───────────────────────── */}
      <div className="rounded-md border border-border bg-card p-4 shadow-sm">
        <div className="flex flex-wrap items-end gap-3">
          <div className="flex flex-col gap-1">
            <Label className="mb-0">Range</Label>
            <Select value={range} onChange={(v) => setRange(v as typeof range)} options={RANGE_OPTIONS} className="w-44" aria-label="Date range" />
          </div>
          <div className="flex flex-col gap-1">
            <Label className="mb-0">Compare to</Label>
            <Select
              value={compare}
              onChange={setCompare}
              options={COMPARE_OPTIONS}
              className="w-44"
              aria-label="Comparison period"
            />
          </div>
        </div>
      </div>

      {error && (
        <Callout action={<Button variant="outline" size="sm" onClick={() => void fetchAll()}>Retry</Button>}>
          {error}
        </Callout>
      )}

      {/* Refetch with panels already on screen: keep them mounted, report the
          read out loud. The slot is ALWAYS rendered so the `space-y-5` child
          count never changes (a conditional child would recompute every
          sibling's margin and shift the panels). `mb-0` zeroes the gap this
          0-height slot would otherwise own, so spacing matches having no slot
          at all. The cue is `absolute`, adding no height. First load still
          shows the skeleton grid below, untouched. */}
      <div className="relative mb-0">
        <LoadingIndicator
          active={refreshing}
          label="Refreshing analytics aggregates"
          startedAt={loadingStartedAt}
          className="absolute inset-x-0 top-0 z-10 max-w-md"
        />
      </div>

      {/* ── High-level usage metrics ───────────────────────────────── */}
      {loading && !summary ? (
        <SkeletonShape variant="stat-grid" />
      ) : (
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-5">
          <StatCard
            icon={Database}
            label="Total Volume Transferred"
            value={volumeValue}
            tone="info"
            hint={volumeHint}
          />
          <StatCard
            icon={ShieldAlert}
            label="Risks (ALLOW matches)"
            value={riskValue}
            tone="danger"
            hint={riskHint}
          />
          <StatCard
            icon={ShieldCheck}
            label="Enforcements (DENY)"
            value={enforcedValue}
            tone="success"
            hint={enforcedHint}
          />
          <StatCard icon={Server} label="Top Bandwidth Host" value={hostValue} hint={hostHint} />
          <StatCard icon={Clock} label="Peak Traffic Time" value={peakValue} hint={peakHint} />
        </div>
      )}

      {/* ── Trend charts ────────────────────────────────────────────── */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Daily Bandwidth Consumption (GB)" icon={Activity} description={`${rangeLabel(range)} · inbound vs outbound`}>
          {loading && !bandwidth ? (
            <SkeletonShape variant="chart" height={260} />
          ) : (
            <TrendCharts
              type="area"
              data={bandwidthPoints}
              labels={["inbound", "outbound"]}
              seriesNames={["Inbound", "Outbound"]}
              unit="GB"
              height={260}
              ariaLabel="Daily bandwidth consumption, inbound vs outbound"
            />
          )}
        </Panel>
        <Panel title="Daily Policy Enforcements (Allow vs Deny)" icon={Activity} description={`${rangeLabel(range)} · stacked — DENY are handled, not risk`}>
          {loading && !enforcements ? (
            <SkeletonShape variant="chart" height={260} />
          ) : (
            <TrendCharts
              type="stackedBar"
              data={enforcementPoints}
              labels={["allow", "deny"]}
              seriesNames={["Allow", "Deny"]}
              unit="reqs"
              height={260}
              ariaLabel="Daily policy enforcements, allow vs deny"
            />
          )}
        </Panel>
      </div>

      {/* ── Top aggregations tables ─────────────────────────────────── */}
      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Top Bandwidth Consuming Domains" icon={Globe}>
          <DataTable
            columns={domainColumns}
            data={topDomains?.items ?? []}
            rowId={(r) => r.domain}
            loading={loading && !topDomains}
            empty={{
              icon: Globe,
              title: "No domains in window",
              description: "Try a broader date range.",
              action: <Button variant="outline" size="sm" onClick={() => setRange("30d")}>Broaden range</Button>,
            }}
            viewKey="analytics-domains"
            ariaLabel="Top bandwidth consuming domains"
          />
        </Panel>
        <Panel title="Top findings clients" icon={Server}>
          <DataTable
            columns={clientsColumns}
            data={topClients?.items ?? []}
            rowId={(r) => r.client_ip}
            loading={loading && !topClients}
            empty={{
              icon: Server,
              title: "No clients with findings in window",
              description: "Client IPs with findings appear here.",
              action: <Button variant="outline" size="sm" onClick={() => setRange("30d")}>Broaden range</Button>,
            }}
            viewKey="analytics-clients"
            ariaLabel="Top findings clients"
          />
        </Panel>
      </div>

      {/* ── Raw data table ──────────────────────────────────────────── */}
      <Panel
        title="Raw Findings"
        icon={Database}
        description={`${rawTotal.toLocaleString()} docs · ${rangeLabel(range)} window`}
      >
        <Toolbar
          aria-label="Raw findings controls"
          className="mb-3"
          left={
            <>
              <SearchInput
                placeholder="Filter raw data (IP / URL)..."
                value={rawSearch}
                onChange={(v) => { setRawSearch(v); setRawPage(0) }}
                className="w-64"
                aria-label="Filter raw findings"
              />
              <Button
                variant={rawUniqueDomains ? "default" : "outline"}
                size="sm"
                onClick={() => setRawUniqueDomains((v) => !v)}
                aria-pressed={rawUniqueDomains}
              >
                Unique domains
              </Button>
            </>
          }
          right={
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <ArrowDownToLine className="h-3.5 w-3.5" aria-hidden="true" />
              Findings are ALLOW risk rows only (ADR 0001)
            </span>
          }
        />
        {rawError ? (
          <Callout className="mb-3" action={<Button variant="outline" size="sm" onClick={() => void fetchRaw()}>Retry</Button>}>
            {rawError}
          </Callout>
        ) : (
          <DataTable
            columns={rawColumns}
            data={rawUniqueDomains ? dedupeByDomain(raw) : raw}
            rowId={(r) => String(r.id)}
            loading={rawLoading && raw.length === 0}
            busy={rawLoading}
            total={rawTotal}
            page={rawPage}
            pageSize={rawPageSize}
            onPageChange={setRawPage}
            selectable
            bulkActions={[
              {
                label: "Delete",
                icon: Trash2,
                variant: "destructive",
                onClick: handleBulkDelete,
              },
            ]}
            empty={{
              icon: SearchX,
              title: "No findings in window",
              description: "Try a broader date range or clear the filter.",
              action: <Button variant="outline" size="sm" onClick={() => setRange("30d")}>Broaden range</Button>,
            }}
            viewKey="analytics-raw"
            ariaLabel="Raw findings"
          />
        )}
      </Panel>

    </div>
  )
}
