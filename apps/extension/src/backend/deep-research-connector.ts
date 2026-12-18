import { DEFAULT_WEB_APP_URL, normalizePlatformOrigin, tokenBoundToOrigin } from '../lib/platform-config.js';
import { readerStore } from '../lib/reader-store.js';
import {
  createLocalBackend,
  filterKnowledgeRecords,
  mapRawTurns,
} from './local-backend.ts';
import type {
  ConnectorAccount,
  ConnectorCapabilities,
  KnowledgeRecord,
  PageBrief,
  ReaderBackend,
  ReaderStoreLike,
  SaveKnowledgeInput,
  SessionSummary,
} from './types.ts';

export interface TokenCredentials {
  token: string;
  tokenOrigin?: string;
}

export interface DeepResearchConnectorOptions {
  origin?: string;
  token?: string;
  tokenOrigin?: string;
  getToken?: () => Promise<string | TokenCredentials | null> | string | TokenCredentials | null;
  localBackend?: ReaderBackend;
  store?: ReaderStoreLike;
  fetchImpl?: typeof fetch;
  onAuthExpired?: () => void | Promise<void>;
  deviceLabel?: string;
}

function mapRemoteSessionPayload(remote: any, store: ReaderStoreLike): SessionSummary {
  const url = String(remote?.document?.url || remote?.url || '');
  const version = typeof remote?.document?.version === 'string' ? remote.document.version : null;
  const clientId = typeof remote?.clientId === 'string' ? remote.clientId : undefined;
  const id = `${store.pageKey(url)}::${version || 'latest'}::${clientId || 'remote'}`;
  const state = remote?.state && typeof remote.state === 'object' ? remote.state : {};
  const scope = state.discussionScope;
  return {
    id,
    ...(clientId ? { clientId } : {}),
    deviceLabel: typeof remote?.deviceLabel === 'string' && remote.deviceLabel
      ? remote.deviceLabel
      : typeof state.deviceLabel === 'string' && state.deviceLabel
        ? state.deviceLabel
        : '其他设备',
    url,
    title: String(remote?.document?.title || remote?.title || url),
    version,
    stale: false,
    turns: mapRawTurns(state.discussion, id, state.answer, state.answerStructured),
    discussionScope: scope === 'page' || scope === 'selection' || scope === 'image' ? scope : 'selection',
    selection: state.selection ?? null,
    radarSummaryId: typeof state.radarSummaryId === 'string' ? state.radarSummaryId : null,
    ...(Number.isFinite(state.scrollY) ? { scrollY: Number(state.scrollY) } : {}),
    ...(Number.isFinite(state.scrollHeight) ? { scrollHeight: Number(state.scrollHeight) } : {}),
    updatedAt: String(remote?.updatedAt || new Date().toISOString()),
  };
}

const VALID_SEARCH_STATUSES = new Set(['off', 'skipped', 'searched', 'unavailable']);

function normalizeUuid(value: unknown, store: ReaderStoreLike): string | null {
  if (typeof value !== 'string') return null;
  if (store.normalizeRadarSummaryId) {
    return store.normalizeRadarSummaryId(value) || null;
  }
  const trimmed = value.trim();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(trimmed)
    ? trimmed.toLowerCase()
    : null;
}

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > 2048) return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

function sanitizeSourceAnchor(raw: any) {
  if (!raw || typeof raw !== 'object' || typeof raw.quote !== 'string' || !raw.quote.trim()) {
    return undefined;
  }
  const anchor: Record<string, unknown> = {
    quote: raw.quote.slice(0, 12_000),
    prefix: typeof raw.prefix === 'string' ? raw.prefix.slice(0, 500) : '',
    suffix: typeof raw.suffix === 'string' ? raw.suffix.slice(0, 500) : '',
  };
  if (Number.isInteger(raw.startOffset) && raw.startOffset >= 0) {
    anchor.startOffset = raw.startOffset;
  }
  if (
    Number.isInteger(raw.endOffset)
    && raw.endOffset >= 0
    && (anchor.startOffset === undefined || raw.endOffset >= (anchor.startOffset as number))
  ) {
    anchor.endOffset = raw.endOffset;
  }
  if (typeof raw.contentHash === 'string' && /^[a-f0-9]{64}$/u.test(raw.contentHash)) {
    anchor.contentHash = raw.contentHash;
  }
  if (typeof raw.selectorPath === 'string' && raw.selectorPath.length <= 1_000) {
    anchor.selectorPath = raw.selectorPath;
  }
  return anchor;
}

