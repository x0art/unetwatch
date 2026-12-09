import { useCallback, useEffect, useMemo, useState } from "react"
import { Copy, GitCompare, ListPlus } from "lucide-react"
import {
  addClientIpToJaillist,
  bulkAddJaillist,
  bulkDeleteJaillist,
  deleteJaillistEntry,
  getJaillistIps,
  getJaillistUpstreamDiff,
  getJaillistUpstreamStatus,
  syncJaillistUpstream,
  type JaillistUpstreamDiff,
  type JaillistUpstreamStatus,
} from "../api"
import { FeedCard, type UpstreamFeedState } from "./BlacklistPage"
import { copyText } from "../lib/utils"
import {
  Button,
  Callout,
  ConfirmDialog,
  Dialog,
  Input,
  Label,
  LoadingIcon,
  SearchInput,
  PageHeader,
  useToast,
} from "./ui"

/** Human-readable rendering of a jaillist upstream diff, for the clipboard. */
function formatJaillistDiff(diff: JaillistUpstreamDiff): string {
  const lines: string[] = ["Jaillist — local vs upstream", ""]
  if (diff.disabled) {
    lines.push("Upstream is not configured — nothing to compare.")
  } else {
    lines.push(`upstream: ${diff.upstream_count}  local: ${diff.local_count}  unchanged: ${diff.unchanged_count}  local-only: ${diff.local_only_count}`)
    if (diff.to_add.length) {
      lines.push("Would be added:")
      for (const value of diff.to_add) lines.push(`+ ${value}`)
    }
    if (diff.to_prune.length) {
      lines.push("Would be removed:")
      for (const value of diff.to_prune) lines.push(`- ${value}`)
    }
    if (!diff.to_add.length && !diff.to_prune.length) lines.push("In sync — nothing would change.")
  }
  if (diff.deleted_from_upstream_list.length) {
    lines.push("")
    lines.push("Permanently deleted (blocked from sync re-add):")
    for (const value of diff.deleted_from_upstream_list) lines.push(`x ${value}`)
    lines.push("These will NOT come back on sync.")
  }
  if (diff.errors.length) {
    lines.push("Errors:")
    for (const e of diff.errors) lines.push(`${e.value}: ${e.error}`)
  }
  return lines.join("\n")
}

