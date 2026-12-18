import { readerStore } from '../lib/reader-store.js';
import type {
  ConnectorAccount,
  ConnectorCapabilities,
  KnowledgeRecord,
  PageBrief,
  ProductFlavor,
  ReaderBackend,
  ReaderStoreLike,
  ReadingTurn,
  SaveKnowledgeInput,
  SessionSummary,
} from './types.ts';
import { resolveRuntimeFlavor } from './types.ts';

export interface LocalBackendOptions {
  flavor?: ProductFlavor;
  store?: ReaderStoreLike;
}

function normalizeScope(value: unknown): SessionSummary['discussionScope'] {
  if (value === 'page' || value === 'selection' || value === 'image') return value;
  return 'selection';
}

export function mapRawTurns(rawDiscussion: unknown, sessionId: string, fallbackAnswer?: unknown, fallbackStructured?: unknown): ReadingTurn[] {
  if (Array.isArray(rawDiscussion) && rawDiscussion.length > 0) {
    return rawDiscussion.map((item: any, index: number): ReadingTurn => ({
      id: typeof item?.id === 'string' && item.id ? item.id : `${sessionId}:turn:${index}`,
      role: item?.role === 'assistant' ? 'assistant' : 'user',
      content: String(item?.content || ''),
      ...(typeof item?.scopeLabel === 'string' && item.scopeLabel ? { scopeLabel: item.scopeLabel } : {}),
      ...(item?.structured !== undefined ? { structured: item.structured } : {}),
      ...(Array.isArray(item?.webSources) ? { webSources: item.webSources } : {}),
      ...(item?.searchStatus ? { searchStatus: item.searchStatus } : {}),
      ...(item?.savedInsightId !== undefined ? { savedInsightId: item.savedInsightId } : {}),
    }));
  }
  if (typeof fallbackAnswer === 'string' && fallbackAnswer.trim()) {
    return [
      {
        id: `${sessionId}:legacy-answer`,
        role: 'assistant',
        content: fallbackAnswer,
        ...(fallbackStructured ? { structured: fallbackStructured as ReadingTurn['structured'] } : {}),
      },
    ];
  }
  return [];
}

export function mapStoredSessionToSummary(session: any, store: ReaderStoreLike): SessionSummary {
  const url = String(session?.url || session?.document?.url || '');
  const version = typeof session?.version === 'string'
    ? session.version
    : typeof session?.document?.version === 'string'
      ? session.document.version
      : null;
  const id = String(session?.id || `${store.pageKey(url)}::${version || 'latest'}`);
  return {
    id,
    ...(typeof session?.clientId === 'string' ? { clientId: session.clientId } : {}),
    ...(typeof session?.deviceLabel === 'string' ? { deviceLabel: session.deviceLabel } : {}),
    url,
    title: String(session?.title || session?.document?.title || url),
    version,
    stale: Boolean(session?.stale),
    turns: mapRawTurns(session?.discussion, id, session?.answer, session?.answerStructured),
    discussionScope: normalizeScope(session?.discussionScope),
    selection: session?.selection ?? null,
    radarSummaryId: typeof session?.radarSummaryId === 'string' ? session.radarSummaryId : null,
    ...(Number.isFinite(session?.scrollY) ? { scrollY: Number(session.scrollY) } : {}),
    ...(Number.isFinite(session?.scrollHeight) ? { scrollHeight: Number(session.scrollHeight) } : {}),
    updatedAt: String(session?.updatedAt || new Date().toISOString()),
  };
}

