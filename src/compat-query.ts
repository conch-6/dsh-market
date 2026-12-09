/**
 * Server-side host-compatibility provider.
 *
 * The browser used to download the whole precomputed compat.json (~2.3 MB,
 * ~14k entries) over a 256 KB/s link just to read a handful of verdicts for the
 * plugins on screen. The host now owns that file: it fetches it from the
 * public dsh-compat-data repo (through the same proxy-aware path as the
 * catalog), caches it in memory and on disk, and answers GET /dsh-market/compat
 * with ONLY the requested keys. The browser's verdict semantics are unchanged:
 * missing keys come back as `unknown`/`undeclared` exactly as before.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { marketFetch } from './net.ts'
import { logEvent } from './log.ts'

/** Upstream precomputed compatibility data (host version pinned by that repo). */
export const COMPAT_URL = 'https://raw.githubusercontent.com/conch-6/dsh-compat-data/main/compat.json'

/** How long a successfully fetched compat.json is considered fresh. */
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

let cached: { data: CompatData; loadedAt: number } | undefined
let pending: Promise<CompatData | null> | undefined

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
    writeFileSync(file, JSON.stringify(data), 'utf8')
  } catch (error) {
    // Disk cache is a convenience; an in-memory answer still works.
    logEvent('warn', 'compat', `could not cache compat.json on disk — ${error instanceof Error ? error.message : String(error)}`)
  }
}

function isFresh(record: { loadedAt: number }): boolean {
  return Date.now() - record.loadedAt < COMPAT_TTL_MS
}

/**
 * Get the compat data, using disk then memory then upstream. Returns null on
 * total failure (caller falls back to the empty/unknown table).
 */
export async function getCompatData(force = false): Promise<CompatData | null> {
  if (!force && cached !== undefined && isFresh(cached)) return cached.data
  if (pending !== undefined) return pending
  pending = (async () => {
    try {
      const response = await marketFetch(COMPAT_URL, { signal: AbortSignal.timeout(30_000) })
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
      cached = { data, loadedAt: Date.now() }
      writeDisk(data)
      return data
    } catch (error) {
      logEvent('warn', 'compat', `could not fetch compat.json — ${error instanceof Error ? error.message : String(error)}`)
      // Fall back to a stale memory or disk copy rather than going empty.
      if (cached !== undefined) return cached.data
      const disk = readDisk()
      if (disk !== null) {
        cached = { data: disk, loadedAt: Date.now() }
        return disk
      }
      return null
    } finally {
      pending = undefined
    }
  })()
  return pending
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