// WHY active: App.tsx keeps every visited page mounted behind a CSS `hidden`
// wrapper, so a hidden Jaillist page would keep firing its mount feed read.
// `active` (the current in-app view) gates that work; it defaults to true so
// the page behaves identically before App.tsx passes the prop.
export function JaillistPage({ active = true }: { active?: boolean } = {}) {
  const [ips, setIps] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // A refetch keeps the jail list mounted and reports itself quietly; a
  // refetch ERROR keeps it too, so a transient failure never blanks the feed.
  const haveEntries = ips.length > 0
  const [addValue, setAddValue] = useState("")
  const [adding, setAdding] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [search, setSearch] = useState("")
  const [deleteTarget, setDeleteTarget] = useState<string | null>(null)

  // Bulk add
  const [bulkOpen, setBulkOpen] = useState(false)
  const [bulkValue, setBulkValue] = useState("")
  const [bulkSubmitting, setBulkSubmitting] = useState(false)

  // Bulk delete (single-feed selection)
  const [selectMode, setSelectMode] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [confirmBulkDelete, setConfirmBulkDelete] = useState(false)

  // Upstream sync status for the single jail feed.
  const [upstreamStatus, setUpstreamStatus] = useState<JaillistUpstreamStatus | null>(null)
  const [upstreamSyncing, setUpstreamSyncing] = useState(false)

  // Upstream diff (compare local vs upstream, on demand).
  const [compareOpen, setCompareOpen] = useState(false)
  const [compareDiff, setCompareDiff] = useState<JaillistUpstreamDiff | null>(null)
  const [compareLoading, setCompareLoading] = useState(false)
  const [compareError, setCompareError] = useState<string | null>(null)

  const { toast } = useToast()

  const splitLines = useCallback((text: string) => {
    // Feeds are CRLF files — split on \r?\n so entries carry no \r residue
    // (residue would break row-delete/copy, which send the value back).
    return text.split(/\r?\n/).filter((l) => l.trim().length > 0)
  }, [])

  const q = search.trim().toLowerCase()
  const filteredIps = useMemo(
    () => (q ? ips.filter((i) => i.toLowerCase().includes(q)) : ips),
    [ips, q],
  )

  const load = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      const text = await getJaillistIps()
      setIps(splitLines(text))
    } catch (e) {
      const msg = (e as Error).message
      setError(msg)
      toast({ title: "Failed to load jaillist", description: msg, variant: "error" })
    } finally {
      setLoading(false)
    }
  }, [splitLines, toast])

  const loadUpstreamStatus = useCallback(async () => {
    try {
      setUpstreamStatus(await getJaillistUpstreamStatus())
    } catch {
      // Best-effort: the feed list still renders without upstream status.
    }
  }, [])

  // Keyed on `active` (not `load`/`loadUpstreamStatus`, which stay out of deps
  // on purpose): an inactive page reads nothing, the first visit has `active`
  // already true so it still loads immediately, and later visits refetch on
  // arrival.
  useEffect(() => {
    if (!active) return
    load()
    void loadUpstreamStatus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active])

  const jailUpstream: UpstreamFeedState = {
    configured: upstreamStatus?.urls_configured ?? false,
    lastSync: upstreamStatus?.last_sync ?? null,
    lastAdded: upstreamStatus?.last_added ?? 0,
    lastSkipped: upstreamStatus?.last_skipped ?? 0,
    lastErrors: upstreamStatus?.last_errors ?? 0,
    lastError: upstreamStatus?.last_error ?? null,
  }

  const handleFetchUpstream = async () => {
    setUpstreamSyncing(true)
    try {
      const res = await syncJaillistUpstream()
      if (res.ok) {
        const parts: string[] = []
        if (typeof res.fetched === "number") parts.push(`${res.fetched} fetched`)
        if (typeof res.added === "number") parts.push(`${res.added} added`)
        if (typeof res.skipped === "number") parts.push(`${res.skipped} skipped`)
        const errCount = res.errors?.length ?? 0
        if (errCount) parts.push(`${errCount} invalid`)
        toast({
          title: "Upstream fetch complete",
          description: parts.join(" · ") || "Nothing fetched",
          variant: errCount ? "error" : "success",
        })
      } else {
        toast({ title: "Upstream fetch failed", description: res.reason ?? "Unknown error", variant: "error" })
      }
      await loadUpstreamStatus()
      await load()
    } catch (e) {
      toast({ title: "Upstream fetch failed", description: (e as Error).message, variant: "error" })
    } finally {
      setUpstreamSyncing(false)
    }
  }

  const handleCompare = async () => {
    setCompareError(null)
    setCompareDiff(null)
    setCompareLoading(true)
    try {
      const diff = await getJaillistUpstreamDiff()
      if (!diff.ok) {
        setCompareError(diff.reason ?? "Failed to compare with upstream")
      } else {
        setCompareDiff(diff)
      }
    } catch (e) {
      setCompareError((e as Error).message)
    } finally {
      setCompareLoading(false)
      setCompareOpen(true)
    }
  }

  const copy = useCallback(
    async (text: string, label: string) => {
      const ok = await copyText(text)
      if (ok) toast({ title: `${label} copied`, variant: "success" })
      else toast({ title: "Copy failed", variant: "error" })
    },
    [toast],
  )

  const add = useCallback(async () => {
    const value = addValue.trim()
    if (!value) return
    setAdding(true)
    try {
      const res = await addClientIpToJaillist(value)
      setAddValue("")
      toast({ title: "Client IP jailed", description: res.added.join(", "), variant: "success" })
      await load()
    } catch (e) {
      toast({ title: "Failed to jail client IP", description: (e as Error).message, variant: "error" })
    } finally {
      setAdding(false)
    }
  }, [addValue, load, toast])

  const handleDelete = async () => {
    if (!deleteTarget) return
    const target = deleteTarget
    setDeleteTarget(null)
    setDeleting(true)
    try {
      await deleteJaillistEntry(target)
      toast({ title: "Removed from jaillist", description: target, variant: "success" })
    } catch (e) {
      toast({ title: "Delete failed", description: (e as Error).message, variant: "error" })
    } finally {
      await load()
      setDeleting(false)
    }
  }

  const requestDelete = useCallback((_kind: "url" | "ip" | "domain", value: string) => {
    setDeleteTarget(value)
  }, [])

  /* ── Bulk add ─────────────────────────────────────────────────── */
  const bulkLines = useMemo(
    () => bulkValue.split("\n").map((l) => l.trim()).filter(Boolean),
    [bulkValue],
  )

  const handleBulkAdd = async () => {
    if (bulkLines.length === 0) return
    setBulkSubmitting(true)
    try {
      const res = await bulkAddJaillist(bulkLines)
      const parts: string[] = []
      if (res.added.length) parts.push(`${res.added.length} added`)
      if (res.skipped.length) parts.push(`${res.skipped.length} already present`)
      if (res.errors.length) parts.push(`${res.errors.length} invalid`)
      toast({
        title: "Bulk add complete",
        description: parts.join(" · ") || "Nothing to add",
        variant: res.errors.length ? "error" : "success",
      })
      setBulkOpen(false)
      setBulkValue("")
      await load()
    } catch (e) {
      toast({ title: "Bulk add failed", description: (e as Error).message, variant: "error" })
    } finally {
      setBulkSubmitting(false)
    }
  }

  /* ── Bulk delete ──────────────────────────────────────────────── */
  const enterSelectMode = () => {
    setSelectMode(true)
    setSelected(new Set())
  }

  const exitSelectMode = () => {
    setSelectMode(false)
    setSelected(new Set())
  }

  const toggleSelect = useCallback((value: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(value)) next.delete(value)
      else next.add(value)
      return next
    })
  }, [])

  const handleBulkDelete = async () => {
    if (!selectMode || selected.size === 0) return
    const values = [...selected]
    setConfirmBulkDelete(false)
    setDeleting(true)
    try {
      const res = await bulkDeleteJaillist(values)
      toast({
        title: `Removed ${res.deleted} entr${res.deleted === 1 ? "y" : "ies"} from jaillist`,
        variant: "success",
      })
      exitSelectMode()
    } catch (e) {
      toast({ title: "Bulk delete failed", description: (e as Error).message, variant: "error" })
    } finally {
      await load()
      setDeleting(false)
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Jaillist"
        description="Jailed client IPs, consumed as a plain-text feed by the firewall/fail2ban enforcement layer via /api/jaillist/ips.txt."
      >
        <Button
          variant="outline"
          size="sm"
          onClick={handleCompare}
          disabled={compareLoading}
        >
          {compareLoading ? (
            <>
              <LoadingIcon className="h-3.5 w-3.5" />
              Comparing…
            </>
          ) : (
            <>
              <GitCompare className="h-3.5 w-3.5" />
              Compare with upstream
            </>
          )}
        </Button>
      </PageHeader>

      <div className="rounded-md border border-border bg-card shadow-sm space-y-4 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex min-w-0 flex-1 gap-2">
            <Input
              value={addValue}
              onChange={(e) => setAddValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") add()
              }}
              placeholder="Add client IP — e.g. 1.2.3.4"
            />
            <Button onClick={add} disabled={adding || !addValue.trim()}>
              {adding && <LoadingIcon />}
              {adding ? "Adding…" : "Add"}
            </Button>
          </div>
          <Button variant="outline" onClick={() => setBulkOpen(true)}>
            <ListPlus className="h-4 w-4" />
            Bulk add
          </Button>
        </div>

        {/* Search */}
        <div className="flex flex-wrap items-center gap-3">
          <SearchInput
            placeholder="Search jailed IPs..."
            value={search}
            onChange={setSearch}
            className="w-72"
            aria-label="Search jailed client IPs"
          />
          {q && (
            <span className="text-xs text-muted-foreground">
              {filteredIps.length} match
              {filteredIps.length === 1 ? "" : "es"}
            </span>
          )}
        </div>
      </div>

      {error && !haveEntries ? (
        <Callout action={<Button variant="outline" size="sm" onClick={load}>Retry</Button>}>
          {error}
        </Callout>
      ) : (
        <div className="space-y-4">
          {/* A refetch failure with entries already on screen still shows the
              error, but never hides the feed the operator can still act on. */}
          {error && haveEntries && (
            <Callout action={<Button variant="outline" size="sm" onClick={load}>Retry</Button>}>
              Refresh failed — {error}
            </Callout>
          )}
          <FeedCard
            title="Jailed client IPs"
            path="/api/jaillist/ips.txt"
            kind="ip"
            entries={filteredIps}
            totalEntries={ips.length}
            searchActive={!!q}
            loading={loading}
            refreshing={loading && haveEntries}
            onRefresh={load}
            onCopy={() => copy(ips.join("\n"), "IPs")}
            onDelete={requestDelete}
            selectMode={selectMode}
            selected={selected}
            onToggleSelect={toggleSelect}
            onEnterSelectMode={enterSelectMode}
            onClearSelection={exitSelectMode}
            onDeleteSelected={() => setConfirmBulkDelete(true)}
            disabled={deleting}
            onClearSearch={() => setSearch("")}
            upstream={upstreamStatus ? jailUpstream : undefined}
            upstreamSyncing={upstreamSyncing}
            onFetchUpstream={handleFetchUpstream}
          />
        </div>
      )}

      {/* Per-row delete confirm */}
      <ConfirmDialog
        open={!!deleteTarget}
        title="Remove from jaillist?"
        description={
          deleteTarget
            ? `${deleteTarget} will no longer be jailed.`
            : undefined
        }
        confirmLabel="Remove"
        variant="destructive"
        onConfirm={handleDelete}
        onCancel={() => setDeleteTarget(null)}
      />

      {/* Bulk delete confirm */}
      <ConfirmDialog
        open={confirmBulkDelete}
        title="Delete selected entries?"
        description={`${selected.size} selected entr${selected.size === 1 ? "y" : "ies"} will be removed from the jaillist. This cannot be undone.`}
        confirmLabel="Delete selected"
        variant="destructive"
        onConfirm={handleBulkDelete}
        onCancel={() => setConfirmBulkDelete(false)}
      />

      {/* Bulk add dialog */}
      <Dialog open={bulkOpen} onClose={() => setBulkOpen(false)} title="Bulk add to jaillist">
        <div className="space-y-4">
          <div>
            <Label>Values (one per line)</Label>
            <textarea
              className="flex min-h-[140px] w-full border border-border bg-background px-3 py-2 font-mono text-sm font-medium placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              value={bulkValue}
              onChange={(e) => setBulkValue(e.target.value)}
              placeholder={"1.2.3.4\n5.6.7.8"}
              autoFocus
            />
            <p className="mt-1.5 text-xs text-muted-foreground">
              {bulkLines.length === 0
                ? "Enter client IPs, one per line."
                : `${bulkLines.length} line${bulkLines.length === 1 ? "" : "s"} will be added`}
            </p>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="outline" onClick={() => setBulkOpen(false)} disabled={bulkSubmitting}>
              Cancel
            </Button>
            <Button onClick={handleBulkAdd} disabled={bulkLines.length === 0 || bulkSubmitting}>
              {bulkSubmitting ? "Adding…" : `Add${bulkLines.length > 0 ? ` (${bulkLines.length})` : ""}`}
            </Button>
          </div>
        </div>
      </Dialog>

      {/* Compare with upstream */}
      <Dialog
        open={compareOpen}
        onClose={() => {
          setCompareOpen(false)
          setCompareDiff(null)
          setCompareError(null)
          setCompareLoading(false)
        }}
        title="Compare with upstream"
        description="Upstream values missing locally would be added to the jaillist; local values missing upstream would be pruned."
      >
        <div className="space-y-4">
          {compareLoading ? (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <LoadingIcon className="h-3.5 w-3.5" aria-hidden="true" />
              Comparing feeds…
            </div>
          ) : compareError ? (
            <Callout title="Compare failed">{compareError}</Callout>
          ) : compareDiff ? (
            <>
              {compareDiff.disabled ? (
                <>
                  <Callout tone="warning">Upstream is not configured — nothing to compare.</Callout>
                  {compareDiff.deleted_from_upstream > 0 ? (
                    <section className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        Permanently deleted (blocked from sync re-add) ({compareDiff.deleted_from_upstream})
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        These will NOT come back on sync.
                      </p>
                      <ul className="text-xs font-mono space-y-1 list-disc pl-4">
                        {compareDiff.deleted_from_upstream_list.map((value) => (
                          <li key={value}>{value}</li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                </>
              ) : (
                <>
                  <h3 className="text-sm font-medium">Jail feed</h3>
                  <p className="text-xs text-muted-foreground">
                    upstream {compareDiff.upstream_count} · local {compareDiff.local_count} · unchanged {compareDiff.unchanged_count} · local-only {compareDiff.local_only_count}
                  </p>
                  {!compareDiff.ok && compareDiff.reason ? (
                    <Callout>{compareDiff.reason}</Callout>
                  ) : null}
                  {compareDiff.errors.length > 0 ? (
                    <div className="border border-border rounded-md p-2 text-xs text-muted-foreground">
                      {compareDiff.errors.map((e, i) => (
                        <div key={i}>{e.value}: {e.error}</div>
                      ))}
                    </div>
                  ) : null}
                  {compareDiff.to_add.length > 0 ? (
                    <section className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        Would be added ({compareDiff.to_add.length})
                      </h4>
                      <ul className="text-xs font-mono space-y-1 list-disc pl-4">
                        {compareDiff.to_add.map((value) => (
                          <li key={value}>{value}</li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                  {compareDiff.to_prune.length > 0 ? (
                    <section className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        Would be removed ({compareDiff.to_prune.length})
                      </h4>
                      <ul className="text-xs font-mono space-y-1 list-disc pl-4">
                        {compareDiff.to_prune.map((value) => (
                          <li key={value}>{value}</li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                  {compareDiff.deleted_from_upstream > 0 ? (
                    <section className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        Permanently deleted (blocked from sync re-add) ({compareDiff.deleted_from_upstream})
                      </h4>
                      <p className="text-xs text-muted-foreground">
                        These will NOT come back on sync.
                      </p>
                      <ul className="text-xs font-mono space-y-1 list-disc pl-4">
                        {compareDiff.deleted_from_upstream_list.map((value) => (
                          <li key={value}>{value}</li>
                        ))}
                      </ul>
                    </section>
                  ) : null}
                  {compareDiff.to_add.length === 0 && compareDiff.to_prune.length === 0 ? (
                    <p className="text-xs text-muted-foreground">In sync — nothing would change.</p>
                  ) : null}
                </>
              )}
              <div className="flex justify-end gap-2 pt-2">
                <Button variant="outline" onClick={() => setCompareOpen(false)}>
                  Close
                </Button>
                <Button
                  onClick={async () => {
                    await copy(formatJaillistDiff(compareDiff!), "Jaillist diff")
                  }}
                  disabled={!compareDiff || compareDiff.disabled}
                >
                  <Copy className="h-3.5 w-3.5" aria-hidden="true" />
                  Copy
                </Button>
              </div>
            </>
          ) : null}
        </div>
      </Dialog>
    </div>
  )
}
