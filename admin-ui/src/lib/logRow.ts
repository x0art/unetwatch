import type { QueryDoc } from "../api"

export type LogRow = QueryDoc & {
  /** Spec aliases — present when NormalizedAppState shape is used */
  id?: string | number
  src_ip?: string
  src_host?: string | null
  dest_ip?: string
  domain?: string
  duration_ms?: number | null
  matched_pattern_id?: string | null
  matched_pattern_name?: string | null
}

export function getSrcIp(r: LogRow): string {
  return (r.src_ip ?? (r as unknown as QueryDoc).client_ip ?? "") as string
}

export function getDestIp(r: LogRow): string {
  return (r.dest_ip ?? (r as unknown as QueryDoc).server_ip ?? "") as string
}

export function getDurationMs(r: LogRow): number | null {
  if (typeof r.duration_ms === "number" && Number.isFinite(r.duration_ms)) return r.duration_ms
  const s = (r as unknown as QueryDoc).duration_seconds
  if (typeof s === "number" && Number.isFinite(s)) return Math.round(s * 1000)
  return null
}

export function getRowId(r: LogRow): string {
  if (typeof r.id === "string" || typeof r.id === "number") return String(r.id)
  // Discriminate the new/enforcement twin of one request, exactly as
  // `queryRowId` does for the Query grid: without this the two rows share a
  // React key and a selection id. `accounting_tag` is the derived split (the
  // preferred discriminator); when a looser row carries no tag, fall back to
  // `action` — also stable per row and, like the tag, the thing that tells a
  // DENY row apart from the ALLOW row of the same request. Both may be empty
  // on a malformed row, so the trailing `|` is a last resort rather than a
  // silent collapse.
  const tag = typeof r.accounting_tag === "string" ? r.accounting_tag : ""
  const action = typeof r.action === "string" ? r.action : ""
  return `${r.timestamp}|${r.client_ip ?? getSrcIp(r)}|${r.url}|${tag || action}`
}

export function getMatchedRule(r: LogRow): string {
  if (r.matched_pattern_name) return r.matched_pattern_name
  if (r.matched_pattern_id) return r.matched_pattern_id
  const blocked = (r as unknown as { blocked_by?: string[] }).blocked_by
  if (Array.isArray(blocked) && blocked.length > 0) return blocked.join(", ")
  return "—"
}

export function getSrcHost(r: LogRow): string | null {
  return (
    (r.src_host ??
      (r as unknown as { client_host?: string | null }).client_host ??
      (r as unknown as { hostname?: string | null }).hostname ??
      null) as string | null
  )
}

export function actionVariant(action: string): "success" | "destructive" | "warning" | "secondary" {
  if (action === "ALLOW") return "success"
  if (action === "DENY") return "destructive"
  if (action === "FLAG") return "warning"
  return "secondary"
}

export function hostOfUrl(url: string): string {
  if (!url) return ""
  try {
    let normalized = url
    if (normalized.startsWith("//")) normalized = `https:${normalized}`
    else if (!normalized.includes("://")) normalized = `https://${normalized}`
    return new URL(normalized).hostname
  } catch {
    return url.split("/")[0]?.split(":")[0] ?? url
  }
}

/**
 * Destination DOMAIN for a row — the thing the operator acts on when a row is
 * flagged. Resolved as `base_url` when the backend supplied it, else derived
 * from the full `url` via {@link hostOfUrl}. Falls back to the row's `domain`
 * field, then "unknown" so callers never aggregate on an empty key.
 *
 * Deliberately NOT derived from `blocked_by`/the matched pattern: the backend
 * reports domain-level matches through `blocked_by`, and the UI must show the
 * domain the row actually went to, not a restatement of the pattern.
 */
export function getDestDomain(r: Pick<LogRow, "base_url" | "url" | "domain">): string {
  const baseUrl = (r.base_url ?? "").trim()
  if (baseUrl) return baseUrl
  const host = hostOfUrl((r.url ?? "").trim())
  if (host) return host
  const domain = (r.domain ?? "").trim()
  return domain || "unknown"
}