function sanitizeWebSources(raw: unknown) {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item: any) => item && isHttpUrl(item.url))
    .slice(0, 4)
    .map((item: any) => ({
      title: String(item.title ?? '').slice(0, 180),
      url: item.url,
      snippet: typeof item.snippet === 'string' ? item.snippet.slice(0, 600) : '',
    }));
}

function sanitizeStringList(raw: unknown, maxItems: number, maxLen: number): string[] {
  if (!Array.isArray(raw)) return [];
  const items: unknown[] = raw;
  return items
    .filter((item): item is string => typeof item === 'string')
    .slice(0, maxItems)
    .map((item) => item.slice(0, maxLen));
}

function sanitizeTurnStructured(raw: any) {
  if (!raw || typeof raw !== 'object') return null;
  const webSources = sanitizeWebSources(raw.webSources);
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : [])
    .filter((item: any) => item && typeof item.quote === 'string' && item.quote.trim())
    .slice(0, 8)
    .map((item: any) => {
      const anchor = sanitizeSourceAnchor(item.anchor);
      return {
        quote: item.quote.slice(0, 12_000),
        claim: typeof item.claim === 'string' ? item.claim.slice(0, 4_000) : '',
        ...(anchor ? { anchor } : {}),
      };
    });
  const citations = (Array.isArray(raw.citations) ? raw.citations : [])
    .filter((item: any) => item && typeof item.quote === 'string' && item.quote.trim() && isHttpUrl(item.url))
    .slice(0, 24)
    .map((item: any) => ({
      quote: item.quote.slice(0, 12_000),
      url: item.url,
      anchor: item.anchor ? (sanitizeSourceAnchor(item.anchor) ?? null) : null,
    }));
  const limitations = sanitizeStringList(raw.limitations, 8, 2_000);
  const warnings = sanitizeStringList(raw.warnings, 20, 2_000);

  return {
    ...(webSources ? { webSources } : {}),
    ...(typeof raw.searchStatus === 'string' && VALID_SEARCH_STATUSES.has(raw.searchStatus)
      ? { searchStatus: raw.searchStatus }
      : {}),
    answer: String(raw.answer ?? '').slice(0, 20_000),
    background: typeof raw.background === 'string' ? raw.background.slice(0, 12_000) : '',
    inference: typeof raw.inference === 'string' ? raw.inference.slice(0, 12_000) : '',
    limitations,
    evidence,
    citations,
    warnings,
    structured: typeof raw.structured === 'boolean' ? raw.structured : true,
  };
}

function buildRemoteSyncState(session: SessionSummary, store: ReaderStoreLike, deviceLabel?: string) {
  const lastAssistant = [...session.turns].reverse().find((turn) => turn.role === 'assistant');
  const label = (session.deviceLabel || deviceLabel || '').trim().slice(0, 80);
  const sanitizedSelection = session.selection ? (sanitizeSourceAnchor(session.selection) ?? null) : null;
  return {
    ...(label ? { deviceLabel: label } : {}),
    radarSummaryId: normalizeUuid(session.radarSummaryId, store),
    selection: sanitizedSelection,
    answer: String(lastAssistant?.content ?? '').slice(0, 20_000),
    answerStructured: lastAssistant?.structured ? sanitizeTurnStructured(lastAssistant.structured) : null,
    discussion: session.turns.slice(-20).map((turn) => {
      const webSources = sanitizeWebSources(turn.webSources);
      return {
        ...(typeof turn.id === 'string' && turn.id ? { id: turn.id.slice(0, 160) } : {}),
        role: turn.role === 'assistant' ? 'assistant' : 'user',
        content: String(turn.content ?? '').slice(0, 8_000),
        ...(typeof turn.scopeLabel === 'string' && turn.scopeLabel ? { scopeLabel: turn.scopeLabel.slice(0, 120) } : {}),
        ...(turn.structured !== undefined
          ? { structured: turn.structured ? sanitizeTurnStructured(turn.structured) : null }
          : {}),
        ...(webSources ? { webSources } : {}),
        ...(typeof turn.searchStatus === 'string' && VALID_SEARCH_STATUSES.has(turn.searchStatus)
          ? { searchStatus: turn.searchStatus }
          : {}),
      };
    }),
    discussionScope: session.discussionScope,
    scrollY: Math.max(0, Number(session.scrollY) || 0),
    scrollHeight: Math.max(0, Number(session.scrollHeight) || 0),
  };
}

