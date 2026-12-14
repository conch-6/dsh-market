/**
 * Pure catalog search/filter/sort helpers shared by the Market UI and the
 * server. Deliberately free of React and browser APIs so this module can be
 * loaded in Node.
 */

import { SEARCH_SYNONYM_GROUPS } from './search-synonyms.ts'
import { NPM_NAME_RE, parseSourceUrl } from './sources.ts'

/** Localized text keyed by language ('zh' / 'en'). */
export type LocalizedText = Record<string, string | undefined>

export interface RegistryPlugin {
  name: string
  owner: string
  url: string
  npm?: string | null
  tarball?: string | null
  /** Server-provided revision of this GitHub-only entry's compatibility source. */
  compatibilityRevision?: string
  /** One legacy category id or several category ids. */
  category: string | string[]
  description?: LocalizedText
  stars?: number | null
  starsCheckedAt?: string | null
  /** Lifetime downloads of every public Release asset, not installations or users. */
  githubReleaseDownloads?: number | null
  githubReleaseDownloadsCheckedAt?: string | null
  /**
   * Registry downloads in the last 30 days (npm + npmmirror when available),
   * when the entry has a published package. Absent means "no npm package" —
   * a coverage gap, not a zero.
   */
  downloads?: number | null
  /** Optional 30-day breakdown between npmjs.org and registry.npmmirror.com. */
  downloadsNpm?: number | null
  downloadsNpmmirror?: number | null
  /** Source-reported download window; absent dates must not be inferred. */
  downloadsStart?: string | null
  downloadsEnd?: string | null
  downloadsCheckedAt?: string | null
  /**
   * Catalog npm `latest` (awesome-dsh-plugin / dsh-market#348). Shown in the
   * discover byline only when it is a non-empty string.
   */
  version?: string | null
  added?: string
  install?: string
  /**
   * Catalog-side deprecation flags (#60): absent for every normal entry, so
   * catalogs without the fields render exactly as before.
   */
  deprecated?: boolean
  /** Catalog name of the suggested replacement plugin, when deprecated. */
  replacement?: string
  /**
   * Capability disclosure (#401), scanned at catalog build time from the
   * artifact a user would install. ABSENT means "never scanned" and `[]`
   * means "scanned, nothing detected" — the card renders those two as
   * different sentences (未扫描 / 未检出), because only one of them is a
   * statement about the plugin. Never a verdict: see `capabilityNote`.
   */
  capabilities?: string[]
  capabilityRedLines?: string[]
  capabilityCheckedAt?: string | null
  /** Catalog-declared storefront tile; same image gate as screenshots; optional. */
  icon?: string | null
  /** Author-curated screenshot URLs from the registry (#61); optional. */
  screenshots?: string[]
  /** The version an administrator's policy fixed; the card says so. */
  pinned?: string
  /**
   * Which added catalog listed this entry. Absent for the public catalog's
   * own entries, so nothing about an ordinary card changes.
   */
  source?: { id: string; label: LocalizedText }
}

/** Discovery-time verdict derived from a package's public manifest. */
export interface HostCompatibility {
  status: 'compatible' | 'incompatible' | 'unknown'
  basis: 'manifest' | 'undeclared' | 'unavailable'
  requirement: string | null
  declarations: Array<{ kind: 'engine' | 'peer' | 'dependency'; package?: string; range: string }>
  retryAfterMs?: number
  catalogChanged?: true
}

/** npm package name or GitHub catalog URL -> discovery-time host verdict. */
export type HostCompatibilityMap = Record<string, HostCompatibility>

/** Recency windows for the "published within" filter. */
export type TimeRange = 'all' | 'day' | 'week' | 'month' | 'quarter' | 'year'

/** Filters and sort order driving the discover list. */
export interface ListQuery {
  /** Active category id, or 'all'. */
  category: string
  /** Raw search input (trimmed and lowercased internally). */
  query: string
  /** UI language for description matching ('zh' / 'en'). */
  lang: string
  /** Category labels indexed by id; omitted by callers that do not need label search. */
  categories?: Record<string, LocalizedText>
  /** 'stars-desc' | 'stars-asc' | 'added-desc' | 'added-asc'; anything else keeps registry order. */
  sort: string
  /** Keep only plugins published within the last N days; undefined = any time. */
  sinceDays?: number
  /** Optional discovery metadata, keyed by the entry's npm package name. */
  hostCompatibility?: HostCompatibilityMap
  /** Hide only entries that are known to be incompatible; unknown stays visible. */
  compatibleWithHost?: boolean
  /** Keep only this catalog's entries; 'all' or absent keeps everything. 'public' is the public catalog. */
  source?: string
}

