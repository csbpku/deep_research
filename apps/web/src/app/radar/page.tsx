import RadarScreen from '@/components/radar/RadarScreen';
import { loadRadarInitialData } from './radar-initial-data';

export const dynamic = 'force-dynamic';

export default async function RadarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  // A failed first-page prefetch must degrade to the existing client fetch.
  // Older/migrating databases and transient pool errors should not replace an
  // otherwise available radar shell with a page-level 500.
  const initialData = params.view === 'source'
    ? undefined
    : await loadRadarInitialData(params).catch(() => undefined);
  return <RadarScreen initialData={initialData} />;
}
