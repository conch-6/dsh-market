/**
 * Periodic npm-latest check for the market's own package.
 *
 * The heading's upstream hint must not depend on the update monitor (off by
 * default) nor on every market page open hitting npm. This module polls the
 * published latest version at most once per interval, persists the answer
 * under `<DSH_HOME>/dsh-market/upstream-latest.json`, and only reports —
 * a local `link:` checkout is never offered an update through it.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveDshHome } from './home-paths.ts'
import { fetchNpmLatest } from './updates.ts'

/** How often the npm latest version is refreshed (hours). */
export const UPSTREAM_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000
/** Delay the first fetch so plugin boot is not blocked by a network call. */
const START_DELAY_MS = 10_000
/** Retry delay after a failed or empty lookup, kept shorter than the interval. */
const RETRY_DELAY_MS = 30 * 60 * 1000

export interface UpstreamLatestSnapshot {
  latest: string | null
  checkedAt: number | null
}

export interface UpstreamLatestMonitor {
  snapshot(): UpstreamLatestSnapshot
  dispose(): void
}

/** The published npm name this checkout declares. */
export function marketPackageName(): string {
  try {
    const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { name?: unknown }
    if (typeof manifest.name === 'string' && manifest.name !== '') return manifest.name
  } catch { /* fall through to the well-known name */ }
  return 'dshmarket'
}

export function upstreamLatestCachePath(home = resolveDshHome()): string {
  return join(home, 'dsh-market', 'upstream-latest.json')
}

export function createUpstreamLatestMonitor(options: {
  name?: string
  intervalMs?: number
  startDelayMs?: number
  cachePath?: string
  fetchLatest?: (name: string) => Promise<string | null>
} = {}): UpstreamLatestMonitor {
  const name = options.name ?? marketPackageName()
  const intervalMs = options.intervalMs ?? UPSTREAM_CHECK_INTERVAL_MS
  const startDelayMs = options.startDelayMs ?? START_DELAY_MS
  const cachePath = options.cachePath ?? upstreamLatestCachePath()
  const fetchLatest = options.fetchLatest ?? fetchNpmLatest
  let latest: string | null = null
  let checkedAt: number | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  let running = false

  // A corrupt or missing cache is simply "not checked yet".
  try {
    if (existsSync(cachePath)) {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as { latest?: unknown; checkedAt?: unknown }
      if (typeof cached.latest === 'string' && cached.latest !== '') latest = cached.latest
      if (typeof cached.checkedAt === 'number' && Number.isFinite(cached.checkedAt)) checkedAt = cached.checkedAt
    }
  } catch { /* ignore unreadable cache */ }

  const persist = (): void => {
    try {
      mkdirSync(dirname(cachePath), { recursive: true })
      writeFileSync(cachePath, JSON.stringify({ latest, checkedAt }), 'utf8')
    } catch { /* best-effort cache; the next check overwrites it */ }
  }

  const schedule = (delay: number): void => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (disposed) return
    timer = setTimeout(() => { void check() }, delay)
    timer.unref?.()
  }

  const check = async (): Promise<void> => {
    if (disposed || running) return
    running = true
    let ok = false
    try {
      const next = await fetchLatest(name)
      if (disposed) return
      if (typeof next === 'string' && next !== '') {
        latest = next
        checkedAt = Date.now()
        persist()
        ok = true
      }
    } catch { /* treated as a failed check below */ } finally {
      running = false
      if (!disposed) schedule(ok ? intervalMs : Math.min(RETRY_DELAY_MS, intervalMs))
    }
  }

  const age = checkedAt === null ? Infinity : Date.now() - checkedAt
  schedule(age >= intervalMs ? startDelayMs : Math.max(0, intervalMs - age))

  return {
    snapshot: () => ({ latest, checkedAt }),
    dispose: () => {
      disposed = true
      if (timer !== undefined) clearTimeout(timer)
      timer = undefined
    },
  }
}