/** Days per TimeRange (`all` has no cutoff and is handled by the caller). */
export const TIME_RANGE_DAYS: Record<Exclude<TimeRange, 'all'>, number> = {
  day: 1,
  week: 7,
  month: 30,
  quarter: 90,
  year: 365,
}

const WEIGHT_NAME = 700

const WEIGHT_OWNER = 400

const WEIGHT_PREFERRED_DESCRIPTION = 280

const WEIGHT_OTHER_DESCRIPTION = 240

const WEIGHT_CATEGORY = 180

/**
 * A single pass that inserts a separator after the character on the left of
 * every Han ↔ Latin/number boundary. Punctuation is normalized separately
 * below. Keeping this generic lets `MCP管理`, `管理MCP`, and `OAuth2授权`
 * behave like their space-separated forms without product-specific aliases.
 */
const searchScriptBoundary = /(?:\p{Script=Han}(?=[\p{Script=Latin}\p{N}])|[\p{Script=Latin}\p{N}](?=\p{Script=Han}))/gu

/**
 * Normalized catalog fields are immutable for the lifetime of one registry
 * entry. Keep them with that entry so typing does not repeat unicode
 * normalization across the whole catalog, while replaced catalogs remain
 * collectible. The raw query is intentionally not cached: it is normalized
 * once per call and would otherwise grow the cache on every keystroke.
 */
const pluginSearchTextCache = new WeakMap<RegistryPlugin, Map<string, string>>()

/**
 * Synonym lookup built from the curated table in search-synonyms.ts: a
 * normalized term -> the other words that mean the same thing. Built on first
 * use so it can reuse `searchText` above.
 */
let synonymIndex: Map<string, string[]> | null = null

const hanScript = /\p{Script=Han}/u

/** Category ids for one entry, de-duplicated in declaration order. */
export function pluginCategories(plugin: Pick<RegistryPlugin, 'category'>): string[] {
  const values: unknown[] = Array.isArray(plugin.category) ? plugin.category : [plugin.category]
  const categories: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (typeof value !== 'string' || value === '' || seen.has(value)) continue
    seen.add(value)
    categories.push(value)
  }
  return categories
}

/** Keep GitHub packages in one repository distinct, independently of their display names. */
export function hostCompatibilityKey(plugin: Pick<RegistryPlugin, 'npm' | 'url'>): string | null {
  if (typeof plugin.npm === 'string' && plugin.npm !== '') return NPM_NAME_RE.test(plugin.npm) ? plugin.npm : null
  return parseSourceUrl(plugin.url) === null ? null : plugin.url
}

/**
 * Whether a catalog entry IS the market itself. The catalog still carries
 * it — nothing about the data changes, and the Installed tab still shows it
 * — this is purely "a store has no reason to sell itself to someone already
 * standing in it."
 */
export function isMarketItself(plugin: Pick<RegistryPlugin, 'name' | 'npm'>): boolean {
  return plugin.name === 'dsh-market' || plugin.npm === 'dshmarket'
}

