import ResearchesPageClient from './ResearchesPageClient';
import { loadResearchListInitialData, researchInitialQueryKey } from './initial-data';
import {
  parseResearchTab,
  researchTypeForTab,
  researchViewForTab,
} from '@/lib/research-tabs';

export const dynamic = 'force-dynamic';

export default async function ResearchesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const rawTab = typeof params.tab === 'string' ? params.tab : undefined;
  const tab = parseResearchTab(rawTab);
  const scope = tab === 'draft' ? 'draft' : tab === 'mine' ? 'mine' : 'published';
  const initialType = rawTab === 'research' || rawTab === 'knowledge'
    ? researchTypeForTab(tab)
    : undefined;
  const page = Math.max(1, Number(params.page) || 1);
  const sort = params.sort === 'updated' || params.sort === 'title' ? params.sort : 'newest';
  const q = typeof params.q === 'string' ? params.q : '';
  const needsReview = params.needsReview === 'true';
  const judgementDue = params.judgementDue === 'true';
  const initialData = await loadResearchListInitialData({
    scope, type: initialType === 'all' ? undefined : initialType,
    page, limit: 20, sort, q, needsReview, judgementDue,
  }).catch(() => null);
  const initialKey = researchInitialQueryKey(
    researchViewForTab(tab), initialType ?? 'all', sort, page, q, needsReview, judgementDue,
  );
  return <ResearchesPageClient initialData={initialData} initialKey={initialKey} />;
}
