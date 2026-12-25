/**
 * Server-side host-compatibility provider.
 *
 * The browser used to download the whole precomputed compat.json (~2.3 MB,
 * ~14k entries) over a 256 KB/s link just to read a handful of verdicts for the
 * plugins on screen. The host now owns that file: it fetches it from the
 * public dsh-compat-data repo (through the same proxy-aware path as the
 * catalog), caches it in memory and on disk, and answers POST /dsh-market/compat
 * with ONLY the requested keys. Freshness is anchored to the data's
 * `generatedAt` (when the scheduled GitHub Action produced it), never to when
 * this server happened to download it. Cached data is served immediately from
 * memory or disk (surviving restarts); a stale copy refreshes in the background
 * instead of making the browser wait. The browser's verdict semantics are
 * unchanged: missing keys come back as `unknown`/`undeclared`.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { marketFetch } from './net.ts'
import { logEvent } from './log.ts'

/** Upstream precomputed compatibility data (host version pinned by that repo). */
export const COMPAT_URL = 'https://raw.githubusercontent.com/conch-6/dsh-compat-data/main/compat.json'

/** Upstream rebuilds on a 6-hour cron; freshness follows its generatedAt. */
const COMPAT_TTL_MS = 6 * 60 * 60 * 1000

export interface HostCompatibility {
  status: 'compatible' | 'incompatible' | 'unknown'
  basis: 'manifest' | 'undeclared' | 'unavailable'
  requirement: string | null
  declarations: Array<{ kind: 'engine' | 'peer' | 'dependency'; package?: string; range: string }>
  retryAfterMs?: number
  catalogChanged?: true
}

type CompatData = {
  hostVersion: string | null
  generatedAt?: string
  catalogUpdated?: string
  count?: number
  plugins: Record<string, HostCompatibility>
}

let cached: CompatData | undefined
let pending: Promise<CompatData | null> | undefined
let nextRefreshAttemptAt = 0

/** When a stale refresh finds nothing newer yet, wait before trying again. */
const REFRESH_RETRY_INTERVAL_MS = 10 * 60 * 1000

function cachePath(): string {
  return join(resolveDshHome(), 'dsh-market', 'compat-cache', 'compat.json')
}

function readDisk(): CompatData | null {
  try {
    const file = cachePath()
    if (!existsSync(file)) return null
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as CompatData
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.plugins !== 'object' || parsed.plugins === null) return null
    return parsed
  } catch {
    return null
  }
}

function writeDisk(data: CompatData): void {
  try {
    const file = cachePath()
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(data), 'utf8')
    renameSync(tmp, file)
  } catch (error) {
    // Disk cache is a convenience; an in-memory answer still works.
    logEvent('warn', 'compat', `could not cache compat.json on disk — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function isFresh(data: CompatData): boolean {
  if (typeof data.generatedAt !== 'string') return false
  const generatedAt = Date.parse(data.generatedAt)
  if (!Number.isFinite(generatedAt)) return false
  return Date.now() - generatedAt < COMPAT_TTL_MS
}

function fetchFromUpstream(): Promise<CompatData | null> {
  if (pending !== undefined) return pending
  nextRefreshAttemptAt = Date.now() + REFRESH_RETRY_INTERVAL_MS
  pending = (async () => {
    try {
      const response = await marketFetch(COMPAT_URL, { signal: AbortSignal.timeout(60_000) })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const parsed = JSON.parse(await response.text()) as CompatData
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.plugins !== 'object' || parsed.plugins === null) {
        throw new Error('Invalid compatibility data')
      }
      const data: CompatData = {
        hostVersion: typeof parsed.hostVersion === 'string' ? parsed.hostVersion : null,
        generatedAt: parsed.generatedAt,
        catalogUpdated: parsed.catalogUpdated,
        count: parsed.count,
        plugins: parsed.plugins,
      }
      cached = data
      writeDisk(data)
      return data
    } catch (error) {
      logEvent('warn', 'compat', `could not fetch compat.json — ${error instanceof Error ? error.message : String(error)}`)
      return cached ?? readDisk()
    } finally {
      pending = undefined
    }
  })()
  return pending
}

/**
 * Get the compat data. Memory and disk survive as long as the file exists;
 * a stale copy is returned immediately and refreshed in the background.
 * Only a cold start with no cache on disk waits for upstream.
 */
export async function getCompatData(force = false): Promise<CompatData | null> {
  if (cached === undefined) {
    const disk = readDisk()
    if (disk !== null) cached = disk
  }
  if (cached !== undefined) {
    if (force || (!isFresh(cached) && Date.now() >= nextRefreshAttemptAt)) void fetchFromUpstream()
    return cached
  }
  return fetchFromUpstream()
}

export interface CompatQueryResult {
  hostVersion: string | null
  verdicts: Record<string, HostCompatibility>
  generatedAt?: string
  catalogUpdated?: string
  count?: number
}

/**
 * Only the requested keys, in the same shape the browser's `compat.plugins`
 * map expects. Keys not present are omitted; the client treats a missing entry
 * as unknown/undeclared, which is exactly the previous behavior.
 */
export async function queryCompat(keys: readonly string[], force = false): Promise<CompatQueryResult> {
  const data = await getCompatData(force)
  if (data === null) return { hostVersion: null, verdicts: {} }
  const verdicts: Record<string, HostCompatibility> = Object.create(null)
  for (const key of keys) {
    const verdict = data.plugins[key]
    if (verdict !== undefined) verdicts[key] = verdict
  }
  return {
    hostVersion: data.hostVersion,
    verdicts,
    ...(data.generatedAt !== undefined ? { generatedAt: data.generatedAt } : {}),
    ...(data.catalogUpdated !== undefined ? { catalogUpdated: data.catalogUpdated } : {}),
    ...(data.count !== undefined ? { count: data.count } : {}),
  }
}