/** Normalize package names, human text, and adjacent mixed-script terms alike. */
function searchText(value: string): string {
  return value.normalize('NFKC').toLowerCase()
    .replace(searchScriptBoundary, '$& ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

function cachedPluginSearchText(plugin: RegistryPlugin, value: string): string {
  let fields = pluginSearchTextCache.get(plugin)
  if (fields === undefined) {
    fields = new Map()
    pluginSearchTextCache.set(plugin, fields)
  }
  const hit = fields.get(value)
  if (hit !== undefined) return hit
  const normalized = searchText(value)
  fields.set(value, normalized)
  return normalized
}

function synonymsOf(term: string): string[] {
  if (synonymIndex === null) {
    const index = new Map<string, Set<string>>()
    for (const group of SEARCH_SYNONYM_GROUPS) {
      const terms = [...new Set(group.terms.map(searchText))].filter(Boolean)
      const broad = (group.broad ?? []).map(searchText).filter(Boolean)
      for (const term of terms) {
        // One-character words would match half the catalog; never expand them.
        if ([...term].length < 2) continue
        const alts = index.get(term) ?? new Set<string>()
        for (const other of [...terms, ...broad]) if (other !== term) alts.add(other)
        index.set(term, alts)
      }
    }
    synonymIndex = new Map([...index].map(([term, alts]) => [term, [...alts]]))
  }
  return synonymIndex.get(term) ?? []
}

/** One thing the user typed (a word, or a whole known phrase) and what else means it. */
interface QueryUnit {
  words: string[]
  alts: Array<(text: string) => boolean>
}

/**
 * Latin synonyms match whole words only (plus a plural "s"), so `git` never
 * matches "digital" and `qq` never matches inside a longer token. Han words
 * have no word boundaries and match as substrings.
 */
function synonymMatcher(alt: string): (text: string) => boolean {
  if (hanScript.test(alt)) return text => text.includes(alt)
  const exact = ` ${alt} `
  const plural = ` ${alt}s `
  return text => {
    const padded = ` ${text} `
    return padded.includes(exact) || padded.includes(plural)
  }
}

function queryUnits(query: string, tokens: string[]): QueryUnit[] {
  const whole = query === '' ? [] : synonymsOf(query)
  if (whole.length > 0) return [{ words: tokens, alts: whole.map(synonymMatcher) }]
  return tokens.map(token => ({ words: [token], alts: synonymsOf(token).map(synonymMatcher) }))
}

/**
 * Relevance within one field. Exact matches beat phrase matches, which beat
 * words scattered through the field; for a multi-word query every word must
 * occur in the same field. A prefix match is NOT ranked above a phrase match
 * anywhere else in the field: most catalog names start with `dsh-`, so that
 * distinction mostly punished the naming convention and overrode the sort
 * the user picked (#815: `computer-use-vision` with 355 downloads above
 * `dsh-computer-use` with 3.6k, under "downloads").
 *
 * Within a tier, one small tie-breaker (16, so it never lifts a hit into the
 * next tier): the query as a whole word beats the query buried in a longer
 * word ("git" in "digital"). Counting repeated mentions was tried and
 * dropped: it rewards keyword stuffing over popularity.
 */
function fieldRelevance(
  plugin: RegistryPlugin,
  value: string | undefined,
  query: string,
  tokens: string[],
  weight: number,
): number {
  if (!value) return 0
  const text = cachedPluginSearchText(plugin, value)
  if (text === '' || !tokens.every(token => text.includes(token))) return 0
  if (text === query) return weight + 300
  const padded = ` ${text} `
  const wholeWord = tokens.every(token => !hanScript.test(token) && padded.includes(` ${token} `))
  return weight + (text.includes(query) ? 200 : 150) + (wholeWord ? 16 : 0)
}

/**
 * Score for a field that only matches through synonyms: every typed unit is
 * present either literally or as a synonym. Always below the lowest literal
 * score (180 + 150), so a literal hit anywhere outranks it.
 */
function synonymFieldRelevance(
  plugin: RegistryPlugin,
  value: string | undefined,
  units: QueryUnit[],
  weight: number,
): number {
  if (!value) return 0
  const text = cachedPluginSearchText(plugin, value)
  if (text === '') return 0
  const ok = units.every(unit => unit.words.every(word => text.includes(word)) || unit.alts.some(match => match(text)))
  return ok ? Math.floor(weight / 10) : 0
}

/**
 * Search ranking is field-aware rather than a popularity-only filter:
 * package identities outrank owners, descriptions, and categories. Words found only through the synonym
 * table (通知 -> 推送) rank below every literal hit. The selected
 * popularity/date sort remains the tie-breaker between equally relevant
 * entries.
 */
function pluginRelevance(
  plugin: RegistryPlugin,
  query: string,
  tokens: string[],
  units: QueryUnit[],
  lang: string,
  categories: Record<string, LocalizedText> | undefined,
): number {
  const descriptions = plugin.description ?? {}
  const preferredLocale = descriptions[lang] ? lang : descriptions.en ? 'en' : null
  const preferredDescription = descriptions[lang] || descriptions.en
  const otherDescriptions = Object.entries(descriptions)
    .filter(([locale, value]) => locale !== preferredLocale && typeof value === 'string')
    .map(([, value]) => value)
  const categoryIds = pluginCategories(plugin)
  const categoryLabels = categoryIds.flatMap(category => Object.values(categories?.[category] ?? {}))

  const best = (scores: number[]) => Math.max(0, ...scores)
  const kinds = [
    best([
      fieldRelevance(plugin, plugin.name, query, tokens, WEIGHT_NAME),
      fieldRelevance(plugin, plugin.npm ?? undefined, query, tokens, WEIGHT_NAME),
    ]),
    fieldRelevance(plugin, plugin.owner, query, tokens, WEIGHT_OWNER),
    best([
      fieldRelevance(plugin, preferredDescription, query, tokens, WEIGHT_PREFERRED_DESCRIPTION),
      ...otherDescriptions.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_OTHER_DESCRIPTION)),
    ]),
    best([
      ...categoryIds.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_CATEGORY)),
      ...categoryLabels.map(value => fieldRelevance(plugin, value, query, tokens, WEIGHT_CATEGORY)),
    ]),
  ]
  const literal = Math.max(...kinds)
  if (literal > 0) {
    return literal
  }

  if (!units.some(unit => unit.alts.length > 0)) return 0
  return best([
    synonymFieldRelevance(plugin, plugin.name, units, WEIGHT_NAME),
    synonymFieldRelevance(plugin, plugin.npm ?? undefined, units, WEIGHT_NAME),
    synonymFieldRelevance(plugin, plugin.owner, units, WEIGHT_OWNER),
    synonymFieldRelevance(plugin, preferredDescription, units, WEIGHT_PREFERRED_DESCRIPTION),
    ...otherDescriptions.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_OTHER_DESCRIPTION)),
    ...categoryIds.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_CATEGORY)),
    ...categoryLabels.map(value => synonymFieldRelevance(plugin, value, units, WEIGHT_CATEGORY)),
  ])
}

