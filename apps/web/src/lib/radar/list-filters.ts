import { HIGHLIGHT_POOL_SIZE } from './highlights';

export const PAGE_SIZE_OPTIONS = [20, 50, 100] as const;
export const DATE_OPTIONS = [
  { value: 'all', label: '全部时间' },
  { value: 'today', label: '今天' },
  { value: '7d', label: '近 7 天' },
  { value: '30d', label: '近 30 天' },
] as const;

export type QualityValue = 'deep_read' | 'skim';
export type PageSize = (typeof PAGE_SIZE_OPTIONS)[number];
export type DateRange = (typeof DATE_OPTIONS)[number]['value'];
export const DEFAULT_QUALITY: QualityValue[] = ['deep_read', 'skim'];

export interface RadarFilters {
  q: string;
  sourceTypes: string[];
  quality: QualityValue[];
  dateRange: DateRange;
  page: number;
  perPage: PageSize;
  view: 'source' | 'ranked' | 'highlights';
  judged: boolean;
}

/** Only reader controls are forwarded. Never pass through admin-only URL parameters. */
export function readRadarFilters(params: Pick<URLSearchParams, 'get'>): RadarFilters {
  const view = params.get('view');
  const page = Number(params.get('page'));
  const perPage = params.get('per_page');
  const quality = (params.get('quality') ?? '').split(',')
    .map(value => value === 'collection' ? 'deep_read' : value)
    .filter((value): value is QualityValue => value === 'deep_read' || value === 'skim');
  return {
    q: params.get('q') ?? '',
    sourceTypes: (params.get('source') ?? '').split(',').filter(Boolean),
    quality: quality.length ? [...new Set(quality)] : DEFAULT_QUALITY,
    dateRange: DATE_OPTIONS.find(option => option.value === params.get('date'))?.value ?? 'all',
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    perPage: perPage === 'all' ? 100 : PAGE_SIZE_OPTIONS.find(size => size === Number(perPage)) ?? 20,
    view: view === 'source' || view === 'highlights' ? view : 'ranked',
    judged: params.get('judged') === '1',
  };
}

export function radarListParams(filters: RadarFilters, groupSource?: string) {
  const { q, sourceTypes, quality, dateRange, page, perPage, view, judged } = filters;
  const params = new URLSearchParams();
  if (q) params.set('q', q);
  for (const source of groupSource ? [groupSource] : sourceTypes) params.append('sourceType', source);
  for (const tier of quality) params.append('quality', tier);
  if (dateRange !== 'all') {
    // Relative dates are evaluated in the browser's time zone on each fetch.
    const date = new Date();
    if (dateRange === 'today') date.setHours(0, 0, 0, 0);
    else date.setDate(date.getDate() - Number.parseInt(dateRange, 10));
    params.set('dateFrom', date.toISOString());
  }
  params.set('page', groupSource || view === 'highlights' ? '1' : String(page));
  params.set('per_page', String(groupSource ? 5 : view === 'highlights' ? HIGHLIGHT_POOL_SIZE : perPage));
  if (judged) params.set('judged', '1');
  return params;
}

/** Only a matching request from the same viewer can populate the query cache. */
export function canUseRadarPrefetch(
  filters: RadarFilters,
  viewerId: string | null,
  initial: { request: string; viewerId: string | null },
) {
  return initial.viewerId === viewerId && filters.view !== 'source' && filters.dateRange === 'all'
    && initial.request === radarListParams(filters).toString();
}