function mapInsightToKnowledge(item: any): KnowledgeRecord {
  const createdAt = String(item?.createdAt || item?.updatedAt || new Date().toISOString());
  const updatedAt = String(item?.updatedAt || createdAt);
  return {
    id: String(item.id),
    source: 'local',
    title: String(item?.title || item?.document?.title || item?.url || ''),
    url: String(item?.url || item?.document?.url || ''),
    quote: String(item?.quote || item?.anchor?.quote || ''),
    note: String(item?.note || ''),
    ...(typeof item?.aiAnswer === 'string' && item.aiAnswer ? { aiAnswer: item.aiAnswer } : {}),
    tags: Array.isArray(item?.tags) ? item.tags.filter((t: unknown): t is string => typeof t === 'string') : [],
    ...(item?.anchor ? { anchor: item.anchor } : {}),
    documentVersion: item?.document?.version ?? item?.documentVersion ?? null,
    ...(typeof item?.highlight === 'boolean' ? { highlight: item.highlight } : {}),
    ...(item?.platformResearchId ? { platformResearchId: String(item.platformResearchId) } : {}),
    ...(item?.platformOrigin ? { platformOrigin: String(item.platformOrigin) } : {}),
    status: item?.status === 'published' ? 'published' : 'draft',
    createdAt,
    updatedAt,
  };
}

function mapAnnotationToKnowledge(item: any): KnowledgeRecord {
  const createdAt = String(item?.createdAt || item?.updatedAt || new Date().toISOString());
  const updatedAt = String(item?.updatedAt || createdAt);
  return {
    id: String(item.id),
    source: 'local',
    title: String(item?.document?.title || item?.document?.url || ''),
    url: String(item?.document?.url || ''),
    quote: String(item?.anchor?.quote || ''),
    note: String(item?.note || ''),
    tags: [],
    ...(item?.anchor ? { anchor: item.anchor } : {}),
    documentVersion: item?.document?.version ?? null,
    highlight: Boolean(item?.anchor?.quote),
    status: 'draft',
    createdAt,
    updatedAt,
  };
}

