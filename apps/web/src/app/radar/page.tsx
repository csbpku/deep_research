import RadarScreen from '@/components/radar/RadarScreen';
import { loadRadarInitialData } from './radar-initial-data';

export const dynamic = 'force-dynamic';

export default async function RadarPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const initialData = params.view === 'source' ? undefined : await loadRadarInitialData(params);
  return <RadarScreen initialData={initialData} />;
}
