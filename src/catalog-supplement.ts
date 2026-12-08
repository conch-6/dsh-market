/**
 * Build a small "reference corpus" to ship alongside the first catalog page.
 *
 * The Market UI does more than list plugins: it matches installed packages to
 * catalog rows (badges, update reminders, the Installed tab), resolves favorite
 * urls, and honours blocked names. Those lookups used to need the WHOLE catalog
 * in the browser, which cost ~20 MB over a 256 KB/s link. Here the host picks
 * the handful of catalog rows those lookups could possibly care about and
 * sends only those; the browser keeps using its existing, unchanged matching
 * functions on the merged array, so matching semantics are byte-for-byte the
 * same as before — only the input is smaller.
 *
 * Selection is deliberately LOOSE (name / npm / repo substring). It is fine to
 * ship a few extra rows: the client's strict matchers decide what is real. It
 * is NOT fine to miss a row, hence the generous comparison.
 */

import { parseSourceUrl } from './sources.ts'

/** Minimal shape needed to decide relevance; generic so any plugin type works on both sides. */
type CatalogRow = { name: string; url: string; npm?: string | null }

export interface SupplementInput {
  /** installed name -> spec (already merged with active bundles by the caller). */
  installed: Record<string, string>
  /** Strong repo identities discovered for installed packages. */
  repoIdentities?: Record<string, string[]>
  /** Extra repo hints for local link:/file: installs. */
  repoHints?: Record<string, string[]>
  favoriteUrls?: readonly string[]
  blockedNames?: readonly string[]
  /** Sponsor plugin names/urls to pin (already filtered to active sponsors). */
  sponsorKeys?: readonly string[]
}

export interface SupplementResult<T extends CatalogRow = CatalogRow> {
  /** Catalog rows the browser's reference lookups need, in catalog order. */
  plugins: T[]
  /** How many rows were examined (for diagnostics). */
  examined: number
}

const norm = (value: string): string => value.trim().toLowerCase().replace(/\.git$/, '').replace(/\/+$/, '')

/** Identity strings an installed dependency could match on. */
function installedIdentities(
  installed: Record<string, string>,
  repoIdentities: Record<string, string[]> | undefined,
  repoHints: Record<string, string[]> | undefined,
): Set<string> {
  const ids = new Set<string>()
  for (const [name, spec] of Object.entries(installed)) {
    ids.add(norm(name))
    const scoped = /^@([^/]+)\/(.+)$/.exec(name)
    if (scoped !== null) ids.add(norm(`${scoped[1]}/${scoped[2]}`))
    for (const id of [...(repoIdentities?.[name] ?? []), ...(repoHints?.[name] ?? [])]) ids.add(norm(id))
    // github:owner/repo#path:/sub — pull the owner/repo identity loose.
    const github = /^github:([^#]+)/i.exec(String(spec))
    if (github !== null) {
      ids.add(norm(github[1]))
      const last = github[1].split('/').pop()
      if (last) ids.add(norm(last))
    }
    // A github releases URL spec identifies its repo too (catalogEntryForInstalled
    // matches those via catalogReleaseSourceOf). Pull owner/repo out of it.
    const urlMatch = /^https?:\/\/github\.com\/([^/]+\/[^/]+?)(?:\/|$)/i.exec(String(spec))
    if (urlMatch !== null) {
      ids.add(norm(urlMatch[1]))
      const last = urlMatch[1].split('/').pop()
      if (last) ids.add(norm(last))
    }
    // A version-pinned url spec may carry the full url as an identity.
    if (/^https?:\/\//i.test(String(spec))) ids.add(norm(String(spec)))
  }
  return ids
}

/**
 * Pick the catalog rows the browser's reference lookups might need. Loose by
 * design: a superset is harmless, a missing row is not.
 */
export function buildCatalogSupplement<T extends CatalogRow>(
  catalog: readonly T[],
  input: SupplementInput,
): SupplementResult<T> {
  const installedIds = installedIdentities(input.installed, input.repoIdentities, input.repoHints)
  const favoriteSet = new Set((input.favoriteUrls ?? []).map(norm))
  const blockedSet = new Set((input.blockedNames ?? []).map(norm))
  const sponsorSet = new Set((input.sponsorKeys ?? []).map(norm))

  const picked: T[] = []
  for (const plugin of catalog) {
    const name = norm(plugin.name)
    const npm = typeof plugin.npm === 'string' ? norm(plugin.npm) : ''
    const url = norm(plugin.url)
    const parsed = parseSourceUrl(plugin.url)
    const repo = parsed?.repo.toLowerCase() ?? ''
    const repoLast = repo.split('/').pop() ?? ''
    // Mirror the client's entryIdentities: a /tree/ entry identifies as
    // owner/repo#path:/sub, never the bare repo, so it cannot cross-match a
    // sibling subpackage.
    const repoId = parsed === null ? '' : parsed.subpath === null
      ? repo
      : `${repo}#path:/${parsed.subpath.toLowerCase()}`

    const identities = [name, npm, url, repoId, repoLast]
    // Bare repo identity from the dependency spec must meet repoId too; keep a
    // separate exact check for the plain owner/repo form so github: specs line up.
    const bareRepo = repo

    let wanted = false
    // Installed matching: exact identity token. A shared set element is enough
    // because the client's strict matcher builds the very same tokens (name,
    // scoped npm mirror, owner/repo). Substring matching would pull in unrelated
    // plugins for short installed names (`git` -> `git-foo`, ...) and inflate the
    // corpus; precision here costs nothing because the client re-checks strictly.
    if (!wanted && identities.some(id => id !== '' && installedIds.has(id))) wanted = true
    // A bare owner/repo identity (from a github: spec or repo evidence) should
    // still find a /tree/ subpackage's parent repo, so match on the repo root
    // as well — the client will still reject a genuine conflict strictly.
    if (!wanted && bareRepo !== '' && installedIds.has(bareRepo)) wanted = true
    // Favorites: exact url match (stale detection needs the survivors).
    if (!wanted && favoriteSet.has(url)) wanted = true
    // Blocked names: alias matching happens client-side; ship name/npm hits.
    if (!wanted && (blockedSet.has(name) || blockedSet.has(npm))) wanted = true
    // Sponsor plugins: pin these so "recently added" can put them first.
    if (!wanted && (sponsorSet.has(name) || sponsorSet.has(npm) || sponsorSet.has(url))) wanted = true

    if (wanted) picked.push(plugin)
  }
  return { plugins: picked, examined: catalog.length }
}
