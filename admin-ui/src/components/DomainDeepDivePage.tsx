import {
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react"
import {
  Ban,
  Globe,
  Link2,
  Lock,
  Search,
  SearchX,
  ShieldAlert,
  ShieldCheck,
  Users,
  Copy,
} from "lucide-react"
import { useFilter, type TimeRange } from "../contexts/FilterContext"
import type { View } from "./Sidebar"
import {
  getDomainBreakdown,
  bulkAddBlacklist,
  bulkAddJaillist,
  timeRangeToMinutesLive,
  type DomainBreakdown,
  type DomainClientRow,
} from "../api"
import {
  Badge,
  Button,
  Callout,
  EmptyState,
  LoadingIcon,
  PageHeader,
  Panel,
  SearchInput,
  Select,
  SkeletonShape,
  StatCard,
  TableSkeleton,
  useToast,
} from "./ui"
import { DataTable, type DataTableColumn } from "./DataTable"
import { TrendCharts, type TrendPoint } from "./TrendCharts"
import { timeRangeToMinutesLive, useAbortable, useGeneration } from "../lib/utils"

function formatWhen(iso: string | null): string {
  if (!iso) return "—"
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return d.toLocaleString()
}

function formatCount(n: number): string {
  return n.toLocaleString()
}

function looksLikeDomain(s: string): boolean {
  const trimmed = s.trim()
  if (!trimmed) return false
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) return false
  return (
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("?") ||
    trimmed.startsWith("www.") ||
    /[a-z0-9-]*[a-z][a-z0-9-]*\.[a-z0-9-]+/i.test(trimmed)
  )
}

const TIME_RANGE_OPTIONS = [
  { value: "1h", label: "Last 1h" },
  { value: "24h", label: "Last 24h" },
  { value: "3d", label: "Last 3d" },
  { value: "7d", label: "Last 7d" },
  { value: "30d", label: "Last 30d" },
  { value: "90d", label: "Last 90d" },
  { value: "1y", label: "Last 1y" },
]

/* ── Page ───────────────────────────────────────────────────────────── */

