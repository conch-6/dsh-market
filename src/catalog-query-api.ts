/**
 * Server-side catalog query: the browser asks the host for one filtered,
 * sorted, paginated slice of the catalog instead of downloading all of it.
 *
 * The filter/sort semantics are the SAME `visiblePlugins` the Market UI uses
 * (shared module `catalog-query.ts`), so moving the work to the host changes
 * only WHERE it runs, not WHAT the user sees.
 *
 * Deliberately free of browser APIs and of any registry-loading side effects:
 * the caller passes the already-loaded catalog, this module only queries it.
 */

import { TIME_RANGE_DAYS, visiblePlugins } from './catalog-query.ts'
import type { LocalizedText, RegistryPlugin, TimeRange } from './catalog-query.ts'

export interface CatalogForQuery {
  updated: string
  count: number
  categories: Record<string, LocalizedText>
  plugins: RegistryPlugin[]
}

export interface CatalogQueryParams {
  /** discover | theme | recent | favorites | blocked — controls the base subset. */
  view: string
  category: string
  query: string
  lang: string
  /** e.g. downloads-desc, stars-asc, added-desc. */
  sort: string
  /** 'all' or a TimeRange key. */
  since: string
  source: string
  /** 0-based page index. */
  page: number
  /** Number of entries per page (bounded by the caller). */
  pageSize: number
  /** favorites: only these catalog urls. `null` = no url filter. */
  urls: string[] | null
}

export interface CatalogQueryResult {
  plugins: RegistryPlugin[]
  total: number
  categories: Record<string, LocalizedText>
  count: number
  updated: string
}

const VALID_SINCE = new Set<string>(['all', 'day', 'week', 'month', 'quarter', 'year'])

/**
 * Run one catalog query against a loaded catalog. Pure: same inputs give the
 * same slice. `recent` pins the seven-day window; `theme` pins the category;
 * `favorites` narrows to the given urls; `blocked` is a plain full scan (the
 * caller decides which names are blocked) and is intentionally NOT paginated
 * by this helper — it returns the whole filtered set for the caller to diff.
 */
export function queryCatalog(catalog: CatalogForQuery, params: CatalogQueryParams): CatalogQueryResult {
  const sinceDays = params.since !== 'all' && VALID_SINCE.has(params.since)
    ? TIME_RANGE_DAYS[params.since as Exclude<TimeRange, 'all'>]
    : undefined

  let base = catalog.plugins
  if (params.view === 'favorites' && params.urls !== null) {
    const wanted = new Set(params.urls)
    base = base.filter(plugin => wanted.has(plugin.url))
  }

  const list = visiblePlugins(base, {
    category: params.view === 'theme' ? 'theme' : params.category,
    query: params.query,
    lang: params.lang,
    sort: params.sort,
    categories: catalog.categories,
    sinceDays: params.view === 'recent' ? 7 : sinceDays,
    source: params.source,
  })

  const total = list.length
  const start = params.page * params.pageSize
  return {
    plugins: params.view === 'recent' ? list : list.slice(start, start + params.pageSize),
    total,
    categories: catalog.categories,
    count: catalog.count,
    updated: catalog.updated,
  }
}

/** Parse the query string of a /dsh-market/catalog-query request. */
export function parseCatalogQuery(search: URLSearchParams): CatalogQueryParams {
  const int = (value: string | null, fallback: number): number => {
    if (value === null || value === '') return fallback
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : fallback
  }
  const urlsRaw = search.get('urls')
  return {
    view: search.get('view') ?? 'discover',
    category: search.get('category') ?? 'all',
    query: search.get('q') ?? '',
    lang: search.get('lang') ?? 'zh',
    sort: search.get('sort') ?? 'downloads-desc',
    since: search.get('since') ?? 'all',
    source: search.get('source') ?? 'all',
    page: Math.max(0, Math.floor(int(search.get('page'), 0))),
    pageSize: Math.min(96, Math.max(1, Math.floor(int(search.get('pageSize'), 24)))),
    urls: urlsRaw === null || urlsRaw === '' ? null : urlsRaw.split('\u0000').filter(Boolean),
  }
}