export function filterKnowledgeRecords(records: KnowledgeRecord[], query?: { q?: string; tag?: string }): KnowledgeRecord[] {
  const q = query?.q?.trim().toLowerCase() || '';
  const tag = query?.tag?.trim() || '';
  return records
    .filter((item) => {
      if (tag && !item.tags.includes(tag)) return false;
      if (!q) return true;
      const haystack = [item.title, item.quote, item.note, item.aiAnswer || '', item.url, item.tags.join(' ')]
        .join('\n')
        .toLowerCase();
      return haystack.includes(q);
    })
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

/**
 * Pure local reading backend backed strictly by `readerStore` (IndexedDB/localStorage).
 * Never performs any network requests.
 */
export function createLocalBackend(options: LocalBackendOptions = {}): ReaderBackend {
  const flavor: ProductFlavor = options.flavor ?? resolveRuntimeFlavor();
  const store: ReaderStoreLike = options.store ?? (readerStore as unknown as ReaderStoreLike);

  return {
    flavor,

    getCapabilities(): ConnectorCapabilities {
      return {
        canConnectPlatform: flavor === 'full',
        radarBrief: false,
        crossDeviceSession: false,
        remoteKnowledgeSync: false,
        knowledgeAugmentedAsk: false,
        submitRadar: false,
        launchDeepResearch: false,
      };
    },

    async getAccount(): Promise<ConnectorAccount> {
      return { connected: false, origin: '' };
    },

    async getPageBrief(url: string): Promise<PageBrief | null> {
      const localItems = await store.listPageKnowledge(url, { limit: 3 });
      const relatedNotes: PageBrief['relatedNotes'] = (Array.isArray(localItems) ? localItems : []).map((item: any) => ({
        id: String(item.id),
        title: String(item.title || item.document?.title || url),
        conclusion: String(item.note || item.aiAnswer || item.quote || item.anchor?.quote || ''),
        status: 'draft',
        matchReason: '同一来源',
        updatedAt: String(item.updatedAt || item.createdAt || new Date().toISOString()),
        url: String(item.url || item.document?.url || url),
      }));
      return {
        url,
        radar: null,
        relatedNotes,
        latestRemoteSession: null,
      };
    },

    async saveKnowledge(input: SaveKnowledgeInput): Promise<KnowledgeRecord> {
      const version = input.documentVersion ?? input.anchor?.contentHash ?? null;
      let existing: any = null;
      if (input.id) {
        existing = store.getInsight
          ? await store.getInsight(input.id)
          : (await store.listInsights()).find((item: any) => String(item?.id) === input.id) ?? null;
      }
      const radarSummaryId = input.radarSummaryId !== undefined
        ? input.radarSummaryId || undefined
        : existing?.radarSummaryId || undefined;
      const saved = await store.saveInsight(
        {
          ...(input.id ? { id: input.id } : {}),
          url: input.url,
          title: input.title,
          quote: input.quote,
          note: input.note ?? '',
          ...(input.aiAnswer ? { aiAnswer: input.aiAnswer } : {}),
          tags: Array.isArray(input.tags) ? input.tags : [],
          ...(input.anchor ? { anchor: input.anchor } : {}),
          document: {
            url: input.url,
            title: input.title,
            version,
          },
          highlight:
            input.highlight ??
            (typeof existing?.highlight === 'boolean'
              ? existing.highlight
              : Boolean(input.anchor && version)),
          ...(radarSummaryId ? { radarSummaryId } : {}),
          ...(existing?.createdAt ? { createdAt: existing.createdAt } : {}),
          ...(existing?.platformResearchId ? { platformResearchId: existing.platformResearchId } : {}),
          ...(existing?.platformOrigin ? { platformOrigin: existing.platformOrigin } : {}),
          ...(existing?.status ? { status: existing.status } : {}),
        },
        input.legacyAnnotationId ? { legacyAnnotationId: input.legacyAnnotationId } : undefined,
      );
      return mapInsightToKnowledge(saved);
    },

    async listKnowledge(query?: { q?: string; tag?: string }): Promise<KnowledgeRecord[]> {
      const [insights, annotations] = await Promise.all([
        store.listInsights(),
        store.listAnnotations(),
      ]);
      const insightIds = new Set(insights.map((item: any) => String(item.id)));
      const combined: KnowledgeRecord[] = [
        ...insights.map(mapInsightToKnowledge),
        ...annotations
          .filter((item: any) => !item?.insightId && !insightIds.has(String(item.id)))
          .map(mapAnnotationToKnowledge),
      ];
      return filterKnowledgeRecords(combined, query);
    },

    async syncSession(session: SessionSummary): Promise<void> {
      const lastAssistant = [...session.turns].reverse().find((turn) => turn.role === 'assistant');
      await store.saveSession({
        id: session.id,
        ...(session.clientId ? { clientId: session.clientId } : {}),
        ...(session.deviceLabel ? { deviceLabel: session.deviceLabel } : {}),
        url: session.url,
        title: session.title,
        version: session.version,
        stale: session.stale,
        answer: lastAssistant?.content ?? '',
        answerStructured: lastAssistant?.structured ?? null,
        discussion: session.turns.map((turn) => ({
          id: turn.id,
          role: turn.role,
          content: turn.content,
          ...(turn.scopeLabel ? { scopeLabel: turn.scopeLabel } : {}),
          ...(turn.structured !== undefined ? { structured: turn.structured } : {}),
          ...(turn.webSources ? { webSources: turn.webSources } : {}),
          ...(turn.searchStatus ? { searchStatus: turn.searchStatus } : {}),
          ...(turn.savedInsightId !== undefined ? { savedInsightId: turn.savedInsightId } : {}),
        })),
        discussionScope: session.discussionScope,
        selection: session.selection ?? null,
        radarSummaryId: session.radarSummaryId ?? null,
        scrollY: session.scrollY ?? 0,
        scrollHeight: session.scrollHeight ?? 0,
        updatedAt: session.updatedAt,
      });
    },

    async listSessions(query?: { url?: string }): Promise<SessionSummary[]> {
      const all = await store.listSessions();
      const targetKey = query?.url ? store.pageKey(query.url) : '';
      return all
        .filter((item: any) => !targetKey || store.pageKey(String(item?.url || '')) === targetKey)
        .map((item: any) => mapStoredSessionToSummary(item, store))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
  };
}
