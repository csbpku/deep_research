import { getCurrentUser } from '@/lib/auth/session';
import { loadRadarList, parseRadarListQuery } from '@/lib/radar/list';
import { radarListParams, readRadarFilters } from '@/lib/radar/list-filters';

export async function loadRadarInitialData(params: Record<string, string | string[] | undefined>) {
  const filters = readRadarFilters({
    get(name) {
      const value = params[name];
      return (Array.isArray(value) ? value[0] : value) ?? null;
    },
  });
  // Groups use separate requests. Relative days depend on the browser's local clock.
  if (filters.view === 'source' || filters.dateRange !== 'all') return undefined;

  const request = radarListParams(filters);
  const parsed = parseRadarListQuery(request);
  if (!parsed.success) return undefined;

  const user = await getCurrentUser();
  return {
    request: request.toString(),
    viewerId: user?.id ?? null,
    data: await loadRadarList(parsed.data, user),
  };
}