export function DomainDeepDivePage({
  onNavigate,
  active = true,
}: {
  onNavigate?: (view: View) => void
  active?: boolean
} = {}) {
  const { globalFilter, setGlobalFilter, timeRange, setTimeRange } = useFilter()
  const { toast } = useToast()

  const [domain, setDomain] = useState("")
  const [searched, setSearched] = useState("")
  const [result, setResult] = useState<DomainBreakdown | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedIps, setSelectedIps] = useState<Set<string>>(new Set())

  const [jailedIndex, setJailedIndex] = useState<Record<string, true>>({})
  useEffect(() => {
    if (!active) return
    let cancelled = false
    import("../api").then(({ getJaillistSet }) => {
      getJaillistSet()
        .then((res) => {
          if (cancelled) return
          const next: Record<string, true> = {}
          for (const ip of res.ips) next[ip] = true
          setJailedIndex(next)
        })
        .catch(() => {
          if (!cancelled) setJailedIndex({})
        })
    })
    return () => {
      cancelled = true
    }
  }, [active])

  const runBreakdown = useAbortable()
  const { next: genNext, isCurrent: genCurrent } = useGeneration()
  const lookup = useCallback(
    async (target: string) => {
      const trimmed = target.trim()
      if (!trimmed) {
        setLoading(false)
        toast({ title: "Enter a domain", description: "Paste a domain (e.g. example.com) to investigate.", variant: "info" })
        return
      }
      const g = genNext()
      setLoading(true)
      setError(null)
      setSearched(trimmed)
      setSelectedIps(new Set())
      try {
        const res = await runBreakdown((signal) =>
          getDomainBreakdown(trimmed, {
            minutes: timeRangeToMinutesLive(timeRange),
            signal,
          }),
        )
        if (!genCurrent(g)) return
        if (res === undefined) {
          setLoading(false)
          return
        }
        setResult(res)
        setLoading(false)
      } catch (e) {
        if (!genCurrent(g)) return
        if ((e as Error).name === "AbortError") {
          setLoading(false)
          return
        }
        setError((e as Error).message)
        setResult(null)
        setLoading(false)
      }
    },
    [runBreakdown, genNext, genCurrent, toast, timeRange],
  )

  // Auto-investigate an incoming domain from the global filter.
  useEffect(() => {
    if (globalFilter && looksLikeDomain(globalFilter) && globalFilter !== domain) {
      setDomain(globalFilter)
      void lookup(globalFilter)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [globalFilter])

  const handleOpenHost = useCallback((ip: string) => {
    if (!ip) return
    setGlobalFilter(ip)
    try {
      window.localStorage.setItem("unetwatch_view", "host")
    } catch {
      /* ignore */
    }
    onNavigate?.("host")
  }, [setGlobalFilter, onNavigate])

  const handleOpenUrl = useCallback((url: string) => {
    if (!url) return
    setGlobalFilter(url)
    try {
      window.localStorage.setItem("unetwatch_view", "url")
    } catch {
      /* ignore */
    }
    onNavigate?.("url")
  }, [setGlobalFilter, onNavigate])

  const handleBlacklistSelected = async () => {
    const ips = [...selectedIps]
    if (ips.length === 0) {
      toast({ title: "No IPs selected", variant: "info" })
      return
    }
    try {
      const res = await bulkAddBlacklist(ips)
      setSelectedIps(new Set())
      toast({
        title: "Blacklist submitted",
        description: `${res.added.length} added${res.skipped.length ? `, ${res.skipped.length} skipped` : ""}`,
        variant: res.added.length > 0 ? "success" : "info",
      })
    } catch (e) {
      toast({ title: "Blacklist failed", description: (e as Error).message, variant: "error" })
    }
  }

  const handleJaillistSelected = async () => {
    const ips = [...selectedIps]
    if (ips.length === 0) {
      toast({ title: "No IPs selected", variant: "info" })
      return
    }
    try {
      const res = await bulkAddJaillist(ips)
      setSelectedIps(new Set())
      toast({
        title: "Jaillist submitted",
        description: `${res.added.length} added${res.skipped.length ? `, ${res.skipped.length} skipped` : ""}`,
        variant: res.added.length > 0 ? "success" : "info",
      })
    } catch (e) {
      toast({ title: "Jail failed", description: (e as Error).message, variant: "error" })
    }
  }

  const handleCopyIps = async () => {
    const ips = [...selectedIps]
    if (ips.length === 0) {
      toast({ title: "No IPs selected", variant: "info" })
      return
    }
    try {
      await navigator.clipboard.writeText(ips.join("\n"))
      setSelectedIps(new Set())
      toast({
        title: "Copied client IPs",
        description: ips.join(", "),
        variant: "success",
      })
    } catch (e) {
      toast({ title: "Copy failed", description: (e as Error).message, variant: "error" })
    }
  }

  const trendData = useMemo<TrendPoint[]>(
    () => (result?.timeline ?? []).map((t) => ({ bucket: t.bucket, count: t.count })),
    [result],
  )

  const topClient = useMemo(() => {
    if (!result?.clients.length) return null
    return result.clients[0]
  }, [result])

  const clientColumns: DataTableColumn<DomainClientRow>[] = useMemo(
    () => [
      {
        id: "select",
        slot: "select",
        header: "",
        enableSorting: false,
        enableColumnFilter: false,
        width: "w-12",
        cell: (r) => (
          <input
            type="checkbox"
            checked={selectedIps.has(r.client_ip)}
            onChange={() =>
              setSelectedIps((prev) => {
                const next = new Set(prev)
                if (next.has(r.client_ip)) next.delete(r.client_ip)
                else next.add(r.client_ip)
                return next
              })
            }
            aria-label={`Select ${r.client_ip}`}
          />
        ),
      },
      {
        id: "client_ip",
        slot: "identity",
        header: "Client IP",
        filterType: "text",
        accessor: (r) => r.client_ip,
        cell: (r) => (
          <span className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => handleOpenHost(r.client_ip)}
              className="inline-flex items-center gap-1 font-mono text-xs font-semibold text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
              title="Open in Host Inspector"
            >
              {r.client_ip}
            </button>
            {jailedIndex[r.client_ip] ? <Badge variant="destructive">Jailed</Badge> : null}
          </span>
        ),
      },
      {
        id: "requests",
        slot: "measures",
        header: "Requests",
        filterType: "number",
        accessor: (r) => r.requests,
        align: "right",
        cell: (r) => <span className="font-mono text-xs tabular-nums">{formatCount(r.requests)}</span>,
        width: "w-20",
      },
      {
        id: "last_seen",
        slot: "measures",
        header: "Last seen",
        filterType: "datetime",
        accessor: (r) => r.last_seen ?? "",
        cell: (r) => (
          <span className="whitespace-nowrap font-mono text-xs text-muted-foreground">{formatWhen(r.last_seen)}</span>
        ),
        width: "w-44",
      },
      {
        id: "actions",
        slot: "verdict",
        header: "Actions (ALLOW/DENY)",
        filterType: "enum",
        accessor: (r) => `${r.allow}/${r.deny}`,
        cell: (r) => (
          <span className="flex items-center gap-2">
            <Badge variant={r.allow > 0 ? "success" : "secondary"}>{r.allow} ALLOW</Badge>
            <Badge variant={r.deny > 0 ? "destructive" : "secondary"}>{r.deny} DENY</Badge>
          </span>
        ),
        width: "w-40",
      },
    ],
    [handleOpenHost, jailedIndex, selectedIps],
  )

  const showSkeleton = loading && !result
  const hasData = !!result && result.total_requests > 0

  return (
    <div className="space-y-5">
      <PageHeader title="Domain Investigation" description="Which client IPs reached this domain, and the analytics for both.">
        <Button variant="outline" onClick={() => lookup(domain)} disabled={loading} aria-busy={loading}>
          {loading ? <LoadingIcon /> : <Search className="h-4 w-4" aria-hidden="true" />}
          Lookup
        </Button>
      </PageHeader>

      <form
        className="rounded-md border border-border bg-card p-4 shadow-sm"
        onSubmit={(e) => {
          e.preventDefault()
          void lookup(domain)
        }}
      >
        <div className="flex flex-wrap items-center gap-2">
          <SearchInput
            placeholder="Domain to investigate (e.g. example.com)"
            value={domain}
            onChange={setDomain}
            className="flex-1 min-w-[280px] font-mono text-[13px]"
            aria-label="Domain search"
          />
          <button
            type="submit"
            className="min-w-[150px]"
            disabled={loading}
            aria-busy={loading}
          >
            {loading ? <LoadingIcon /> : <Search className="h-4 w-4" aria-hidden="true" />}
            Lookup
          </button>
          <Select
            value={timeRange}
            onChange={(v) => setTimeRange(v as TimeRange)}
            options={TIME_RANGE_OPTIONS}
            size="sm"
            aria-label="Time range"
          />
        </div>
      </form>

      {error && (
        <Callout action={<Button variant="outline" size="sm" onClick={() => void lookup(searched || domain)}>Retry</Button>}>
          {error}
        </Callout>
      )}

      {showSkeleton && (
        <div className="space-y-5">
          <SkeletonShape variant="stat-grid" count={4} className="lg:grid-cols-4 xl:grid-cols-4" />
          <TableSkeleton columns={[{} as any, { width: "w-20" }, { width: "w-44" }, { width: "w-40" }]} rows={8} selectable />
        </div>
      )}

      {hasData && (
        <>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <StatCard
              icon={Users}
              label="Total requests"
              value={formatCount(result.total_requests)}
              tone="info"
              hint={`${result.unique_ips} unique client IP(s)`}
            />
            <StatCard
              icon={Globe}
              label="Unique client IPs"
              value={formatCount(result.unique_ips)}
              tone="warning"
              hint="Distinct clients reaching this domain"
            />
            <StatCard
              icon={ShieldAlert}
              label="Enforcements (DENY)"
              value={formatCount(result.enforcements)}
              tone="danger"
              hint="Proxy-handled DENYs for this domain"
            />
            <StatCard
              icon={ShieldCheck}
              label="Top client IP"
              value={
                topClient
                  ? <span className="block max-w-[200px] truncate font-mono text-xs" title={topClient.client_ip}>{topClient.client_ip}</span>
                  : "—"
              }
              tone="default"
              hint={topClient ? `top: ${formatCount(topClient.requests)} reqs` : "—"}
            />
          </div>

          {/* Client IP table */}
          <Panel title="Client IPs accessing this domain" icon={Users} description="Per-client request counts, last seen, and ALLOW/DENY breakdown.">
            <div className="flex flex-wrap items-center gap-2 mb-3">
              <span className="text-xs font-medium text-muted-foreground">
                {result.clients.length} client IP(s)
              </span>
            </div>
            <DataTable
              columns={clientColumns}
              data={result.clients}
              rowId={(r) => r.client_ip}
              loading={loading}
              selectable
              bulkActions={[
                {
                  label: "Blacklist",
                  icon: Ban,
                  variant: "destructive",
                  onClick: handleBlacklistSelected,
                },
                {
                  label: "Jaillist",
                  icon: Lock,
                  variant: "destructive",
                  onClick: handleJaillistSelected,
                },
                { label: "Copy IPs", icon: Copy, onClick: handleCopyIps },
              ]}
              viewKey="domain-clients"
              defaultSortBy="requests"
              defaultSortDir="desc"
              empty={{
                icon: SearchX,
                title: "No client IPs",
                description: "This domain has no clients in the selected window.",
                action: <Button variant="outline" size="sm" onClick={() => void lookup(domain)}>Search again</Button>,
              }}
              ariaLabel="Client IPs accessing this domain"
            />
          </Panel>

          {/* Top URLs panel */}
          <Panel title="Top URLs for this domain" icon={Link2} description="Click a URL to investigate who else reached it.">
            {result.top_urls.length > 0 ? (
              <div className="divide-y divide-border">
                {result.top_urls.map((u) => (
                  <button
                    key={u.url}
                    type="button"
                    onClick={() => handleOpenUrl(u.url)}
                    className="flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors hover:bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
                  >
                    <span className="block max-w-[60%] flex-1 truncate font-mono text-[13px] font-semibold" title={u.url}>
                      {u.url}
                    </span>
                    <span className="ml-auto font-mono text-[13px] font-bold tabular-nums">{formatCount(u.count)}</span>
                    <span className="ml-2 font-mono text-xs text-muted-foreground">{formatWhen(u.last_seen)}</span>
                    <Link2 className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  </button>
                ))}
              </div>
            ) : (
              <EmptyState icon={Link2} title="No URLs" description="No URLs observed for this domain in the window." />
            )}
          </Panel>

          {/* Trend chart */}
          <Panel title="Hourly volume" icon={Globe} description="Requests per hour over the selected window.">
            {trendData.length > 0 ? (
              <TrendCharts
                type="area"
                data={trendData}
                labels={["count"]}
                seriesNames={["Requests"]}
                height={220}
                unit="reqs"
                ariaLabel="Domain hourly request volume"
              />
            ) : (
              <EmptyState icon={Globe} title="No timeline data" description="No hourly volume recorded for this domain." />
            )}
          </Panel>
        </>
      )}

      {!loading && !result && !error && !showSkeleton && (
        <EmptyState
          icon={Globe}
          title="Domain Investigation"
          description="Enter a domain above to see which client IPs reached it, with per-client breakdowns, top URLs, and hourly volume."
          action={<Button variant="outline" size="sm" onClick={() => void lookup("example.com")}>Try example.com</Button>}
        />
      )}
    </div>
  )
}

export default DomainDeepDivePage