/** Compare two already-filtered entries using the user's selected sort. */
function comparePlugins(a: RegistryPlugin, b: RegistryPlugin, sort: string): number {
  // A github:-only entry has no npm package and therefore no download count
  // at all — that is a coverage gap, not a "0 downloads" verdict, and must
  // not be read as less popular than a package that genuinely has zero.
  // Such entries always sort after every entry WITH a real count, in either
  // direction, and are ordered against each other by star count — the only
  // signal available for them — rather than left in an arbitrary tie.
  const hasDownloads = (p: RegistryPlugin): p is RegistryPlugin & { downloads: number } => typeof p.downloads === 'number'
  if (sort === 'downloads-desc') {
    if (hasDownloads(a) && hasDownloads(b)) return b.downloads - a.downloads
    if (hasDownloads(a)) return -1
    if (hasDownloads(b)) return 1
    return (b.stars ?? -1) - (a.stars ?? -1)
  }
  if (sort === 'downloads-asc') {
    if (hasDownloads(a) && hasDownloads(b)) return a.downloads - b.downloads
    if (hasDownloads(a)) return -1
    if (hasDownloads(b)) return 1
    return (a.stars ?? -1) - (b.stars ?? -1)
  }
  if (sort === 'stars-desc') return (b.stars ?? -1) - (a.stars ?? -1)
  if (sort === 'stars-asc') return (a.stars ?? -1) - (b.stars ?? -1)
  if (sort === 'added-desc') return String(b.added).localeCompare(String(a.added))
  if (sort === 'added-asc') return String(a.added).localeCompare(String(b.added))
  return 0
}

/** True when `added` is a date within the last `days` days (inclusive). */
export function withinDays(added: string | undefined, days: number): boolean {
  if (added === undefined || added === '') return false
  const time = Date.parse(added)
  if (Number.isNaN(time)) return false
  const age = Date.now() - time
  return age >= 0 && age <= days * 86_400_000
}

/**
 * The discover list: category filter, then the published-within window, then
 * relevance-ranked search across package identity / owner / every localized
 * description / category ids and labels. With no search, only the selected
 * sort applies, preserving the existing discover-list behaviour.
 * Pure — the section renders exactly this.
 */
export function visiblePlugins(plugins: RegistryPlugin[], options: ListQuery): RegistryPlugin[] {
  const query = searchText(options.query)
  const tokens = query.split(' ').filter(Boolean)
  const units = queryUnits(query, tokens)
  const scored = plugins.flatMap((plugin, index) => {
    if (isMarketItself(plugin)) return []
    const categories = pluginCategories(plugin)
    if (options.category !== 'all' && !categories.includes(options.category)) return []
    if (options.source !== undefined && options.source !== 'all' && (plugin.source?.id ?? 'public') !== options.source) return []
    if (options.sinceDays !== undefined && !withinDays(plugin.added, options.sinceDays)) return []
    const compatibilityKey = options.compatibleWithHost === true ? hostCompatibilityKey(plugin) : null
    if (compatibilityKey !== null && options.hostCompatibility?.[compatibilityKey]?.status === 'incompatible') return []
    const relevance = query === '' ? 0 : pluginRelevance(plugin, query, tokens, units, options.lang, options.categories)
    return relevance === 0 && query !== '' ? [] : [{ plugin, relevance, index }]
  })

  return scored.sort((a, b) =>
    b.relevance - a.relevance
    || comparePlugins(a.plugin, b.plugin, options.sort)
    || a.index - b.index,
  ).map(row => row.plugin)
}