/**
 * Optional Deep Research platform connector that composes `LocalBackend` for
 * local-first persistence and graceful degradation on `401`/`403` or offline errors.
 */
export function createDeepResearchConnector(options: DeepResearchConnectorOptions = {}): ReaderBackend {
  const origin = normalizePlatformOrigin(options.origin) || DEFAULT_WEB_APP_URL;
  const store: ReaderStoreLike = options.store ?? (readerStore as unknown as ReaderStoreLike);
  const localBackend = options.localBackend ?? createLocalBackend({ flavor: 'full', store });
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  async function resolveValidToken(): Promise<string | null> {
    const raw = options.getToken
      ? await options.getToken()
      : options.token
        ? { token: options.token, tokenOrigin: options.tokenOrigin }
        : null;
    if (!raw) return null;
    const token = typeof raw === 'string' ? raw : raw.token;
    const tokenOrigin = typeof raw === 'string' ? options.tokenOrigin : raw.tokenOrigin;
    if (!token || !tokenBoundToOrigin(tokenOrigin || '', origin)) {
      return null;
    }
    return token;
  }

  async function requestJson(
    path: string,
    init: RequestInit = {},
  ): Promise<{ ok: boolean; status: number; authExpired: boolean; payload: any } | null> {
    const token = await resolveValidToken();
    if (!token || typeof fetchImpl !== 'function') return null;

    const headers = new Headers(init.headers);
    headers.set('authorization', `Bearer ${token}`);
    if (init.body && !headers.has('content-type')) {
      headers.set('content-type', 'application/json');
    }

    try {
      const response = await fetchImpl(`${origin}${path}`, { ...init, headers });
      const payload = await response.json().catch(() => ({}));
      if (response.status === 401 || response.status === 403) {
        await options.onAuthExpired?.();
        return { ok: false, status: response.status, authExpired: true, payload };
      }
      return { ok: response.ok, status: response.status, authExpired: false, payload };
    } catch {
      return null;
    }
  }

  return {
    flavor: 'full',
    localBackend,

    getCapabilities(): ConnectorCapabilities {
      return {
        canConnectPlatform: true,
        radarBrief: true,
        crossDeviceSession: true,
        remoteKnowledgeSync: true,
        // Personal KB retrieval is not yet implemented on /api/reading/answer{/stream}.
        knowledgeAugmentedAsk: false,
        submitRadar: true,
        launchDeepResearch: true,
      };
    },

    async getAccount(): Promise<ConnectorAccount> {
      const res = await requestJson('/api/reading/me');
      if (!res || !res.ok || !res.payload?.user) {
        return { connected: false, origin };
      }
      return {
        connected: true,
        origin,
        user: res.payload.user,
      };
    },

    async getPageBrief(url: string, radarSummaryId?: string | null): Promise<PageBrief | null> {
      const params = new URLSearchParams({ url });
      if (radarSummaryId) params.set('radarSummaryId', radarSummaryId);
      const res = await requestJson(`/api/reading/page-brief?${params.toString()}`);
      if (!res || !res.ok) {
        return localBackend.getPageBrief(url, radarSummaryId);
      }

      const canonicalUrl = String(res.payload.canonicalUrl || res.payload.url || url);
      const canonicalKey = store.knowledgePageKey(canonicalUrl);
      const rawRelated = Array.isArray(res.payload.relatedNotes) ? res.payload.relatedNotes : [];
      const relatedNotes: PageBrief['relatedNotes'] = rawRelated.map((item: any) => {
        const itemKey = item?.url ? store.knowledgePageKey(String(item.url)) : '';
        const matchReason = item?.matchReason === '同一来源' || item?.matchReason === '同一专题'
          ? item.matchReason
          : itemKey && canonicalKey && itemKey === canonicalKey
            ? '同一来源'
            : '同一专题';
        return {
          id: String(item.id),
          title: String(item.title || ''),
          conclusion: String(item.conclusion || ''),
          status: item.status === 'published' ? 'published' : 'draft',
          matchReason,
          updatedAt: String(item.updatedAt || new Date().toISOString()),
          ...(item.url ? { url: String(item.url) } : {}),
        };
      });

      const rawRadar = res.payload.radar;
      const radar: PageBrief['radar'] = rawRadar
        ? {
            summaryId: String(rawRadar.summaryId),
            title: String(rawRadar.title || ''),
            tier: rawRadar.tier === 'deep_read' || rawRadar.tier === 'skim' || rawRadar.tier === 'noise'
              ? rawRadar.tier
              : null,
            interpretation: String(rawRadar.interpretation || ''),
            topics: Array.isArray(rawRadar.topics) ? rawRadar.topics : [],
            detailUrl: String(rawRadar.detailUrl || `/radar/${rawRadar.summaryId}`),
          }
        : null;

      return {
        url: canonicalUrl,
        radar,
        relatedNotes,
        latestRemoteSession: res.payload.latestSession
          ? mapRemoteSessionPayload(res.payload.latestSession, store)
          : null,
      };
    },

    async saveKnowledge(input: SaveKnowledgeInput): Promise<KnowledgeRecord> {
      const validRadarSummaryId = normalizeUuid(input.radarSummaryId, store);
      const localRecord = await localBackend.saveKnowledge({
        ...input,
        ...(validRadarSummaryId ? { radarSummaryId: validRadarSummaryId } : {}),
        ...(validRadarSummaryId === null ? { radarSummaryId: undefined } : {}),
      });
      const method = localRecord.platformResearchId && localRecord.platformOrigin === origin ? 'PUT' : 'POST';
      const body = JSON.stringify({
        idempotencyKey: localRecord.id,
        url: localRecord.url,
        title: localRecord.title,
        quote: localRecord.quote,
        note: localRecord.note,
        ...(localRecord.aiAnswer ? { aiAnswer: localRecord.aiAnswer } : {}),
        ...(localRecord.anchor ? { anchor: localRecord.anchor } : {}),
        tags: localRecord.tags,
        ...(validRadarSummaryId ? { radarSummaryId: validRadarSummaryId } : {}),
      });

      let res = await requestJson('/api/reading/save', { method, body });
      if (res?.ok && res.payload?.deduplicated) {
        res = await requestJson('/api/reading/save', { method: 'PUT', body });
      }
      if (!res || !res.ok || !res.payload?.draft?.id) {
        return localRecord;
      }

      const draftId = String(res.payload.draft.id);
      await store.linkInsightToPlatform?.(localRecord.id, draftId, origin);
      return {
        ...localRecord,
        source: 'synced',
        platformResearchId: draftId,
        platformOrigin: origin,
        status: res.payload.draft.status === 'published' ? 'published' : 'draft',
      };
    },

    async listKnowledge(query?: { q?: string; tag?: string }): Promise<KnowledgeRecord[]> {
      const localItems = await localBackend.listKnowledge(query);
      const params = new URLSearchParams();
      if (query?.q?.trim()) params.set('q', query.q.trim());
      if (query?.tag?.trim()) params.set('tag', query.tag.trim());
      const suffix = params.toString() ? `?${params.toString()}` : '';
      const res = await requestJson(`/api/reading/knowledge${suffix}`);
      if (!res || !res.ok || !Array.isArray(res.payload?.items)) {
        return localItems;
      }

      const remoteById = new Map<string, any>();
      for (const item of res.payload.items) {
        if (item?.id) remoteById.set(String(item.id), item);
      }

      const merged: KnowledgeRecord[] = localItems.map((local) => {
        if (local.platformResearchId && (!local.platformOrigin || local.platformOrigin === origin)) {
          const remote = remoteById.get(local.platformResearchId);
          if (remote) {
            remoteById.delete(local.platformResearchId);
            return {
              ...local,
              source: 'synced',
              status: remote.status === 'published' ? 'published' : 'draft',
            };
          }
        }
        return local;
      });

      for (const remote of remoteById.values()) {
        merged.push({
          id: String(remote.id),
          source: 'platform',
          title: String(remote.title || ''),
          url: String(remote.url || ''),
          quote: String(remote.quote || ''),
          note: String(remote.note || ''),
          ...(typeof remote.aiAnswer === 'string' && remote.aiAnswer ? { aiAnswer: remote.aiAnswer } : {}),
          tags: Array.isArray(remote.tags) ? remote.tags : [],
          ...(remote.anchor ? { anchor: remote.anchor } : {}),
          platformResearchId: String(remote.id),
          platformOrigin: origin,
          status: remote.status === 'published' ? 'published' : 'draft',
          createdAt: String(remote.createdAt || remote.updatedAt || new Date().toISOString()),
          updatedAt: String(remote.updatedAt || new Date().toISOString()),
        });
      }

      return filterKnowledgeRecords(merged, query);
    },

    async syncSession(session: SessionSummary): Promise<void> {
      const clientId = session.clientId || await store.getClientId();
      await localBackend.syncSession({ ...session, clientId });
      const idempotencyKey = await store.getSessionSyncKey(session.url, session.version);
      const res = await requestJson('/api/reading/session', {
        method: 'POST',
        body: JSON.stringify({
          clientId,
          idempotencyKey,
          document: {
            url: session.url,
            title: String(session.title ?? '').slice(0, 300),
            version: session.version,
          },
          state: buildRemoteSyncState(session, store, options.deviceLabel),
        }),
      });
      if (!res || res.authExpired) {
        return;
      }
      if (!res.ok) {
        throw new Error(String(res.payload?.message || '阅读会话同步失败'));
      }
    },

    async listSessions(query?: { url?: string }): Promise<SessionSummary[]> {
      const localSessions = await localBackend.listSessions(query);
      const params = new URLSearchParams({ allDevices: '1' });
      if (query?.url) params.set('url', query.url);
      const res = await requestJson(`/api/reading/session?${params.toString()}`);
      if (!res || !res.ok || !Array.isArray(res.payload?.sessions)) {
        return localSessions;
      }

      const myClientId = await store.getClientId().catch(() => '');
      const byKey = new Map<string, SessionSummary>();
      const sessionIdentity = (item: SessionSummary) =>
        `${store.pageKey(item.url)}::${item.version || 'latest'}::${item.clientId || myClientId || 'local'}`;

      for (const local of localSessions) {
        byKey.set(sessionIdentity(local), local);
      }
      for (const rawRemote of res.payload.sessions) {
        const remote = mapRemoteSessionPayload(rawRemote, store);
        const key = sessionIdentity(remote);
        const existing = byKey.get(key);
        if (!existing || String(remote.updatedAt).localeCompare(String(existing.updatedAt)) >= 0) {
          byKey.set(key, remote);
        }
      }

      return [...byKey.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },

    async submitToRadar(url: string): Promise<{ id: string; status: string }> {
      const res = await requestJson('/api/reading/submit-radar', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      if (!res) {
        throw new Error('平台连接已失效，请重新连接');
      }
      if (res.authExpired) {
        throw new Error('平台连接已失效，请重新连接');
      }
      if (res.status === 409 && res.payload?.submissionId) {
        return {
          id: String(res.payload.submissionId),
          status: String(res.payload.status || 'duplicate'),
        };
      }
      if (!res.ok) {
        throw new Error(String(res.payload?.message || '提交雷达失败'));
      }
      return {
        id: String(res.payload?.submission?.id || res.payload?.id || ''),
        status: String(res.payload?.submission?.status || res.payload?.status || 'type_detected'),
      };
    },
  };
}
