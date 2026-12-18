export type ProductFlavor = 'full' | 'standalone';

export interface SourceAnchor {
  quote: string;
  prefix?: string;
  suffix?: string;
  startOffset?: number;
  endOffset?: number;
  contentHash?: string;
  selectorPath?: string;
}

export interface ConnectorCapabilities {
  canConnectPlatform: boolean;
  radarBrief: boolean;
  crossDeviceSession: boolean;
  remoteKnowledgeSync: boolean;
  knowledgeAugmentedAsk: boolean;
  submitRadar: boolean;
  launchDeepResearch: boolean;
}

export interface ConnectorAccount {
  connected: boolean;
  origin: string;
  user?: {
    id: string;
    name: string | null;
    email: string | null;
    avatarUrl: string | null;
  };
  expiresAt?: string;
}

export interface TurnStructuredMeta {
  answer: string;
  evidence: Array<{
    quote: string;
    claim?: string;
    anchor?: SourceAnchor;
    url?: string;
  }>;
  background?: string;
  inference?: string;
  limitations?: string[];
  warnings?: string[];
}

export interface ReadingTurn {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  scopeLabel?: string;
  structured?: TurnStructuredMeta | null;
  webSources?: Array<{ title: string; url: string; snippet?: string }>;
  searchStatus?: 'off' | 'searched' | 'skipped' | 'unavailable';
  savedInsightId?: string | null;
}

export interface PageBrief {
  url: string;
  radar: {
    summaryId: string;
    title: string;
    tier: 'deep_read' | 'skim' | 'noise' | null;
    interpretation: string;
    topics: Array<{ id: string; slug: string; name: string }>;
    detailUrl: string;
  } | null;
  relatedNotes: Array<{
    id: string;
    title: string;
    conclusion: string;
    status: 'draft' | 'published';
    matchReason: '同一来源' | '同一专题';
    updatedAt: string;
    url?: string;
  }>;
  latestRemoteSession: SessionSummary | null;
}

export interface SaveKnowledgeInput {
  id?: string;
  url: string;
  title: string;
  quote: string;
  note?: string;
  aiAnswer?: string;
  tags?: string[];
  anchor?: SourceAnchor;
  documentVersion?: string | null;
  highlight?: boolean;
  radarSummaryId?: string;
  legacyAnnotationId?: string;
}

export interface KnowledgeRecord {
  id: string;
  source: 'local' | 'platform' | 'synced';
  title: string;
  url: string;
  quote: string;
  note: string;
  aiAnswer?: string;
  tags: string[];
  anchor?: SourceAnchor;
  documentVersion?: string | null;
  highlight?: boolean;
  stale?: boolean;
  platformResearchId?: string;
  platformOrigin?: string;
  status?: 'draft' | 'published';
  createdAt: string;
  updatedAt: string;
}

export interface SessionSummary {
  id: string;
  clientId?: string;
  deviceLabel?: string;
  url: string;
  title: string;
  version: string | null;
  stale: boolean;
  turns: ReadingTurn[];
  discussionScope: 'page' | 'selection' | 'image';
  selection?: SourceAnchor | null;
  radarSummaryId?: string | null;
  scrollY?: number;
  scrollHeight?: number;
  updatedAt: string;
}

export interface ReaderBackend {
  readonly flavor: ProductFlavor;
  readonly localBackend?: ReaderBackend;
  getCapabilities(): ConnectorCapabilities;
  getAccount(): Promise<ConnectorAccount>;
  getPageBrief(url: string, radarSummaryId?: string | null): Promise<PageBrief | null>;
  saveKnowledge(input: SaveKnowledgeInput): Promise<KnowledgeRecord>;
  listKnowledge(query?: { q?: string; tag?: string }): Promise<KnowledgeRecord[]>;
  syncSession(session: SessionSummary): Promise<void>;
  listSessions(query?: { url?: string }): Promise<SessionSummary[]>;
  submitToRadar?(url: string): Promise<{ id: string; status: string }>;
}

export interface ReaderStoreLike {
  pageKey(url: string): string;
  knowledgePageKey(url: string): string;
  normalizeRadarSummaryId?(value: string): string;
  getClientId(): Promise<string>;
  getSessionSyncKey(url: string, version?: string | null): Promise<string>;
  listInsights(): Promise<any[]>;
  getInsight?(id: string): Promise<any>;
  saveInsight(insight: any, options?: { legacyAnnotationId?: string }): Promise<any>;
  listAnnotations(): Promise<any[]>;
  listPageKnowledge(url: string, options?: Record<string, unknown>): Promise<any[]>;
  linkInsightToPlatform?(id: string, researchId: string, origin: string): Promise<any>;
  listSessions(): Promise<any[]>;
  saveSession(session: any): Promise<any>;
  getReadingSession(url: string, version?: string | null): Promise<any>;
}

export function resolveRuntimeFlavor(): ProductFlavor {
  return typeof __READER_FLAVOR__ !== 'undefined' && __READER_FLAVOR__ === 'standalone'
    ? 'standalone'
    : 'full';
}
