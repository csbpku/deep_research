import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  createLocalBackend,
  resolveReaderBackend,
  type BackendMode,
} from '../../backend/registry.ts';
import {
  resolveRuntimeFlavor,
  type ConnectorAccount,
  type ConnectorCapabilities,
  type KnowledgeRecord,
  type PageBrief,
  type ProductFlavor,
  type ReaderBackend,
  type ReadingTurn,
  type SessionSummary,
  type SourceAnchor,
} from '../../backend/types.ts';
import { readerStore } from '../../../reader-store.js';
import {
  PROVIDER_PRESETS,
  applyTextTranslations,
  boundTaskContext,
  discoverModels,
  loadProvider,
  makeDocument,
  mergeProcessedIds,
  mergeTranslationFailures,
  messageText,
  providerReady,
  readingAnswerText,
  requestChat,
  saveProvider,
  translateBlocks,
  translateImage,
} from '../../../reader-core.js';
import { platformTranslationProvider, translatePlatformImage } from '../../../platform-translation.js';
import { normalizeReasoningMode } from '../../../model-policy.js';
import {
  ModelConnectionError,
  normalizeModelBaseUrl,
  validateModelConnection,
} from '../../../model-connection.js';
import { detectLocalModels } from '../../../local-models.js';
import {
  buildLibraryAnswerMessages,
  parseLibraryAnswer,
  selectLibraryEvidence,
} from '../../../library-answer.js';
import { requestPlatformAnswer } from '../../../platform-answer.js';
import { editTags, libraryItem } from '../../../reader-library.js';
import { libraryFileName, libraryMarkdown } from '../../../reader-export.js';
import { exportNotion, exportObsidian } from '../../../export-formats.js';
import { SITE_RULES_KEY, normalizeSiteRules, setSiteRule, siteRuleFor } from '../../../site-rules.js';
import { glossaryPrompt as buildGlossaryPrompt, parseGlossary, serializeGlossary } from '../../../glossary.js';
import {
  USAGE_KEY,
  mergeUsage,
  pruneUsage,
  usageDay,
  usageSummary,
} from '../../../usage-meter.js';
import {
  READER_COLOR_SCHEME_KEY,
  normalizeColorSchemePreference,
  resolveColorScheme,
} from '../../../color-scheme.js';
import {
  READER_TYPE_SCALE_KEY,
  normalizeTypeScale,
  typeScaleVariables,
} from '../../../reader-typography.js';
import {
  normalizeTranslationLanguage,
  resolveTranslationLanguage,
} from '../../../translation-language.js';
import {
  TRANSLATION_LAYOUT_KEY,
  normalizeTranslationLayout,
} from '../../../translation-layout.js';
import { getUiLanguage, initializeLocale, t } from '../../../i18n.js';
import { DEFAULT_WEB_APP_URL, resolvePlatformOrigin } from '../../../platform-config.js';
import { requestDemoContext } from '../../../reader-demo.js';
import { requestAnswerTask, waitForAnswerTask } from '../../../answer-task.js';

export type ActiveTab = 'study' | 'library' | 'settings';
export type TranslationMode = 'off' | 'stacked' | 'replace';
export type ReaderColorScheme = 'light' | 'dark';
export type ReaderColorSchemePreference = 'light' | 'dark' | 'system';
export type ReaderTypeScale = 'compact' | 'comfortable' | 'large';
export type ToastTone = 'info' | 'success' | 'warning' | 'error';
export type ReasoningMode = 'auto' | 'low' | 'medium' | 'high' | 'provider';
export type SiteRuleMode = 'always' | 'never' | 'ask';
export type LibraryExportFormat = 'markdown' | 'obsidian' | 'notion';

export interface SyncPrefs {
  radarBrief: boolean;
  crossDeviceSession: boolean;
  remoteKnowledgeSync: boolean;
}

export interface LibraryCitation {
  number: number;
  id: unknown;
  title: string;
  url: string;
  quote: string;
}

export interface LibraryAnswerResult {
  ok: boolean;
  answer: string;
  citations: LibraryCitation[];
  warnings: string[];
  evidenceCount: number;
  mode: 'local' | 'platform';
  error?: string;
}

export interface UsageMeterState {
  days: Record<string, any>;
  totals: Record<string, any>;
}

export interface UsageBucketSummary {
  requests: number;
  chars: number;
  tokens: number;
  days: number;
}

export interface UsagePricing {
  inputPerMillion: number;
  outputPerMillion: number;
}

export interface ProviderConfig {
  providerKind: string;
  baseUrl: string;
  apiKey: string;
  model: string;
  visionReady?: boolean;
  [key: string]: unknown;
}

export interface LocalModelFinding {
  id: string;
  label: string;
  providerKind: string;
  baseUrl: string;
  models: string[];
  model: string;
  count: number;
}

export interface PageContextData {
  url: string;
  title?: string;
  body?: string;
  contentHash?: string;
  blocks?: Array<{ id: string; text: string; kind?: string; tag?: string }>;
  images?: Array<{ id: string; src?: string; dataUrl?: string; alt?: string }>;
  blockCount?: number;
  wordCount?: number;
  bodyTruncated?: boolean;
  blocksTruncated?: boolean;
  displayedTranslationLanguage?: string;
  translatedBlockIds?: string[];
  translatedImageIds?: string[];
  radarSummaryId?: string;
  entrySummaryId?: string;
  full?: boolean;
  [key: string]: unknown;
}

export interface SelectionContextData {
  url?: string;
  title?: string;
  contentHash?: string;
  selection: SourceAnchor & { quote: string };
  [key: string]: unknown;
}

export interface ImageContextData {
  url?: string;
  title?: string;
  image: { id?: string; src?: string; dataUrl?: string; alt?: string };
  restored?: boolean;
  [key: string]: unknown;
}

export interface ActivationNeededState {
  tabId: number | null;
  windowId: number | null;
  url: string;
  reason: 'permission' | 'unsupported' | 'unknown';
}

export interface FailedTranslationItem {
  id: string;
  kind: 'text' | 'image';
  error?: string;
  label?: string;
}

export interface TranslationProgressState {
  jobId: string;
  status: 'queued' | 'running' | 'paused' | 'completed' | 'completed_with_errors' | 'failed' | 'cancelled';
  textDone: number;
  textTotal: number;
  imageDone: number;
  imageTotal: number;
  targetLanguage?: string;
  failedItems?: FailedTranslationItem[];
  error?: string;
}

export interface ActiveAnswerTask {
  id: string;
  userMessage: string;
  statusText: string;
  streamedText: string;
  scope: 'page' | 'selection' | 'image';
  intent: string;
}

function isHttpOrHttps(value: string): boolean {
  return /^https?:\/\//iu.test(value.trim());
}

function formatAnswerProgressPhase(done: number, total: number, phase: string): string {
  const statuses: Record<string, string> = {
    'search-planning': t('正在判断是否需要搜索…'),
    searching: t('正在搜索网络来源…'),
    'search-complete': t('正在结合原文生成回答…'),
    'search-unavailable': t('搜索暂不可用，继续依据原文回答…'),
  };
  if (phase && statuses[phase]) return statuses[phase];
  if (phase === 'merging') return t('原文已读取，正在整合依据…');
  return total > 0 ? t('正在核对原文依据（{0}/{1}）…', done, total) : t('正在核对原文依据…');
}

export interface ToastState {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface SendQuestionOptions {
  scope?: 'page' | 'selection' | 'image';
  intent?: string;
  webSearch?: boolean;
  useKb?: boolean;
  reasoningMode?: ReasoningMode;
  scopeLabel?: string;
}

export interface OpenDeepResearchOptions {
  prompt?: string;
  quote?: string;
  radarSummaryId?: string;
}

export interface ReaderInitialState {
  activeTab?: ActiveTab;
  onboardingOpen?: boolean;
  flavor?: ProductFlavor;
  readingMode?: 'local' | 'platform';
  account?: ConnectorAccount;
  provider?: ProviderConfig | null;
  schemePreference?: ReaderColorSchemePreference;
  typeScale?: ReaderTypeScale;
  translationMode?: TranslationMode;
  targetLanguage?: string;
  translationProgress?: TranslationProgressState | null;
  pageContext?: PageContextData | null;
  selectionContext?: SelectionContextData | null;
  imageContext?: ImageContextData | null;
  activationNeeded?: ActivationNeededState | null;
  turns?: ReadingTurn[];
  activeAnswerTask?: ActiveAnswerTask | null;
  pageBrief?: PageBrief | null;
  notes?: KnowledgeRecord[];
  sessions?: SessionSummary[];
  toast?: ToastState | null;
  localModelFindings?: LocalModelFinding[] | null;
  localModelDetection?: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  localModelError?: string;
  webSearch?: boolean;
  useKb?: boolean;
  reasoningMode?: ReasoningMode;
  sessionStale?: boolean;
  syncPrefs?: Partial<SyncPrefs>;
  translationLayout?: 'stacked' | 'replace';
  siteRules?: Record<string, SiteRuleMode>;
  glossaryText?: string;
  usageData?: UsageMeterState;
  translationModel?: string;
  pricing?: UsagePricing;
}

export interface ReaderContextValue {
  hydrated: boolean;
  activeTab: ActiveTab;
  setActiveTab: (tab: ActiveTab) => void;
  onboardingOpen: boolean;
  flavor: ProductFlavor;
  backend: ReaderBackend;
  capabilities: ConnectorCapabilities;
  account: ConnectorAccount;
  readingMode: 'local' | 'platform';
  setReadingMode: (mode: 'local' | 'platform') => Promise<void>;
  provider: ProviderConfig | null;
  modelReady: boolean;
  scheme: ReaderColorScheme;
  schemePreference: ReaderColorSchemePreference;
  setSchemePreference: (pref: ReaderColorSchemePreference) => Promise<void>;
  typeScale: ReaderTypeScale;
  setTypeScale: (scale: ReaderTypeScale) => Promise<void>;
  translationMode: TranslationMode;
  setTranslationMode: (mode: TranslationMode) => Promise<void>;
  targetLanguage: string;
  setTargetLanguage: (language: string) => Promise<void>;
  translationProgress: TranslationProgressState | null;
  pauseTranslation: () => Promise<void>;
  cancelTranslation: () => Promise<void>;
  retryTranslationItem: (item: FailedTranslationItem) => Promise<void>;
  pageContext: PageContextData | null;
  selectionContext: SelectionContextData | null;
  clearSelectionContext: () => void;
  imageContext: ImageContextData | null;
  clearImageContext: () => void;
  activationNeeded: ActivationNeededState | null;
  turns: ReadingTurn[];
  activeAnswerTask: ActiveAnswerTask | null;
  pageBrief: PageBrief | null;
  notes: KnowledgeRecord[];
  sessions: SessionSummary[];
  toast: ToastState | null;
  showToast: (message: string, tone?: ToastTone) => void;
  dismissToast: () => void;
  localModelFindings: LocalModelFinding[] | null;
  localModelDetection: 'idle' | 'loading' | 'ready' | 'empty' | 'error';
  localModelError: string;
  webSearch: boolean;
  setWebSearch: (value: boolean) => void;
  useKb: boolean;
  setUseKb: (value: boolean) => void;
  reasoningMode: ReasoningMode;
  setReasoningMode: (mode: ReasoningMode | string) => Promise<void>;
  sessionStale: boolean;
  setProviderModel: (model: string) => Promise<void>;
  detectLocalServices: () => Promise<LocalModelFinding[]>;
  saveProviderConfig: (input: Partial<ProviderConfig>) => Promise<ProviderConfig>;
  sendQuestion: (question: string, options?: SendQuestionOptions) => Promise<void>;
  stopAnswer: () => void;
  requestSummary: () => Promise<void>;
  locateEvidence: (anchor?: SourceAnchor) => Promise<void>;
  saveTurnKnowledge: (
    turnId: string,
    overrides?: { note?: string; tags?: string[] },
  ) => Promise<KnowledgeRecord | null>;
  updateKnowledgeNote: (
    insightId: string,
    note: string,
    tags?: string[],
  ) => Promise<KnowledgeRecord | null>;
  submitCurrentPageToRadar: () => Promise<{ id: string; status: string } | null>;
  openDeepResearch: (options?: OpenDeepResearchOptions) => Promise<void>;
  openPlatformUrl: (pathOrUrl: string) => Promise<void>;
  openDemoArticle: () => Promise<void>;
  activateCurrentPage: () => Promise<void>;
  connectPlatform: (origin?: string) => Promise<void>;
  disconnectPlatform: () => Promise<void>;
  dismissOnboarding: () => Promise<void>;
  reopenOnboarding: () => Promise<void>;
  reloadLibrary: () => Promise<void>;
  syncPrefs: SyncPrefs;
  updateSyncPrefs: (patch: Partial<SyncPrefs>) => Promise<void>;
  translationLayout: 'stacked' | 'replace';
  setTranslationLayout: (layout: 'stacked' | 'replace') => Promise<void>;
  siteRules: Record<string, SiteRuleMode>;
  updateSiteRule: (host: string, mode: SiteRuleMode) => Promise<void>;
  glossaryText: string;
  saveGlossaryText: (raw: string) => Promise<number>;
  usageData: UsageMeterState;
  monthUsage: { translation: UsageBucketSummary; answer: UsageBucketSummary };
  translationModel: string;
  pricing: UsagePricing;
  saveUsageConfig: (config: {
    translationModel: string;
    inputPerMillion: number;
    outputPerMillion: number;
  }) => Promise<void>;
  deletedUndoCount: number;
  deleteKnowledge: (record: KnowledgeRecord) => Promise<boolean>;
  undoDeleteKnowledge: () => Promise<KnowledgeRecord | null>;
  updateLibraryTags: (op: {
    renameFrom?: string;
    renameTo?: string;
    remove?: string;
  }) => Promise<number>;
  resumeSession: (session: SessionSummary) => void;
  askLibrary: (question: string) => Promise<LibraryAnswerResult>;
  exportLibraryNotes: (
    format: LibraryExportFormat,
    items?: KnowledgeRecord[],
  ) => Promise<{ ok: boolean; count: number }>;
  discoverProviderModels: (
    input: Partial<ProviderConfig>,
    options?: { requestPermission?: boolean; signal?: AbortSignal },
  ) => Promise<Array<{ id: string; label: string }>>;
  testProviderConnection: (
    input: Partial<ProviderConfig>,
    options?: { signal?: AbortSignal },
  ) => Promise<{ latencyMs: number; model: string }>;
  exportAllData: () => Promise<Record<string, unknown>>;
  importAllData: (payload: unknown) => Promise<void>;
  clearTranslationCache: () => Promise<void>;
  clearLocalData: () => Promise<void>;
  localResetCounter: number;
}

const ReaderContext = createContext<ReaderContextValue | null>(null);

const DARK_QUERY = '(prefers-color-scheme: dark)';

const getStoreReadingSession = ((url: string, version: string | null = null) =>
  (readerStore.getReadingSession as (url: string, version?: string | null) => Promise<any>).call(
    readerStore,
    url,
    version,
  )) as (url: string, version?: string | null) => Promise<any>;
const mergeStoreRemoteSession = ((remoteSession: any, currentVersion: string | null = null) =>
  (readerStore.mergeRemoteSession as (remoteSession: any, currentVersion?: string | null) => Promise<any>).call(
    readerStore,
    remoteSession,
    currentVersion,
  )) as (remoteSession: any, currentVersion?: string | null) => Promise<any>;
const getStoreSetting = (<T,>(id: string, fallback?: T) =>
  (readerStore.getSetting as <V>(id: string, fallback?: V) => Promise<V>).call(
    readerStore,
    id,
    fallback,
  )) as <T>(id: string, fallback?: T) => Promise<T>;
const requestBundledDemoContext = requestDemoContext as (
  tabId: number,
  options: { sendMessage: (tabId: number, message: unknown) => Promise<any> },
) => Promise<boolean>;

function normalizeReadingTurns(raw: unknown): ReadingTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item): item is Record<string, any> => Boolean(item && typeof item === 'object'))
    .map((item, idx): ReadingTurn => ({
      id: typeof item.id === 'string' && item.id ? item.id : `turn:${idx}`,
      role: item.role === 'assistant' ? 'assistant' : 'user',
      content: String(item.content || ''),
      ...(typeof item.scopeLabel === 'string' && item.scopeLabel ? { scopeLabel: item.scopeLabel } : {}),
      ...(item.structured !== undefined ? { structured: item.structured } : {}),
      ...(Array.isArray(item.webSources) ? { webSources: item.webSources } : {}),
      ...(item.searchStatus ? { searchStatus: item.searchStatus } : {}),
      ...(item.savedInsightId !== undefined ? { savedInsightId: item.savedInsightId } : {}),
    }));
}

function getChrome(): any {
  return (globalThis as { chrome?: any }).chrome;
}

function getSystemPrefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(DARK_QUERY).matches
  );
}

function safeRandomId(prefix: string): string {
  const id =
    typeof globalThis.crypto?.randomUUID === 'function'
      ? globalThis.crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${prefix}-${id}`;
}

export interface ReaderProviderProps {
  children: React.ReactNode;
  backend?: ReaderBackend;
  initialState?: ReaderInitialState;
}

export function ReaderProvider({ children, backend: backendProp, initialState }: ReaderProviderProps) {
  const hasInitialState = initialState !== undefined;
  const [hydrated, setHydrated] = useState<boolean>(hasInitialState);
  const [flavor] = useState<ProductFlavor>(() => initialState?.flavor ?? backendProp?.flavor ?? resolveRuntimeFlavor());
  const [readingMode, setReadingModeState] = useState<'local' | 'platform'>(() =>
    flavor === 'standalone' ? 'local' : initialState?.readingMode ?? 'local',
  );
  const [platformOrigin, setPlatformOrigin] = useState<string>(
    () => initialState?.account?.origin || DEFAULT_WEB_APP_URL,
  );
  const [account, setAccount] = useState<ConnectorAccount>(
    () =>
      initialState?.account ?? {
        connected: false,
        origin: DEFAULT_WEB_APP_URL,
      },
  );
  const [provider, setProvider] = useState<ProviderConfig | null>(() => initialState?.provider ?? null);
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(
    () => initialState?.onboardingOpen === false,
  );
  const [onboardingOverride, setOnboardingOverride] = useState<boolean | undefined>(
    () => initialState?.onboardingOpen,
  );

  const [activeTab, setActiveTab] = useState<ActiveTab>(() => initialState?.activeTab ?? 'study');
  const [schemePreference, setSchemePreferenceState] = useState<ReaderColorSchemePreference>(() =>
    normalizeColorSchemePreference(initialState?.schemePreference ?? 'system'),
  );
  const [systemDark, setSystemDark] = useState<boolean>(() => getSystemPrefersDark());
  const [typeScale, setTypeScaleState] = useState<ReaderTypeScale>(() =>
    normalizeTypeScale(initialState?.typeScale ?? 'comfortable'),
  );

  const [translationMode, setTranslationModeState] = useState<TranslationMode>(
    () => initialState?.translationMode ?? 'off',
  );
  const [targetLanguage, setTargetLanguageState] = useState<string>(() =>
    normalizeTranslationLanguage(initialState?.targetLanguage ?? 'interface'),
  );
  const [translationProgress, setTranslationProgress] = useState<TranslationProgressState | null>(
    () => initialState?.translationProgress ?? null,
  );

  const [pageContext, setPageContext] = useState<PageContextData | null>(() => initialState?.pageContext ?? null);
  const [selectionContext, setSelectionContext] = useState<SelectionContextData | null>(
    () => initialState?.selectionContext ?? null,
  );
  const [imageContext, setImageContext] = useState<ImageContextData | null>(() => initialState?.imageContext ?? null);
  const [activationNeeded, setActivationNeeded] = useState<ActivationNeededState | null>(
    () => initialState?.activationNeeded ?? null,
  );
  const [turns, setTurns] = useState<ReadingTurn[]>(() => initialState?.turns ?? []);
  const [activeAnswerTask, setActiveAnswerTask] = useState<ActiveAnswerTask | null>(
    () => initialState?.activeAnswerTask ?? null,
  );
  const [pageBrief, setPageBrief] = useState<PageBrief | null>(() => initialState?.pageBrief ?? null);
  const [notes, setNotes] = useState<KnowledgeRecord[]>(() => initialState?.notes ?? []);
  const [sessions, setSessions] = useState<SessionSummary[]>(() => initialState?.sessions ?? []);
  const [toast, setToast] = useState<ToastState | null>(() => initialState?.toast ?? null);

  const [localModelFindings, setLocalModelFindings] = useState<LocalModelFinding[] | null>(
    () => initialState?.localModelFindings ?? null,
  );
  const [localModelDetection, setLocalModelDetection] = useState<
    'idle' | 'loading' | 'ready' | 'empty' | 'error'
  >(() => initialState?.localModelDetection ?? 'idle');
  const [localModelError, setLocalModelError] = useState<string>(() => initialState?.localModelError ?? '');
  const [webSearch, setWebSearchState] = useState<boolean>(() => Boolean(initialState?.webSearch));
  const [useKb, setUseKbState] = useState<boolean>(() => initialState?.useKb ?? true);
  const [reasoningMode, setReasoningModeState] = useState<ReasoningMode>(() =>
    normalizeReasoningMode(initialState?.reasoningMode ?? 'auto'),
  );
  const [sessionStale, setSessionStale] = useState<boolean>(() => Boolean(initialState?.sessionStale));
  const [syncPrefs, setSyncPrefs] = useState<SyncPrefs>(() => ({
    radarBrief: initialState?.syncPrefs?.radarBrief ?? true,
    crossDeviceSession: initialState?.syncPrefs?.crossDeviceSession ?? true,
    remoteKnowledgeSync: initialState?.syncPrefs?.remoteKnowledgeSync ?? true,
  }));
  const [translationLayout, setTranslationLayoutState] = useState<'stacked' | 'replace'>(() =>
    normalizeTranslationLayout(initialState?.translationLayout ?? 'stacked'),
  );
  const [siteRules, setSiteRulesState] = useState<Record<string, SiteRuleMode>>(() =>
    normalizeSiteRules(initialState?.siteRules ?? {}),
  );
  const [glossaryText, setGlossaryTextState] = useState<string>(() =>
    typeof initialState?.glossaryText === 'string' ? initialState.glossaryText : '',
  );
  const [usageData, setUsageData] = useState<UsageMeterState>(() =>
    pruneUsage(initialState?.usageData ?? { days: {}, totals: {} }, { keepDays: 120 }),
  );
  const [translationModel, setTranslationModelState] = useState<string>(() =>
    String(initialState?.translationModel ?? '').trim(),
  );
  const [pricing, setPricingState] = useState<UsagePricing>(() => ({
    inputPerMillion: Math.max(0, Number(initialState?.pricing?.inputPerMillion) || 0),
    outputPerMillion: Math.max(0, Number(initialState?.pricing?.outputPerMillion) || 0),
  }));
  const [deletedUndoCount, setDeletedUndoCount] = useState(0);
  const [localResetCounter, setLocalResetCounter] = useState(0);

  const deletedStackRef = useRef<KnowledgeRecord[]>([]);
  const syncPrefsRef = useRef<SyncPrefs>(syncPrefs);
  syncPrefsRef.current = syncPrefs;

  const pinnedTabIdRef = useRef<number | null>(
    typeof window !== 'undefined' && typeof window.location?.search === 'string'
      ? (() => {
          const raw = new URLSearchParams(window.location.search).get('sourceTab');
          const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;
          return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
        })()
      : null,
  );
  const activeTabIdRef = useRef<number | null>(pinnedTabIdRef.current);
  const boundWindowIdRef = useRef<number | null>(null);
  const answerAbortRef = useRef<AbortController | null>(null);
  const answerDetachRef = useRef<AbortController | null>(null);
  const pendingSavePromisesRef = useRef<Map<string, Promise<KnowledgeRecord | null>>>(new Map());
  const pendingTranslationRef = useRef<{
    mode: TranslationMode;
    jobId: string;
    targetLanguage?: string;
    reapply?: boolean;
  } | null>(null);
  const pendingPageActionRef = useRef<string | null>(null);
  const pendingColdSelectionActionsRef = useRef<any[]>([]);
  const consumedSelectionActionsRef = useRef<Set<string>>(new Set());
  const activeJobIdRef = useRef<string | null>(initialState?.translationProgress?.jobId ?? null);
  const pausingJobIdRef = useRef<string | null>(null);
  const hydratedRef = useRef<boolean>(hasInitialState);
  const platformOriginRef = useRef<string>(platformOrigin);
  platformOriginRef.current = platformOrigin;
  const accountRef = useRef<ConnectorAccount>(account);
  accountRef.current = account;
  const pageContextRef = useRef<PageContextData | null>(pageContext);
  pageContextRef.current = pageContext;
  const selectionContextRef = useRef<SelectionContextData | null>(selectionContext);
  selectionContextRef.current = selectionContext;
  const imageContextRef = useRef<ImageContextData | null>(imageContext);
  imageContextRef.current = imageContext;
  const activeAnswerTaskRef = useRef<ActiveAnswerTask | null>(activeAnswerTask);
  activeAnswerTaskRef.current = activeAnswerTask;
  const toastRef = useRef<ToastState | null>(toast);
  toastRef.current = toast;
  const targetLanguageRef = useRef<string>(targetLanguage);
  targetLanguageRef.current = targetLanguage;
  const translationModeRef = useRef<TranslationMode>(translationMode);
  translationModeRef.current = translationMode;
  const translationProgressRef = useRef<TranslationProgressState | null>(translationProgress);
  translationProgressRef.current = translationProgress;
  const turnsRef = useRef<ReadingTurn[]>(turns);
  turnsRef.current = turns;
  const notesRef = useRef<KnowledgeRecord[]>(notes);
  notesRef.current = notes;
  const pageBriefRef = useRef<PageBrief | null>(pageBrief);
  pageBriefRef.current = pageBrief;
  const webSearchRef = useRef<boolean>(webSearch);
  webSearchRef.current = webSearch;
  const useKbRef = useRef<boolean>(useKb);
  useKbRef.current = useKb;
  const reasoningModeRef = useRef<ReasoningMode>(reasoningMode);
  reasoningModeRef.current = reasoningMode;
  const readingModeRef = useRef<'local' | 'platform'>(readingMode);
  readingModeRef.current = readingMode;
  const siteRulesRef = useRef<Record<string, SiteRuleMode>>(siteRules);
  siteRulesRef.current = siteRules;
  const translationLayoutRef = useRef<'stacked' | 'replace'>(translationLayout);
  translationLayoutRef.current = translationLayout;
  const autoTranslatedUrlRef = useRef<string | null>(null);
  const setTranslationModeRef = useRef<((mode: TranslationMode) => Promise<void>) | null>(null);
  const reloadLibrarySeqRef = useRef(0);

  const scheme: ReaderColorScheme = useMemo(
    () => resolveColorScheme(schemePreference, systemDark),
    [schemePreference, systemDark],
  );

  const showToast = useCallback((message: string, tone: ToastTone = 'info') => {
    setToast({ id: Date.now(), message, tone });
  }, []);

  const dismissToast = useCallback(() => {
    setToast(null);
  }, []);

  const backend = useMemo<ReaderBackend>(() => {
    if (backendProp) return backendProp;
    const mode: BackendMode = flavor === 'standalone' ? 'local' : readingMode;
    return resolveReaderBackend(flavor, mode, {
      origin: platformOrigin,
      getToken: async () => {
        const chrome = getChrome();
        const stored = await chrome?.storage?.local?.get?.(['readerToken', 'readerTokenOrigin']).catch(() => ({}));
        if (!stored?.readerToken) return null;
        return {
          token: String(stored.readerToken),
          tokenOrigin: typeof stored.readerTokenOrigin === 'string' ? stored.readerTokenOrigin : undefined,
        };
      },
      onAuthExpired: () => {
        setAccount((prev) => ({ ...prev, connected: false }));
        showToast(t('平台登录已失效，当前数据仅保存在本地'), 'warning');
      },
    });
  }, [backendProp, flavor, readingMode, platformOrigin, showToast]);

  const capabilities = useMemo<ConnectorCapabilities>(() => backend.getCapabilities(), [backend]);

  const localOnlyBackend = useMemo<ReaderBackend>(
    () => backend.localBackend ?? createLocalBackend({ flavor }),
    [backend, flavor],
  );

  const getKnowledgeBackend = useCallback(
    () => (syncPrefsRef.current.remoteKnowledgeSync ? backend : localOnlyBackend),
    [backend, localOnlyBackend],
  );

  const modelReady = useMemo(() => {
    if (readingMode === 'platform' && capabilities.canConnectPlatform) {
      return account.connected;
    }
    return providerReady(provider);
  }, [readingMode, capabilities.canConnectPlatform, account.connected, provider]);
  const modelReadyRef = useRef(modelReady);
  modelReadyRef.current = modelReady;

  const onboardingOpen = useMemo(() => {
    if (onboardingOverride !== undefined) return onboardingOverride;
    if (!hydrated) return false;
    return !modelReady && !onboardingDismissed;
  }, [onboardingOverride, hydrated, modelReady, onboardingDismissed]);

  // Apply scheme & typeScale attributes on <html>
  useEffect(() => {
    if (typeof document === 'undefined') return;
    document.documentElement.dataset.readerScheme = scheme;
  }, [scheme]);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.dataset.readerTypeScale = typeScale;
    for (const [name, cssValue] of Object.entries(typeScaleVariables(typeScale))) {
      root.style.setProperty(name, cssValue);
    }
  }, [typeScale]);

  const sendToPage = useCallback(async (payload: Record<string, unknown>, explicitTabId?: number | null) => {
    const chrome = getChrome();
    if (!chrome?.runtime?.sendMessage) return { ok: false };
    const tabId = explicitTabId ?? activeTabIdRef.current;
    return chrome.runtime
      .sendMessage({
        type: 'deep-research:to-page',
        payload,
        ...(Number.isInteger(tabId) ? { tabId } : {}),
      })
      .catch(() => ({ ok: false }));
  }, []);

  const reloadLibrary = useCallback(async () => {
    const requestId = ++reloadLibrarySeqRef.current;
    try {
      const knowledgeBackend = getKnowledgeBackend();
      const [nextNotes, nextSessions] = await Promise.all([
        knowledgeBackend.listKnowledge().catch(() => []),
        backend.listSessions().catch(() => []),
      ]);
      if (requestId !== reloadLibrarySeqRef.current) return;
      setNotes(nextNotes);
      setSessions(nextSessions);
    } catch {
      // Keep existing library snapshot when storage is temporarily unavailable.
    }
  }, [backend, getKnowledgeBackend]);

  const hydrateTurnsAndBrief = useCallback(
    async (ctx: PageContextData) => {
      if (!ctx?.url) return;
      const mergeWithPendingQuickTurns = (hydratedTurns: ReadingTurn[]): ReadingTurn[] => {
        if (pageContextRef.current?.url !== ctx.url) return hydratedTurns;
        const extraQuick = turnsRef.current.filter(
          (turn) =>
            turn.id.startsWith('quick-') &&
            !hydratedTurns.some((item) => item.id === turn.id),
        );
        const combined = extraQuick.length ? [...hydratedTurns, ...extraQuick] : hydratedTurns;
        turnsRef.current = combined;
        return combined;
      };
      let stale = false;
      try {
        const localSession = await getStoreReadingSession(ctx.url, ctx.contentHash || null);
        if (pageContextRef.current?.url !== ctx.url) return;
        stale = Boolean(
          localSession?.stale ||
            (localSession?.version && ctx.contentHash && localSession.version !== ctx.contentHash),
        );
        setSessionStale(stale);
        setTurns(mergeWithPendingQuickTurns(normalizeReadingTurns(localSession?.discussion)));
      } catch {
        // Ignore IndexedDB unavailability in tests
      }

      try {
        const brief = await backend.getPageBrief(ctx.url, ctx.radarSummaryId ?? ctx.entrySummaryId ?? null);
        if (pageContextRef.current?.url !== ctx.url) return;
        setPageBrief(
          brief && !syncPrefsRef.current.radarBrief
            ? { ...brief, radar: null, relatedNotes: [] }
            : brief,
        );
        if (
          syncPrefsRef.current.crossDeviceSession &&
          brief?.latestRemoteSession &&
          typeof readerStore.mergeRemoteSession === 'function'
        ) {
          const merged = await mergeStoreRemoteSession(brief.latestRemoteSession, ctx.contentHash || null);
          if (pageContextRef.current?.url !== ctx.url) return;
          if (typeof merged?.stale === 'boolean') {
            setSessionStale(merged.stale);
          }
          if (merged?.discussion && Array.isArray(merged.discussion)) {
            setTurns(mergeWithPendingQuickTurns(normalizeReadingTurns(merged.discussion)));
          }
        }
      } catch (error) {
        if (pageContextRef.current?.url === ctx.url) {
          setPageBrief(null);
          const msg = error instanceof Error ? error.message : '';
          if (/401|unauthorized|认证|令牌|失效/iu.test(msg)) {
            setAccount((prev) => ({ ...prev, connected: false }));
            showToast(t('平台登录已失效，当前数据仅保存在本地'), 'warning');
          }
        }
      }

      // Restore or resume durable background translation jobs for this document URL
      try {
        if (typeof readerStore.listJobs === 'function') {
          const jobs = await readerStore.listJobs().catch(() => []);
          if (pageContextRef.current?.url !== ctx.url) return;
          const version = ctx.contentHash || null;
          const sameUrlJobs = jobs.filter((item: any) => item?.documentUrl === ctx.url);
          const staleJobs = sameUrlJobs.filter(
            (item: any) =>
              version &&
              item.status !== 'stale' &&
              item.contentHash &&
              item.contentHash !== version,
          );
          if (staleJobs.length > 0) {
            setSessionStale(true);
            if (typeof readerStore.saveJob === 'function') {
              await Promise.all(
                staleJobs.map((item: any) =>
                  readerStore.saveJob({
                    ...item,
                    status: 'stale',
                    error: t('页面内容已变化，旧翻译任务已失效'),
                    tabId: undefined,
                  }),
                ),
              ).catch(() => {});
            }
          }

          const resolvedLang = resolveTranslationLanguage(targetLanguageRef.current, getUiLanguage());
          const matchingJobs = sameUrlJobs
            .filter((item: any) => {
              const versionMatch = !version || !item.contentHash || item.contentHash === version;
              const statusOk = ['queued', 'running', 'cancelled', 'failed', 'completed', 'completed_with_errors'].includes(
                item.status,
              );
              return versionMatch && statusOk;
            })
            .sort((a: any, b: any) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
          if (
            staleJobs.length === 0 &&
            matchingJobs.length === 0 &&
            sameUrlJobs.some(
              (item: any) =>
                Boolean(version && item?.contentHash && item.contentHash !== version && item?.status === 'stale'),
            )
          ) {
            setSessionStale(true);
          }
          const matchedJob =
            matchingJobs.find((item: any) => item.targetLanguage === resolvedLang) ?? matchingJobs[0];
          if (matchedJob) {
            const failedItems = Array.isArray(matchedJob.failedItems) ? matchedJob.failedItems : [];
            const restoredProgress: TranslationProgressState = {
              jobId: matchedJob.id,
              status: matchedJob.status,
              textDone: Number(matchedJob.textDone) || 0,
              textTotal: Number(matchedJob.textTotal) || 0,
              imageDone: Number(matchedJob.imageDone) || 0,
              imageTotal: Number(matchedJob.imageTotal) || 0,
              targetLanguage: matchedJob.targetLanguage,
              failedItems,
              error: matchedJob.error,
            };
            if (
              ['queued', 'running'].includes(matchedJob.status) &&
              modelReadyRef.current &&
              (matchedJob.recoveryRequired || !Number.isInteger(matchedJob.tabId)) &&
              activeJobIdRef.current !== matchedJob.id
            ) {
              activeJobIdRef.current = matchedJob.id;
              translationProgressRef.current = restoredProgress;
              setTranslationProgress(restoredProgress);
              const resumeLayout = translationLayoutRef.current;
              translationModeRef.current = resumeLayout;
              setTranslationModeState(resumeLayout);
              if (ctx.full === true) {
                pendingTranslationRef.current = null;
                void dispatchTranslationStartRef.current?.(
                  ctx,
                  resumeLayout,
                  matchedJob.id,
                  matchedJob.targetLanguage,
                  true,
                );
              } else {
                pendingTranslationRef.current = {
                  mode: resumeLayout,
                  jobId: matchedJob.id,
                  targetLanguage: matchedJob.targetLanguage,
                  reapply: true,
                };
                void sendToPage({ type: 'deep-research:request-full-document' });
              }
            } else if (
              matchedJob.status === 'completed_with_errors' &&
              failedItems.length > 0 &&
              !activeJobIdRef.current
            ) {
              activeJobIdRef.current = matchedJob.id;
              translationProgressRef.current = restoredProgress;
              setTranslationProgress(restoredProgress);
              translationModeRef.current = translationLayoutRef.current;
              setTranslationModeState(translationLayoutRef.current);
            } else if (matchedJob.status === 'completed' && !activeJobIdRef.current) {
              activeJobIdRef.current = matchedJob.id;
              translationProgressRef.current = restoredProgress;
              setTranslationProgress(restoredProgress);
            }
          }
        }
      } catch {
        // Ignore job storage failures
      }
    },
    [backend, sendToPage, showToast],
  );

  const resumeBackgroundAnswer = useCallback(
    async (ctx: PageContextData) => {
      const chrome = getChrome();
      if (!ctx?.url || !chrome?.runtime?.sendMessage || activeAnswerTaskRef.current) return;
      const snapshot = await chrome.runtime
        .sendMessage({ type: 'deep-research:answer-current', url: ctx.url, contentHash: ctx.contentHash })
        .catch(() => null);
      if (!snapshot || pageContextRef.current?.url !== ctx.url || activeAnswerTaskRef.current) return;

      if (snapshot.status === 'failed' || snapshot.status === 'interrupted') {
        showToast(t('上次回答未完成：{0}', snapshot.error || t('回答未完成，请重试')), 'warning');
        return;
      }
      if (snapshot.status !== 'running') return;

      answerDetachRef.current?.abort();
      const abortController = new AbortController();
      const detachController = new AbortController();
      answerAbortRef.current = abortController;
      answerDetachRef.current = detachController;

      const resumedTask: ActiveAnswerTask = {
        id: snapshot.id,
        userMessage: String(snapshot.userMessage || snapshot.question || t('继续回答')),
        statusText: t('正在继续后台回答…'),
        streamedText: typeof snapshot.streamed === 'string' ? snapshot.streamed : '',
        scope: snapshot.scope === 'selection' || snapshot.scope === 'image' ? snapshot.scope : 'page',
        intent: typeof snapshot.intent === 'string' ? snapshot.intent : 'ask',
      };
      activeAnswerTaskRef.current = resumedTask;
      setActiveAnswerTask(resumedTask);

      try {
        await (waitForAnswerTask as (id: string, opts: Record<string, unknown>) => Promise<any>)(snapshot.id, {
          signal: abortController.signal,
          detachSignal: detachController.signal,
          onProgress: (_done: number, _total: number, phase: string) => {
            if (pageContextRef.current?.url !== ctx.url) return;
            setActiveAnswerTask((prev) =>
              prev ? { ...prev, statusText: phase || t('正在核对原文依据…') } : null,
            );
          },
          onDelta: (streamedText: string) => {
            if (pageContextRef.current?.url !== ctx.url) return;
            setActiveAnswerTask((prev) =>
              prev ? { ...prev, statusText: t('正在生成回答…'), streamedText } : null,
            );
          },
        });
        if (pageContextRef.current?.url === ctx.url) {
          await hydrateTurnsAndBrief(ctx);
          await reloadLibrary();
        }
      } catch (error: any) {
        if (pageContextRef.current?.url === ctx.url && error?.name !== 'AbortError') {
          showToast(error instanceof Error ? error.message : t('回答未完成'), 'error');
        }
      } finally {
        if (answerAbortRef.current === abortController) {
          answerAbortRef.current = null;
          answerDetachRef.current = null;
          activeAnswerTaskRef.current = null;
          setActiveAnswerTask(null);
        }
      }
    },
    [hydrateTurnsAndBrief, reloadLibrary, showToast],
  );

  const hydratePageSession = useCallback(
    async (ctx: PageContextData) => {
      await hydrateTurnsAndBrief(ctx);
      if (pageContextRef.current?.url === ctx.url) {
        void resumeBackgroundAnswer(ctx);
      }
    },
    [hydrateTurnsAndBrief, resumeBackgroundAnswer],
  );

  // Subscribe to media query & chrome storage changes for scheme / typeScale / layout
  useEffect(() => {
    const query =
      typeof window !== 'undefined' && typeof window.matchMedia === 'function'
        ? window.matchMedia(DARK_QUERY)
        : null;
    const onMediaChange = () => setSystemDark(Boolean(query?.matches));
    query?.addEventListener?.('change', onMediaChange);

    const chrome = getChrome();
    const onStorageChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
      if (area !== 'local') return;
      if (changes[READER_COLOR_SCHEME_KEY]) {
        setSchemePreferenceState(normalizeColorSchemePreference(changes[READER_COLOR_SCHEME_KEY].newValue));
      }
      if (changes[READER_TYPE_SCALE_KEY]) {
        setTypeScaleState(normalizeTypeScale(changes[READER_TYPE_SCALE_KEY].newValue));
      }
      if (changes[TRANSLATION_LAYOUT_KEY]) {
        const nextLayout = normalizeTranslationLayout(changes[TRANSLATION_LAYOUT_KEY]?.newValue);
        setTranslationLayoutState(nextLayout);
        setTranslationModeState((prev) => (prev === 'off' ? prev : nextLayout));
      }
      if (changes[SITE_RULES_KEY]) {
        const nextRules = normalizeSiteRules(changes[SITE_RULES_KEY].newValue);
        siteRulesRef.current = nextRules;
        setSiteRulesState(nextRules);
      }
      if (changes[USAGE_KEY]) {
        setUsageData((prev) =>
          pruneUsage(mergeUsage(prev, changes[USAGE_KEY]?.newValue), { keepDays: 120 }),
        );
      }
    };
    chrome?.storage?.onChanged?.addListener?.(onStorageChanged);

    return () => {
      query?.removeEventListener?.('change', onMediaChange);
      chrome?.storage?.onChanged?.removeListener?.(onStorageChanged);
    };
  }, []);

  // Initial hydration from storage / readerStore / active tab
  useEffect(() => {
    if (hasInitialState) return;
    let cancelled = false;
    const chrome = getChrome();

    void (async () => {
      try {
        await initializeLocale().catch(() => {});
        const [
          storedProvider,
          storedMode,
          storedDismissed,
          storedLang,
          storedReasoningMode,
          storedSyncPrefs,
          storedGlossary,
          storedTranslationModel,
          storedPricing,
          storedWebSearch,
          localStorageData,
        ] = await Promise.all([
          loadProvider().catch(() => null),
          getStoreSetting<string>('readingMode', 'local').catch(() => 'local'),
          getStoreSetting<boolean>('onboardingDismissed', false).catch(() => false),
          getStoreSetting<string>('translationLanguage', 'interface').catch(() => 'interface'),
          getStoreSetting<string>('answerReasoningMode', 'auto').catch(() => 'auto'),
          getStoreSetting<Partial<SyncPrefs> | null>('syncPrefs', null).catch(() => null),
          getStoreSetting<string>('glossary', '').catch(() => ''),
          getStoreSetting<string>('translationModel', '').catch(() => ''),
          getStoreSetting<Partial<UsagePricing> | null>('pricing', null).catch(() => null),
          getStoreSetting<boolean>('webSearch', false).catch(() => false),
          chrome?.storage?.local?.get?.([
            READER_COLOR_SCHEME_KEY,
            READER_TYPE_SCALE_KEY,
            TRANSLATION_LAYOUT_KEY,
            SITE_RULES_KEY,
            USAGE_KEY,
            'readerPlatformUrl',
            'readerToken',
          ]).catch(() => ({})),
        ]);
        if (cancelled) return;

        if (storedProvider) setProvider(storedProvider as ProviderConfig);
        const hydratedMode: 'local' | 'platform' =
          flavor === 'full' && storedMode === 'platform' ? 'platform' : 'local';
        readingModeRef.current = hydratedMode;
        if (hydratedMode === 'platform') {
          setReadingModeState('platform');
        }
        modelReadyRef.current =
          hydratedMode === 'platform' && flavor === 'full'
            ? Boolean(accountRef.current.connected || localStorageData?.readerToken)
            : providerReady(storedProvider);
        setOnboardingDismissed(Boolean(storedDismissed));
        setTargetLanguageState(normalizeTranslationLanguage(storedLang));
        setReasoningModeState(normalizeReasoningMode(storedReasoningMode));
        if (storedSyncPrefs && typeof storedSyncPrefs === 'object') {
          const nextSyncPrefs: SyncPrefs = {
            radarBrief: storedSyncPrefs.radarBrief ?? true,
            crossDeviceSession: storedSyncPrefs.crossDeviceSession ?? true,
            remoteKnowledgeSync: storedSyncPrefs.remoteKnowledgeSync ?? true,
          };
          syncPrefsRef.current = nextSyncPrefs;
          setSyncPrefs(nextSyncPrefs);
        }
        if (typeof storedGlossary === 'string' && storedGlossary) {
          setGlossaryTextState(serializeGlossary(parseGlossary(storedGlossary)));
        }
        if (typeof storedTranslationModel === 'string') {
          setTranslationModelState(storedTranslationModel.trim());
        }
        if (storedPricing && typeof storedPricing === 'object') {
          setPricingState({
            inputPerMillion: Math.max(0, Number(storedPricing.inputPerMillion) || 0),
            outputPerMillion: Math.max(0, Number(storedPricing.outputPerMillion) || 0),
          });
        }
        const hydratedWebSearch = Boolean(storedWebSearch);
        webSearchRef.current = hydratedWebSearch;
        setWebSearchState(hydratedWebSearch);

        if (localStorageData?.[READER_COLOR_SCHEME_KEY]) {
          setSchemePreferenceState(normalizeColorSchemePreference(localStorageData[READER_COLOR_SCHEME_KEY]));
        }
        if (localStorageData?.[READER_TYPE_SCALE_KEY]) {
          setTypeScaleState(normalizeTypeScale(localStorageData[READER_TYPE_SCALE_KEY]));
        }
        if (localStorageData?.[TRANSLATION_LAYOUT_KEY]) {
          setTranslationLayoutState(normalizeTranslationLayout(localStorageData[TRANSLATION_LAYOUT_KEY]));
        }
        if (localStorageData?.[SITE_RULES_KEY]) {
          const nextRules = normalizeSiteRules(localStorageData[SITE_RULES_KEY]);
          siteRulesRef.current = nextRules;
          setSiteRulesState(nextRules);
        }
        if (localStorageData?.[USAGE_KEY]) {
          setUsageData((prev) =>
            pruneUsage(mergeUsage(prev, localStorageData[USAGE_KEY]), { keepDays: 120 }),
          );
        }
        if (typeof localStorageData?.readerPlatformUrl === 'string' && localStorageData.readerPlatformUrl) {
          const resolvedOrigin = resolvePlatformOrigin(localStorageData.readerPlatformUrl);
          platformOriginRef.current = resolvedOrigin;
          setPlatformOrigin(resolvedOrigin);
        }

        if (chrome?.windows?.getCurrent) {
          const win = await chrome.windows.getCurrent().catch(() => null);
          if (!cancelled && Number.isInteger(win?.id)) {
            boundWindowIdRef.current = win.id;
          }
        }

        const pinnedId = pinnedTabIdRef.current;
        if (pinnedId !== null || chrome?.tabs?.query) {
          const tab =
            pinnedId !== null && chrome?.tabs?.get
              ? await chrome.tabs.get(pinnedId).catch(() => ({ id: pinnedId }))
              : pinnedId !== null
                ? { id: pinnedId }
                : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []))[0];
          const isIgnoredExtensionTab =
            pinnedId === null &&
            typeof tab?.url === 'string' &&
            /^(chrome-extension|moz-extension):\/\//iu.test(tab.url) &&
            !/\/demo\.html(?:[?#]|$)/iu.test(tab.url);
          const sessionKeys =
            !cancelled && Number.isInteger(tab?.id) && !isIgnoredExtensionTab
              ? [`readerContext:${tab.id}`, 'readerPendingPageAction', 'readerPendingSelectionAction']
              : ['readerPendingPageAction', 'readerPendingSelectionAction'];
          const sessionData = await chrome?.storage?.session?.get?.(sessionKeys).catch(() => ({}));

          let hasPageCtx = false;
          if (!cancelled && Number.isInteger(tab?.id) && !isIgnoredExtensionTab) {
            activeTabIdRef.current = tab.id;
            if ((pinnedId !== null || boundWindowIdRef.current === null) && Number.isInteger(tab?.windowId)) {
              boundWindowIdRef.current = tab.windowId;
            }
            const cachedCtx = sessionData?.[`readerContext:${tab.id}`];
            if (cachedCtx?.type === 'deep-research:page-context' && cachedCtx?.context) {
              hasPageCtx = true;
              pageContextRef.current = cachedCtx.context;
              setPageContext(cachedCtx.context);
              await hydratePageSession(cachedCtx.context);
            } else if (cachedCtx?.type === 'deep-research:selection' && cachedCtx?.context?.selection?.quote) {
              selectionContextRef.current = cachedCtx.context as SelectionContextData;
              setSelectionContext(cachedCtx.context as SelectionContextData);
            }

            if (!cancelled && !hasPageCtx) {
              void chrome.runtime
                ?.sendMessage?.({ type: 'deep-research:activate-current-page', tabId: tab.id })
                .catch(() => {});
            }
          }

          const pendingPage = sessionData?.readerPendingPageAction;
          if (!cancelled && pendingPage?.action) {
            const fresh =
              Number.isFinite(Number(pendingPage.createdAt)) &&
              Date.now() - Number(pendingPage.createdAt) <= 15_000;
            const sameTab =
              isIgnoredExtensionTab ||
              !Number.isInteger(tab?.id) ||
              !Number.isInteger(pendingPage.tabId) ||
              pendingPage.tabId === tab.id;
            if (fresh && sameTab) {
              if (isIgnoredExtensionTab && Number.isInteger(pendingPage.tabId) && pinnedId === null) {
                activeTabIdRef.current = pendingPage.tabId;
              }
              await chrome.storage?.session?.remove?.('readerPendingPageAction').catch(() => {});
              if (hasPageCtx) {
                void handlePageActionRef.current?.(String(pendingPage.action));
              } else {
                pendingPageActionRef.current = String(pendingPage.action);
              }
            } else if (!fresh) {
              void chrome.storage?.session?.remove?.('readerPendingPageAction').catch(() => {});
            }
          }

          hydratedRef.current = true;
          const pendingSelection = sessionData?.readerPendingSelectionAction;
          if (!cancelled && pendingSelection) {
            const fresh =
              Number.isFinite(Number(pendingSelection.createdAt)) &&
              Date.now() - Number(pendingSelection.createdAt) <= 15_000;
            const sameTab =
              isIgnoredExtensionTab ||
              !Number.isInteger(tab?.id) ||
              !Number.isInteger(pendingSelection.tabId) ||
              pendingSelection.tabId === tab.id;
            if (fresh && sameTab) {
              if (isIgnoredExtensionTab && Number.isInteger(pendingSelection.tabId) && pinnedId === null) {
                activeTabIdRef.current = pendingSelection.tabId;
              }
              await chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
              await handleSelectionActionRef.current?.(pendingSelection);
            } else if (!fresh) {
              void chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
            }
          }

          if (!cancelled && pendingColdSelectionActionsRef.current.length > 0) {
            const queued = pendingColdSelectionActionsRef.current.splice(0);
            for (const msg of queued) {
              await handleSelectionActionRef.current?.(msg);
            }
          }
        }
      } finally {
        hydratedRef.current = true;
        if (!cancelled) {
          setHydrated(true);
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [hasInitialState, flavor, hydratePageSession]);

  // Refresh account & library when backend changes
  useEffect(() => {
    if (hasInitialState) return;
    let cancelled = false;
    void (async () => {
      const nextAccount = await backend.getAccount().catch(() => ({
        connected: false,
        origin: platformOrigin,
      }));
      if (!cancelled) setAccount(nextAccount);
      await reloadLibrary();
    })();
    return () => {
      cancelled = true;
    };
  }, [hasInitialState, backend, platformOrigin, reloadLibrary]);

  const dispatchTranslationStart = useCallback(
    async (
      ctx: PageContextData,
      mode: TranslationMode,
      jobId: string,
      languageOverride?: string,
      reapply = false,
    ) => {
      const chrome = getChrome();
      const tabId = activeTabIdRef.current;
      if (!chrome?.runtime?.sendMessage || !Number.isInteger(tabId) || !ctx?.url) return;
      const isPlatform = readingModeRef.current === 'platform' && capabilities.canConnectPlatform;
      if (isPlatform && !isHttpOrHttps(ctx.url)) {
        showToast(t('示例文章仅支持独立模式；平台模式请打开普通网页后阅读。'), 'warning');
        return;
      }

      const resolvedLang = resolveTranslationLanguage(
        languageOverride ?? targetLanguageRef.current,
        getUiLanguage(),
      );
      const bounded: any = boundTaskContext({ ...ctx, targetLanguage: resolvedLang }, { preserveAllBlocks: true });
      const executionMode = isPlatform ? 'platform' : 'local';

      const nextProgress: TranslationProgressState = {
        jobId,
        status: 'queued',
        textDone: 0,
        textTotal: Array.isArray(bounded.blocks) ? bounded.blocks.length : 0,
        imageDone: 0,
        imageTotal: Array.isArray(bounded.images) ? bounded.images.length : 0,
        targetLanguage: resolvedLang,
      };
      translationProgressRef.current = nextProgress;
      setTranslationProgress(nextProgress);

      const accepted = await chrome.runtime
        .sendMessage({
          type: 'deep-research:translation-start',
          jobId,
          tabId,
          context: { ...bounded, executionMode, layout: mode },
          reapply,
        })
        .catch(() => ({ ok: false }));
      if (accepted?.ok) return;

      // Panel-local fallback when the worker handoff rejects or is unavailable.
      const localAbort = new AbortController();
      const persisted =
        typeof readerStore.getJob === 'function'
          ? await readerStore.getJob(jobId).catch(() => null)
          : null;
      const blocks: any[] = Array.isArray(bounded.blocks) ? bounded.blocks : [];
      const images: any[] = Array.isArray(bounded.images) ? bounded.images : [];
      const reconciledFailures: FailedTranslationItem[] = mergeTranslationFailures(
        persisted?.failedItems,
        [],
        [],
        bounded,
      );
      const translatableBlocks = blocks.filter((block) => block.kind !== 'code');
      const skippedCodeBlocks = blocks.length - translatableBlocks.length;
      const textTotal = bounded.full
        ? blocks.length
        : Math.max(
            Number(persisted?.textTotal) || 0,
            new Set([
              ...(Array.isArray(persisted?.processedTextIds) ? persisted.processedTextIds : []),
              ...blocks.map((block) => block.id).filter(Boolean),
            ]).size,
          );
      const imageTotal = Math.max(
        Number(persisted?.imageTotal) || 0,
        new Set([
          ...(Array.isArray(persisted?.processedImageIds) ? persisted.processedImageIds : []),
          ...images.map((image) => image.id).filter(Boolean),
        ]).size,
      );

      try {
        let baseProvider: any = null;
        if (isPlatform) {
          const storedAuth = await chrome?.storage?.local
            ?.get?.(['readerToken', 'readerPlatformUrl'])
            .catch(() => ({}));
          const token = String(storedAuth?.readerToken || '');
          const origin = resolvePlatformOrigin(
            String(storedAuth?.readerPlatformUrl || platformOriginRef.current || ''),
          );
          if (token) {
            baseProvider = await platformTranslationProvider(
              origin,
              token,
              resolvedLang,
              localAbort.signal,
            );
          }
        } else {
          baseProvider = await loadProvider().catch(() => null);
        }
        if (!providerReady(baseProvider)) {
          throw new Error(t('请先配置可用阅读模型后再开启全文翻译。'));
        }

        const [storedGlossary, storedTranslationModel] = await Promise.all([
          getStoreSetting<string>('glossary', '').catch(() => ''),
          getStoreSetting<string>('translationModel', '').catch(() => ''),
        ]);
        const glossaryPromptText = buildGlossaryPrompt(
          parseGlossary(typeof storedGlossary === 'string' ? storedGlossary : ''),
          resolvedLang,
        );
        const preferredModel =
          typeof storedTranslationModel === 'string' && storedTranslationModel.trim()
            ? storedTranslationModel.trim()
            : '';
        const readingProvider = {
          ...baseProvider,
          ...(!baseProvider.platform && preferredModel ? { model: preferredModel } : {}),
          language: resolvedLang,
        };
        const visionProvider = { ...baseProvider, language: resolvedLang };
        const doc = makeDocument(bounded);

        const runningProgress: TranslationProgressState = {
          jobId,
          status: 'running',
          textDone: Math.max(
            Number(persisted?.textDone) || 0,
            Array.isArray(persisted?.processedTextIds) ? persisted.processedTextIds.length : 0,
          ),
          textTotal,
          imageDone: Math.max(
            Number(persisted?.imageDone) || 0,
            Array.isArray(persisted?.processedImageIds) ? persisted.processedImageIds.length : 0,
          ),
          imageTotal,
          targetLanguage: resolvedLang,
          failedItems: reconciledFailures,
        };
        translationProgressRef.current = runningProgress;
        setTranslationProgress(runningProgress);

        const sendTranslationsToTab = (payload: Record<string, unknown>) =>
          sendToPage({ ...payload, documentUrl: bounded.url }, tabId);

        const translations: any[] = await translateBlocks(readingProvider, doc, translatableBlocks, {
          signal: localAbort.signal,
          glossaryPrompt: glossaryPromptText,
          onResult: async (item: any) => {
            if (!item?.text) return;
            await applyTextTranslations(
              [{ ...item, targetLanguage: resolvedLang }],
              sendTranslationsToTab,
            );
          },
          onProgress: (done: number) => {
            const updated: TranslationProgressState = {
              ...runningProgress,
              textDone: Math.max(Number(runningProgress.textDone) || 0, done + skippedCodeBlocks),
              textTotal,
            };
            translationProgressRef.current = updated;
            setTranslationProgress(updated);
          },
        });

        const usableText = translations.filter((item) => item?.text);
        if (usableText.length) {
          await applyTextTranslations(
            usableText.map((item) => ({ ...item, targetLanguage: resolvedLang })),
            sendTranslationsToTab,
          );
        }

        const processedTextIds = mergeProcessedIds(persisted?.processedTextIds || [], [
          ...translations.filter((item) => item?.text || item?.error).map((item) => item.id),
          ...blocks.filter((block) => block.kind === 'code').map((block) => block.id),
        ]);

        const imageTranslations: any[] = [];
        let processedImageIds: string[] = Array.isArray(persisted?.processedImageIds)
          ? [...persisted.processedImageIds]
          : [];
        for (const image of images) {
          if (localAbort.signal.aborted) throw new DOMException('翻译已取消', 'AbortError');
          try {
            const translated = await (visionProvider.platform
              ? translatePlatformImage(visionProvider, doc, image, { signal: localAbort.signal })
              : translateImage(visionProvider, doc, image, {
                  signal: localAbort.signal,
                  fetchImageBytes: true,
                }));
            imageTranslations.push(translated);
            if (
              translated?.regions?.length ||
              translated?.fallbackText ||
              translated?.fallbackRegions?.length
            ) {
              await sendToPage(
                {
                  type: 'deep-research:apply-image-translations',
                  documentUrl: bounded.url,
                  translations: [translated],
                },
                tabId,
              );
            }
          } catch (error) {
            if ([401, 403, 404, 429].includes((error as any)?.status)) throw error;
            imageTranslations.push({
              ...image,
              regions: [],
              confidence: 0,
              note: error instanceof Error ? error.message : t('图片翻译失败'),
            });
          }
          processedImageIds = mergeProcessedIds(processedImageIds, [image.id]);
        }

        const currentFailures: FailedTranslationItem[] = [
          ...translations
            .filter((item) => item?.error)
            .map((item) => ({ id: String(item.id), kind: 'text' as const, error: String(item.error) })),
          ...imageTranslations
            .filter(
              (item) =>
                !item?.regions?.length &&
                !item?.fallbackText &&
                !item?.noText &&
                !item?.keptOriginal,
            )
            .map((item) => ({
              id: String(item.id),
              kind: 'image' as const,
              error: String(item?.note || t('图片翻译失败')),
            })),
        ];
        const resolvedIds = [
          ...translations.filter((item) => item?.text).map((item) => item.id),
          ...imageTranslations
            .filter(
              (item) =>
                item?.regions?.length ||
                item?.fallbackText ||
                item?.noText ||
                item?.keptOriginal,
            )
            .map((item) => item.id),
        ].filter(Boolean);
        const failures: FailedTranslationItem[] = mergeTranslationFailures(
          reconciledFailures,
          currentFailures,
          resolvedIds,
          bounded,
        );
        const finalStatus: TranslationProgressState['status'] = failures.length
          ? 'completed_with_errors'
          : 'completed';
        const terminalTextDone = Math.max(Number(persisted?.textDone) || 0, processedTextIds.length);
        const terminalImageDone = Math.max(
          Number(persisted?.imageDone) || 0,
          processedImageIds.length,
        );

        if (typeof readerStore.saveJob === 'function') {
          await readerStore
            .saveJob({
              ...(persisted || {}),
              id: jobId,
              documentUrl: bounded.url,
              title: bounded.title,
              mode,
              contentHash: bounded.contentHash || bounded.version || null,
              targetLanguage: resolvedLang,
              status: finalStatus,
              textDone: terminalTextDone,
              textTotal,
              imageDone: terminalImageDone,
              imageTotal,
              processedTextIds,
              processedImageIds,
              failedItems: failures,
              workerManaged: false,
              recoveryRequired: false,
              updatedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }

        const terminalProgress: TranslationProgressState = {
          jobId,
          status: finalStatus,
          textDone: terminalTextDone,
          textTotal,
          imageDone: terminalImageDone,
          imageTotal,
          targetLanguage: resolvedLang,
          failedItems: failures,
        };
        translationProgressRef.current = terminalProgress;
        setTranslationProgress(terminalProgress);
        showToast(
          failures.length ? t('翻译未完成，可重试') : t('全文翻译完成。'),
          failures.length ? 'warning' : 'success',
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : t('全文翻译失败');
        const failedProgress: TranslationProgressState = {
          jobId,
          status: 'failed',
          textDone: Number(persisted?.textDone) || 0,
          textTotal,
          imageDone: Number(persisted?.imageDone) || 0,
          imageTotal,
          targetLanguage: resolvedLang,
          failedItems: reconciledFailures,
          error: message,
        };
        translationProgressRef.current = failedProgress;
        setTranslationProgress(failedProgress);
        showToast(message, 'error');
      }
    },
    [capabilities.canConnectPlatform, sendToPage, showToast],
  );
  const dispatchTranslationStartRef = useRef(dispatchTranslationStart);
  dispatchTranslationStartRef.current = dispatchTranslationStart;

  // Runtime message listener (background <-> content <-> panel)
  useEffect(() => {
    const chrome = getChrome();
    if (!chrome?.runtime?.onMessage?.addListener) return;

    const handleMessage = (message: any) => {
      if (!message || typeof message.type !== 'string') return;
      if (
        boundWindowIdRef.current !== null &&
        Number.isInteger(message.windowId) &&
        message.windowId !== boundWindowIdRef.current
      ) {
        return;
      }
      const tabScopedTypes = new Set([
        'deep-research:page-activation-needed',
        'deep-research:page-context',
        'deep-research:full-document',
        'deep-research:selection',
        'deep-research:selection-action',
        'deep-research:quick-promote',
        'deep-research:quick-saved',
        'deep-research:image-action',
        'deep-research:page-action',
      ]);
      const expectedTabId = pinnedTabIdRef.current ?? activeTabIdRef.current;
      if (
        tabScopedTypes.has(message.type) &&
        expectedTabId !== null &&
        Number.isInteger(message.tabId) &&
        message.tabId !== expectedTabId
      ) {
        return;
      }

      if (message.type === 'deep-research:page-activation-needed') {
        const isExtUi =
          typeof message.url === 'string' &&
          /^(chrome-extension|moz-extension):\/\//iu.test(message.url) &&
          !/\/demo\.html(?:[?#]|$)/iu.test(message.url);
        if (Number.isInteger(message.tabId) && !isExtUi && pinnedTabIdRef.current === null) {
          activeTabIdRef.current = message.tabId;
        }
        setActivationNeeded({
          tabId: Number.isInteger(message.tabId) ? message.tabId : null,
          windowId: Number.isInteger(message.windowId) ? message.windowId : null,
          url: typeof message.url === 'string' ? message.url : '',
          reason:
            message.reason === 'unsupported' || message.reason === 'unknown' ? message.reason : 'permission',
        });
        return;
      }

      if (message.type === 'deep-research:clear-page') {
        if (pinnedTabIdRef.current !== null) return;
        answerDetachRef.current?.abort();
        answerDetachRef.current = null;
        pendingTranslationRef.current = null;
        pendingPageActionRef.current = null;
        activeJobIdRef.current = null;
        pageContextRef.current = null;
        selectionContextRef.current = null;
        imageContextRef.current = null;
        activeAnswerTaskRef.current = null;
        translationProgressRef.current = null;
        setPageContext(null);
        setSelectionContext(null);
        setImageContext(null);
        setActivationNeeded(null);
        setTurns([]);
        setPageBrief(null);
        setSessionStale(false);
        setActiveAnswerTask(null);
        setTranslationProgress(null);
        setTranslationModeState('off');
        return;
      }

      if (message.type === 'deep-research:page-context' && message.context) {
        if (Number.isInteger(message.tabId)) activeTabIdRef.current = message.tabId;
        setActivationNeeded(null);
        const nextCtx = message.context as PageContextData;
        const prevUrl = pageContextRef.current?.url;
        const prevHash = pageContextRef.current?.contentHash;
        const prevBody = pageContextRef.current?.body;
        const prevBlockCount = pageContextRef.current?.blockCount;
        const urlChanged = Boolean(prevUrl && prevUrl !== nextCtx.url);
        const contentChanged =
          (Boolean(prevHash) && Boolean(nextCtx.contentHash) && prevHash !== nextCtx.contentHash) ||
          (Boolean(prevBody) && Boolean(nextCtx.body) && prevBody !== nextCtx.body) ||
          (typeof prevBlockCount === 'number' &&
            typeof nextCtx.blockCount === 'number' &&
            prevBlockCount !== nextCtx.blockCount);
        const hashChangedOnActiveTranslation =
          !urlChanged &&
          contentChanged &&
          translationModeRef.current !== 'off' &&
          translationProgressRef.current?.status !== 'paused';
        pageContextRef.current = nextCtx;
        setPageContext(nextCtx);
        if (urlChanged) {
          autoTranslatedUrlRef.current = null;
          setSessionStale(false);
          answerDetachRef.current?.abort();
          answerDetachRef.current = null;
          activeAnswerTaskRef.current = null;
          setActiveAnswerTask(null);
          selectionContextRef.current = null;
          imageContextRef.current = null;
          translationProgressRef.current = null;
          activeJobIdRef.current = null;
          pendingTranslationRef.current = null;
          turnsRef.current = [];
          setTurns([]);
          setSelectionContext(null);
          setImageContext(null);
          setTranslationProgress(null);
          setTranslationModeState('off');
        }
        void hydratePageSession(nextCtx);
        if (pendingPageActionRef.current) {
          const queuedAction = pendingPageActionRef.current;
          pendingPageActionRef.current = null;
          void handlePageActionRef.current?.(queuedAction);
        } else if (hashChangedOnActiveTranslation) {
          const activeMode = translationModeRef.current;
          const jobId = activeJobIdRef.current || safeRandomId('translation');
          activeJobIdRef.current = jobId;
          if (nextCtx.full === true) {
            pendingTranslationRef.current = null;
            void dispatchTranslationStartRef.current?.(
              nextCtx,
              activeMode,
              jobId,
              targetLanguageRef.current,
              false,
            );
          } else {
            pendingTranslationRef.current = {
              mode: activeMode,
              jobId,
              targetLanguage: targetLanguageRef.current,
              reapply: false,
            };
            void sendToPage({ type: 'deep-research:request-full-document' });
          }
        } else if (
          siteRuleFor(nextCtx.url, siteRulesRef.current).mode === 'always' &&
          autoTranslatedUrlRef.current !== nextCtx.url &&
          modelReadyRef.current &&
          translationModeRef.current === 'off'
        ) {
          autoTranslatedUrlRef.current = nextCtx.url;
          void setTranslationModeRef.current?.(translationLayoutRef.current);
        }
        return;
      }

      if (message.type === 'deep-research:full-document' && message.context) {
        if (Number.isInteger(message.tabId)) activeTabIdRef.current = message.tabId;
        const fullCtx: PageContextData = { ...(message.context as PageContextData), full: true };
        pageContextRef.current = fullCtx;
        setPageContext(fullCtx);
        if (pendingTranslationRef.current) {
          const pending = pendingTranslationRef.current;
          pendingTranslationRef.current = null;
          void dispatchTranslationStart(
            fullCtx,
            pending.mode,
            pending.jobId,
            pending.targetLanguage,
            Boolean(pending.reapply),
          );
        }
        return;
      }

      if (message.type === 'deep-research:selection' && message.context) {
        imageContextRef.current = null;
        selectionContextRef.current = message.context as SelectionContextData;
        setImageContext(null);
        setSelectionContext(message.context as SelectionContextData);
        return;
      }

      if (message.type === 'deep-research:selection-action' || message.type === 'deep-research:quick-promote') {
        void chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
        const normalizedActionMsg = {
          ...message,
          action: message.type === 'deep-research:quick-promote' ? 'ask' : message.action,
        };
        if (!hydratedRef.current) {
          pendingColdSelectionActionsRef.current.push(normalizedActionMsg);
          return;
        }
        void handleSelectionActionRef.current?.(normalizedActionMsg);
        return;
      }

      if (message.type === 'deep-research:anchor-resolved') {
        showToast(t('已回到原文证据。'), 'success');
        return;
      }

      if (message.type === 'deep-research:anchor-unresolved') {
        if (activeAnswerTaskRef.current || toastRef.current?.tone === 'error') {
          return;
        }
        showToast(String(message.reason || t('原文已变化，无法准确定位')), 'warning');
        return;
      }

      if (message.type === 'deep-research:quick-saved') {
        const radarSummaryId =
          pageBriefRef.current?.radar?.summaryId ||
          message.saved?.radarSummaryId ||
          message.context?.radarSummaryId ||
          message.context?.entrySummaryId ||
          pageContextRef.current?.radarSummaryId ||
          pageContextRef.current?.entrySummaryId ||
          undefined;
        const documentVersion =
          message.saved?.documentVersion ??
          message.saved?.document?.version ??
          message.context?.contentHash ??
          pageContextRef.current?.contentHash ??
          null;
        if (message.saved) {
          const needsRemoteSync =
            syncPrefsRef.current.remoteKnowledgeSync &&
            capabilities.remoteKnowledgeSync &&
            account.connected &&
            !message.saved.platformResearchId;
          if (needsRemoteSync) {
            const url = message.saved.url || message.context?.url || pageContextRef.current?.url || '';
            const quote = message.saved.quote || message.context?.selection?.quote || '';
            if (url && quote) {
              void getKnowledgeBackend()
                .saveKnowledge({
                  id: String(message.saved.id),
                  url,
                  title: message.saved.title || message.context?.title || pageContextRef.current?.title || url,
                  quote,
                  note: message.saved.note ?? '',
                  tags: Array.isArray(message.saved.tags) ? message.saved.tags : [],
                  ...(message.saved.anchor ? { anchor: message.saved.anchor } : {}),
                  documentVersion,
                  highlight: true,
                  ...(radarSummaryId ? { radarSummaryId: String(radarSummaryId) } : {}),
                  ...(message.saved.aiAnswer
                    ? { aiAnswer: String(message.saved.aiAnswer) }
                    : message.quickResult?.answer
                      ? { aiAnswer: String(message.quickResult.answer) }
                      : {}),
                })
                .then(() => reloadLibrary())
                .then(() => showToast(t('已高亮并保存到知识库'), 'success'))
                .catch(() => {});
              return;
            }
          }
          void reloadLibrary();
          showToast(t('已高亮并保存到知识库'), 'success');
        } else if (message.context?.selection?.quote) {
          const sel = message.context.selection;
          const url = message.context.url || pageContextRef.current?.url || '';
          if (url) {
            void getKnowledgeBackend()
              .saveKnowledge({
                url,
                title: message.context.title || pageContextRef.current?.title || url,
                quote: sel.quote,
                anchor: sel,
                documentVersion,
                highlight: true,
                ...(radarSummaryId ? { radarSummaryId: String(radarSummaryId) } : {}),
                ...(message.quickResult?.answer
                  ? { aiAnswer: String(message.quickResult.answer) }
                  : {}),
              })
              .then(() => reloadLibrary())
              .then(() => showToast(t('已高亮并保存到知识库'), 'success'))
              .catch(() => {});
          }
        }
        return;
      }

      if (message.type === 'deep-research:page-action') {
        void chrome.storage?.session?.remove?.('readerPendingPageAction').catch(() => {});
        if (typeof message.action === 'string' && message.action) {
          void handlePageActionRef.current?.(message.action);
        }
        return;
      }

      if (message.type === 'deep-research:image-action' && message.image) {
        const nextImg: ImageContextData = {
          ...(pageContextRef.current || {}),
          image: message.image,
          restored: false,
        };
        selectionContextRef.current = null;
        imageContextRef.current = nextImg;
        setSelectionContext(null);
        setImageContext(nextImg);
        setActiveTab('study');
        return;
      }

      if (message.type === 'deep-research:connection-state') {
        void backend.getAccount().then(setAccount).catch(() => {});
        if (message.connected && pageContextRef.current) {
          void hydratePageSession(pageContextRef.current);
          void reloadLibrary();
        }
        if (!message.connected && message.status) {
          showToast(String(message.status), 'info');
        }
        return;
      }

      if (message.type === 'deep-research:translation-progress') {
        const p = message.progress || {};
        if (activeJobIdRef.current && message.jobId && message.jobId !== activeJobIdRef.current) return;
        const nextProgress: TranslationProgressState = {
          jobId: message.jobId || activeJobIdRef.current || '',
          status: p.status || 'running',
          textDone: Number(p.textDone) || 0,
          textTotal: Number(p.textTotal) || 0,
          imageDone: Number(p.imageDone) || 0,
          imageTotal: Number(p.imageTotal) || 0,
          targetLanguage: p.targetLanguage,
          failedItems: Array.isArray(p.failedItems) ? p.failedItems : [],
          error: p.error,
        };
        translationProgressRef.current = nextProgress;
        setTranslationProgress(nextProgress);
        return;
      }

      if (message.type === 'deep-research:translation-complete') {
        const job = message.job || {};
        if (activeJobIdRef.current && message.jobId && message.jobId !== activeJobIdRef.current) return;
        const isPausedEcho = Boolean(
          message.cancelled &&
            pausingJobIdRef.current &&
            (!message.jobId || message.jobId === pausingJobIdRef.current),
        );
        if (isPausedEcho) {
          pausingJobIdRef.current = null;
        }
        const failedItems = Array.isArray(message.failures)
          ? message.failures
          : Array.isArray(job.failedItems)
            ? job.failedItems
            : [];
        const resolvedStatus: TranslationProgressState['status'] = isPausedEcho
          ? 'paused'
          : message.cancelled
            ? 'cancelled'
            : failedItems.length > 0
              ? 'completed_with_errors'
              : job.status || 'completed';
        const prevProgress = translationProgressRef.current;
        const nextProgress: TranslationProgressState = {
          jobId: message.jobId || activeJobIdRef.current || '',
          status: resolvedStatus,
          textDone: isPausedEcho ? Number(prevProgress?.textDone ?? job.textDone) || 0 : Number(job.textDone) || 0,
          textTotal: isPausedEcho ? Number(prevProgress?.textTotal ?? job.textTotal) || 0 : Number(job.textTotal) || 0,
          imageDone: isPausedEcho ? Number(prevProgress?.imageDone ?? job.imageDone) || 0 : Number(job.imageDone) || 0,
          imageTotal: isPausedEcho ? Number(prevProgress?.imageTotal ?? job.imageTotal) || 0 : Number(job.imageTotal) || 0,
          targetLanguage: job.targetLanguage ?? prevProgress?.targetLanguage,
          failedItems,
          error: job.error,
        };
        translationProgressRef.current = nextProgress;
        setTranslationProgress(nextProgress);
        if (!message.cancelled && !isPausedEcho) {
          if (resolvedStatus === 'completed') {
            showToast(t('全文翻译完成。'), 'success');
          } else if (resolvedStatus === 'completed_with_errors') {
            showToast(t('翻译未完成，可重试'), 'warning');
          } else if (resolvedStatus === 'failed') {
            showToast(String(job.error || t('全文翻译失败')), 'error');
          }
        }
        return;
      }

      if (message.type === 'deep-research:translations-restored') {
        activeJobIdRef.current = null;
        translationModeRef.current = 'off';
        translationProgressRef.current = null;
        setTranslationModeState('off');
        setTranslationProgress(null);
      }
    };

    chrome.runtime.onMessage.addListener(handleMessage);
    const isIgnoredTabUrl = (url?: string | null) =>
      typeof url === 'string' &&
      /^(chrome-extension|moz-extension):\/\//iu.test(url) &&
      !/\/demo\.html(?:[?#]|$)/iu.test(url);
    const onTabActivated = (info: { tabId: number; windowId?: number }) => {
      if (pinnedTabIdRef.current !== null) return;
      if (
        boundWindowIdRef.current !== null &&
        Number.isInteger(info?.windowId) &&
        info.windowId !== boundWindowIdRef.current
      ) {
        return;
      }
      if (!Number.isInteger(info?.tabId)) return;
      if (chrome?.tabs?.get) {
        void chrome.tabs
          .get(info.tabId)
          .then((tab: any) => {
            if (pinnedTabIdRef.current !== null) return;
            if (!isIgnoredTabUrl(tab?.url)) activeTabIdRef.current = info.tabId;
          })
          .catch(() => {});
      } else {
        activeTabIdRef.current = info.tabId;
      }
    };
    const onTabUpdated = (tabId: number, _changeInfo: unknown, tab?: { active?: boolean; windowId?: number; url?: string }) => {
      if (pinnedTabIdRef.current !== null) return;
      if (!tab?.active) return;
      if (isIgnoredTabUrl(tab.url)) return;
      if (
        boundWindowIdRef.current !== null &&
        Number.isInteger(tab.windowId) &&
        tab.windowId !== boundWindowIdRef.current
      ) {
        return;
      }
      if (Number.isInteger(tabId)) activeTabIdRef.current = tabId;
    };
    chrome.tabs?.onActivated?.addListener?.(onTabActivated);
    chrome.tabs?.onUpdated?.addListener?.(onTabUpdated);

    return () => {
      chrome.runtime.onMessage.removeListener(handleMessage);
      chrome.tabs?.onActivated?.removeListener?.(onTabActivated);
      chrome.tabs?.onUpdated?.removeListener?.(onTabUpdated);
    };
  }, [account.connected, backend, capabilities.remoteKnowledgeSync, dispatchTranslationStart, getKnowledgeBackend, hydratePageSession, reloadLibrary, showToast]);

  const handlePageActionRef = useRef<((action: string) => Promise<void>) | null>(null);
  const handleSelectionActionRef = useRef<((message: any) => Promise<void>) | null>(null);

  const setWebSearch = useCallback((next: boolean) => {
    webSearchRef.current = next;
    setWebSearchState(next);
    void readerStore.setSetting('webSearch', next).catch(() => {});
  }, []);

  const setUseKb = useCallback((next: boolean) => {
    useKbRef.current = next;
    setUseKbState(next);
  }, []);

  const setReasoningMode = useCallback(async (mode: ReasoningMode | string) => {
    const normalized = normalizeReasoningMode(mode) as ReasoningMode;
    reasoningModeRef.current = normalized;
    setReasoningModeState(normalized);
    await readerStore.setSetting('answerReasoningMode', normalized).catch(() => {});
  }, []);

  const setProviderModel = useCallback(async (model: string) => {
    const trimmed = model.trim();
    if (!trimmed) return;
    setProvider((prev) => {
      if (!prev) return prev;
      const updated = { ...prev, model: trimmed };
      void saveProvider(updated).catch(() => {});
      return updated;
    });
  }, []);

  const setSchemePreference = useCallback(async (pref: ReaderColorSchemePreference) => {
    const normalized = normalizeColorSchemePreference(pref);
    setSchemePreferenceState(normalized);
    const chrome = getChrome();
    await chrome?.storage?.local?.set?.({ [READER_COLOR_SCHEME_KEY]: normalized }).catch(() => {});
  }, []);

  const setTypeScale = useCallback(async (scale: ReaderTypeScale) => {
    const normalized = normalizeTypeScale(scale);
    setTypeScaleState(normalized);
    const chrome = getChrome();
    await chrome?.storage?.local?.set?.({ [READER_TYPE_SCALE_KEY]: normalized }).catch(() => {});
  }, []);

  const setReadingMode = useCallback(
    async (mode: 'local' | 'platform') => {
      const nextMode = flavor === 'standalone' ? 'local' : mode;
      setReadingModeState(nextMode);
      await readerStore.setSetting('readingMode', nextMode).catch(() => {});
    },
    [flavor],
  );

  const setTranslationMode = useCallback(
    async (mode: TranslationMode) => {
      const chrome = getChrome();
      const prevMode = translationModeRef.current;
      translationModeRef.current = mode;
      setTranslationModeState(mode);

      if (mode === 'off') {
        pausingJobIdRef.current = null;
        pendingTranslationRef.current = null;
        const jobId = activeJobIdRef.current;
        activeJobIdRef.current = null;
        if (jobId) {
          await chrome?.runtime
            ?.sendMessage?.({ type: 'deep-research:translation-cancel', jobId })
            .catch(() => {});
        }
        await sendToPage({ type: 'deep-research:restore-translations' });
        translationProgressRef.current = null;
        setTranslationProgress(null);
        return;
      }

      const layout = normalizeTranslationLayout(mode);
      await chrome?.storage?.local?.set?.({ [TRANSLATION_LAYOUT_KEY]: layout }).catch(() => {});

      const ctx = pageContextRef.current;
      if (!ctx?.url) return;
      if (readingModeRef.current === 'platform' && capabilities.canConnectPlatform && !/^https?:\/\//iu.test(ctx.url.trim())) {
        translationModeRef.current = prevMode;
        setTranslationModeState(prevMode);
        showToast(t('示例文章仅支持独立模式；平台模式请打开普通网页后阅读。'), 'warning');
        return;
      }

      const currentProgress = translationProgressRef.current;
      const alreadyActiveOrDone =
        prevMode !== 'off' &&
        currentProgress &&
        ['queued', 'running', 'completed'].includes(currentProgress.status);
      if (alreadyActiveOrDone) return;

      const jobId = activeJobIdRef.current || safeRandomId('translation');
      activeJobIdRef.current = jobId;

      if (ctx.full === true) {
        await dispatchTranslationStart(ctx, mode, jobId);
      } else {
        pendingTranslationRef.current = { mode, jobId };
        await sendToPage({ type: 'deep-research:request-full-document' });
      }
    },
    [capabilities.canConnectPlatform, dispatchTranslationStart, sendToPage, showToast],
  );
  setTranslationModeRef.current = setTranslationMode;

  const setTargetLanguage = useCallback(
    async (language: string) => {
      const chrome = getChrome();
      const normalized = normalizeTranslationLanguage(language);
      targetLanguageRef.current = normalized;
      setTargetLanguageState(normalized);
      await readerStore.setSetting('translationLanguage', normalized).catch(() => {});

      const currentMode = translationModeRef.current;
      if (currentMode === 'off') return;

      const oldJobId = activeJobIdRef.current;
      activeJobIdRef.current = null;
      pendingTranslationRef.current = null;
      if (oldJobId) {
        await chrome?.runtime
          ?.sendMessage?.({ type: 'deep-research:translation-cancel', jobId: oldJobId })
          .catch(() => {});
      }
      await sendToPage({ type: 'deep-research:restore-translations', silent: true });

      const ctx = pageContextRef.current;
      if (!ctx?.url) return;
      if (readingModeRef.current === 'platform' && capabilities.canConnectPlatform && !/^https?:\/\//iu.test(ctx.url.trim())) {
        showToast(t('示例文章仅支持独立模式；平台模式请打开普通网页后阅读。'), 'warning');
        return;
      }

      const newJobId = safeRandomId('translation');
      activeJobIdRef.current = newJobId;
      if (ctx.full === true) {
        await dispatchTranslationStart(ctx, currentMode, newJobId, normalized);
      } else {
        pendingTranslationRef.current = { mode: currentMode, jobId: newJobId, targetLanguage: normalized };
        await sendToPage({ type: 'deep-research:request-full-document' });
      }
    },
    [capabilities.canConnectPlatform, dispatchTranslationStart, sendToPage, showToast],
  );

  const pauseTranslation = useCallback(async () => {
    const chrome = getChrome();
    const jobId = activeJobIdRef.current;
    if (jobId) {
      pausingJobIdRef.current = jobId;
      await chrome?.runtime?.sendMessage?.({ type: 'deep-research:translation-cancel', jobId }).catch(() => {});
    }
    setTranslationProgress((prev) => {
      const next = prev ? { ...prev, status: 'paused' as const } : null;
      translationProgressRef.current = next;
      return next;
    });
  }, []);

  const cancelTranslation = useCallback(async () => {
    await setTranslationMode('off');
  }, [setTranslationMode]);

  const retryTranslationItem = useCallback(
    async (_item: FailedTranslationItem) => {
      const ctx = pageContextRef.current;
      const currentMode = translationModeRef.current;
      if (!ctx?.url || currentMode === 'off') return;
      const jobId = activeJobIdRef.current || safeRandomId('translation');
      activeJobIdRef.current = jobId;
      if (ctx.full === true) {
        await dispatchTranslationStart(ctx, currentMode, jobId);
      } else {
        pendingTranslationRef.current = { mode: currentMode, jobId };
        await sendToPage({ type: 'deep-research:request-full-document' });
      }
    },
    [dispatchTranslationStart, sendToPage],
  );

  const stopAnswer = useCallback(() => {
    const chrome = getChrome();
    const taskId = activeAnswerTaskRef.current?.id;
    if (taskId) {
      void chrome?.runtime?.sendMessage?.({ type: 'deep-research:answer-cancel', id: taskId }).catch(() => {});
    }
    answerAbortRef.current?.abort();
    answerAbortRef.current = null;
    activeAnswerTaskRef.current = null;
    setActiveAnswerTask(null);
  }, []);

  const sendQuestion = useCallback(
    async (question: string, options: SendQuestionOptions = {}) => {
      if (activeAnswerTaskRef.current) {
        showToast(t('当前回答仍在继续。请等待完成或停止回答后再发起新问题。'), 'info');
        return;
      }
      const ctx = pageContextRef.current;
      if (!ctx?.url) {
        showToast(t('请先打开一篇网页后再提问。'), 'warning');
        return;
      }
      if (readingModeRef.current === 'platform' && capabilities.canConnectPlatform && !/^https?:\/\//iu.test(ctx.url.trim())) {
        showToast(t('示例文章仅支持独立模式；平台模式请打开普通网页后阅读。'), 'warning');
        return;
      }
      const activeSel = selectionContextRef.current;
      const activeImg = imageContextRef.current;
      const scope = options.scope ?? (activeSel ? 'selection' : activeImg ? 'image' : 'page');
      const intent = options.intent ?? 'ask';
      const trimmed = question.trim();
      const userMessage = trimmed || (intent === 'summary' ? t('全文总结') : t('解读当前内容'));
      const taskId = safeRandomId('answer');

      const controller = new AbortController();
      answerAbortRef.current = controller;

      const taskSnapshot: ActiveAnswerTask = {
        id: taskId,
        userMessage,
        statusText: t('正在读取文章内容…'),
        streamedText: '',
        scope,
        intent,
      };
      activeAnswerTaskRef.current = taskSnapshot;
      setActiveAnswerTask(taskSnapshot);

      const resolvedReplyLanguage = getUiLanguage();
      const resolvedTargetLanguage = resolveTranslationLanguage(
        targetLanguageRef.current,
        resolvedReplyLanguage,
      );
      const effectiveWebSearch = Boolean(options.webSearch ?? webSearchRef.current);
      const effectiveUseKb = capabilities.knowledgeAugmentedAsk
        ? Boolean(options.useKb ?? useKbRef.current)
        : false;
      const effectiveReasoning = normalizeReasoningMode(
        options.reasoningMode ?? reasoningModeRef.current,
      ) as ReasoningMode;
      const effectiveScopeLabel =
        options.scopeLabel ??
        (scope === 'selection' && activeSel
          ? t('选段 · {0}', activeSel.selection.quote.slice(0, 18))
          : scope === 'image' && activeImg
            ? t('图示')
            : undefined);
      let answerSucceeded = false;
      let completedLocalSession: any = null;
      try {
        await requestAnswerTask(
          {
            id: taskId,
            context: scope === 'selection' && activeSel ? { ...ctx, ...activeSel, scope } : { ...ctx, scope },
            question:
              trimmed ||
              (intent === 'summary'
                ? t('请总结这页的核心结论，给出清晰要点与引用。')
                : 'Explain this.'),
            history: turnsRef.current,
            userMessage,
            scope,
            ...(effectiveScopeLabel ? { scopeLabel: effectiveScopeLabel } : {}),
            intent,
            webSearch: effectiveWebSearch,
            useKb: effectiveUseKb,
            reasoningMode: effectiveReasoning,
            mode: readingModeRef.current === 'platform' && capabilities.canConnectPlatform ? 'platform' : 'standalone',
            platformUrl: platformOriginRef.current,
            language: resolvedReplyLanguage,
            replyLanguage:
              intent === 'translate'
                ? resolvedTargetLanguage
                : intent === 'ask' && trimmed
                  ? 'auto'
                  : resolvedReplyLanguage,
            image: scope === 'image' ? activeImg?.image ?? null : null,
            action: intent === 'explain' ? 'explain' : intent === 'translate' ? 'translate' : 'ask',
            maxTokens: intent === 'summary' ? 6000 : 5000,
          },
          {
            signal: controller.signal,
            onProgress: (done: number, total: number, phase: string) => {
              const statusText = formatAnswerProgressPhase(done, total, phase);
              setActiveAnswerTask((prev) =>
                prev ? { ...prev, statusText } : null,
              );
            },
            onDelta: (streamedText: string) => {
              setActiveAnswerTask((prev) =>
                prev ? { ...prev, statusText: t('正在生成回答…'), streamedText } : null,
              );
            },
          },
        );
        completedLocalSession = await getStoreReadingSession(
          ctx.url,
          ctx.contentHash || null,
        ).catch(() => null);
        if (
          completedLocalSession?.discussion &&
          pageContextRef.current?.url === ctx.url
        ) {
          const nextTurns = normalizeReadingTurns(completedLocalSession.discussion);
          turnsRef.current = nextTurns;
          setTurns(nextTurns);
        }
        answerSucceeded = true;
      } catch (error: any) {
        if (error?.name !== 'AbortError') {
          showToast(error instanceof Error ? error.message : t('回答未完成，请重试'), 'error');
        }
      } finally {
        if (answerAbortRef.current === controller) {
          answerAbortRef.current = null;
          activeAnswerTaskRef.current = null;
          setActiveAnswerTask(null);
        }
      }

      if (!answerSucceeded) return;
      if (
        readingModeRef.current === 'platform' &&
        capabilities.crossDeviceSession &&
        syncPrefsRef.current.crossDeviceSession
      ) {
        const syncedTurns = completedLocalSession?.discussion
          ? normalizeReadingTurns(completedLocalSession.discussion)
          : turnsRef.current;
        void backend
          .syncSession({
            id:
              completedLocalSession?.id ||
              `${readerStore.pageKey(ctx.url)}::${ctx.contentHash || 'latest'}`,
            url: ctx.url,
            title: completedLocalSession?.title || ctx.title || ctx.url,
            version: ctx.contentHash ?? completedLocalSession?.version ?? null,
            stale: Boolean(completedLocalSession?.stale),
            turns: syncedTurns,
            discussionScope: scope,
            selection: activeSel?.selection ?? completedLocalSession?.selection ?? null,
            radarSummaryId:
              pageBriefRef.current?.radar?.summaryId ||
              ctx.radarSummaryId ||
              ctx.entrySummaryId ||
              completedLocalSession?.radarSummaryId ||
              null,
            updatedAt: completedLocalSession?.updatedAt || new Date().toISOString(),
          })
          .catch(() => {});
      }
      void hydratePageSession(ctx);
      void reloadLibrary();
    },
    [
      readingMode,
      backend,
      capabilities.canConnectPlatform,
      capabilities.crossDeviceSession,
      platformOrigin,
      hydratePageSession,
      reloadLibrary,
      showToast,
    ],
  );

  const requestSummary = useCallback(async () => {
    setActiveTab('study');
    await sendQuestion('', { scope: 'page', intent: 'summary' });
  }, [sendQuestion]);

  handlePageActionRef.current = async (rawAction: string) => {
    const action = rawAction.trim();
    if (!action) return;
    if (!pageContextRef.current?.url) {
      pendingPageActionRef.current = action;
      void sendToPage({ type: 'deep-research:request-page' });
      return;
    }
    pendingPageActionRef.current = null;
    if (action === 'translate') {
      const currentMode = translationModeRef.current;
      await setTranslationMode(currentMode === 'off' ? 'stacked' : currentMode);
      return;
    }
    if (action === 'summary') {
      await requestSummary();
      return;
    }
    setActiveTab('study');
  };

  handleSelectionActionRef.current = async (message: any) => {
    if (!message) return;
    if (typeof message.actionId === 'string' && message.actionId) {
      if (consumedSelectionActionsRef.current.has(message.actionId)) return;
      consumedSelectionActionsRef.current.add(message.actionId);
    }
    if (message.context?.selection?.quote) {
      const selCtx = message.context as SelectionContextData;
      imageContextRef.current = null;
      selectionContextRef.current = selCtx;
      setImageContext(null);
      setSelectionContext(selCtx);
      if (!pageContextRef.current && selCtx.url) {
        const fallbackPage: PageContextData = {
          url: selCtx.url,
          title: selCtx.title,
          contentHash: selCtx.contentHash,
        };
        pageContextRef.current = fallbackPage;
        setPageContext(fallbackPage);
      }
    }
    setActiveTab('study');
    const action =
      message.type === 'deep-research:quick-promote'
        ? 'ask'
        : typeof message.action === 'string'
          ? message.action
          : 'ask';
    if (action === 'ask' && message.quickResult?.answer) {
      const quickAnswer = String(message.quickResult.answer).trim();
      if (quickAnswer) {
        const quote = String(message.context?.selection?.quote || '').trim();
        const scopeLabel = quote ? t('选段 · {0}', quote.slice(0, 18)) : undefined;
        const quickId = safeRandomId('quick');
        const userLabel =
          message.quickResult.action === 'translate' ? t('翻译选段') : t('速解选段');
        const userTurn: ReadingTurn = {
          id: `${quickId}:user`,
          role: 'user',
          content: userLabel,
          ...(scopeLabel ? { scopeLabel } : {}),
        };
        const assistantTurn: ReadingTurn = {
          id: `${quickId}:assistant`,
          role: 'assistant',
          content: quickAnswer,
          ...(scopeLabel ? { scopeLabel } : {}),
          structured: {
            answer: quickAnswer,
            evidence: Array.isArray(message.quickResult.evidence)
              ? message.quickResult.evidence
              : [],
            limitations: [],
            warnings: Array.isArray(message.quickResult.warnings)
              ? message.quickResult.warnings
              : [],
          },
        };
        const nextTurns = [...turnsRef.current, userTurn, assistantTurn];
        turnsRef.current = nextTurns;
        setTurns(nextTurns);

        const pageUrl = message.context?.url || pageContextRef.current?.url || '';
        const pageTitle = message.context?.title || pageContextRef.current?.title || pageUrl;
        const docVersion = message.context?.contentHash ?? pageContextRef.current?.contentHash ?? null;
        if (pageUrl && typeof readerStore.saveSession === 'function') {
          try {
            const existing =
              typeof readerStore.getSession === 'function'
                ? await readerStore.getSession(pageUrl, docVersion).catch(() => null)
                : null;
            const existingTurns = normalizeReadingTurns(existing?.discussion);
            const mergedTurns = [...existingTurns];
            for (const turn of [userTurn, assistantTurn]) {
              if (!mergedTurns.some((item) => item.id === turn.id)) {
                mergedTurns.push(turn);
              }
            }
            await readerStore
              .saveSession({
                ...existing,
                url: pageUrl,
                title: existing?.title || pageTitle,
                version: docVersion,
                selection: message.context?.selection || existing?.selection || null,
                discussion: mergedTurns,
                discussionScope: 'selection',
                discussionIntent: 'ask',
                answer: quickAnswer,
                answerStructured: assistantTurn.structured,
              })
              .catch(() => null);
            if (syncPrefsRef.current.crossDeviceSession && capabilities.crossDeviceSession) {
              void backend
                .syncSession({
                  id: existing?.id || `${readerStore.pageKey(pageUrl)}::${docVersion || 'latest'}`,
                  url: pageUrl,
                  title: existing?.title || pageTitle,
                  version: docVersion,
                  stale: false,
                  turns: mergedTurns,
                  discussionScope: 'selection',
                  selection: message.context?.selection || existing?.selection || null,
                  radarSummaryId:
                    pageBriefRef.current?.radar?.summaryId ||
                    message.context?.radarSummaryId ||
                    message.context?.entrySummaryId ||
                    pageContextRef.current?.radarSummaryId ||
                    pageContextRef.current?.entrySummaryId ||
                    null,
                  updatedAt: new Date().toISOString(),
                })
                .catch(() => {});
            }
            await reloadLibrary();
          } catch {
            // Ignore IndexedDB unavailability in isolated environments.
          }
        }
      }
    }
    if (action === 'explain') {
      await sendQuestion('', { scope: 'selection', intent: 'explain' });
    } else if (action === 'ask' && !message.quickResult?.answer) {
      await sendQuestion('', { scope: 'selection', intent: 'explain' });
    } else if (action === 'summary') {
      await sendQuestion('', { scope: 'selection', intent: 'selection-summary' });
    } else if (action === 'translate') {
      if (message.surface === 'page' && message.context?.selection?.quote) {
        const chrome = getChrome();
        const resolvedLang = resolveTranslationLanguage(targetLanguageRef.current, getUiLanguage());
        const quickRes = await chrome?.runtime
          ?.sendMessage?.({
            type: 'deep-research:quick-selection-action',
            action: 'translate',
            context: message.context,
          })
          .catch(() => null);
        const translatedText = quickRes?.ok ? String(quickRes?.result?.text || quickRes?.result?.answer || '').trim() : '';
        if (translatedText) {
          const targetTabId =
            pinnedTabIdRef.current === null && Number.isInteger(message.tabId)
              ? message.tabId
              : undefined;
          await sendToPage(
            {
              type: 'deep-research:apply-translations',
              documentUrl: pageContextRef.current?.url || message.context.url,
              translations: [
                {
                  id: 'selection',
                  text: translatedText,
                  sourceText: String(message.context.selection.quote || ''),
                  targetLanguage: resolvedLang,
                },
              ],
            },
            targetTabId,
          );
        } else {
          showToast(quickRes?.error || t('翻译未完成，可重试'), 'error');
        }
      } else {
        await sendQuestion('', { scope: 'selection', intent: 'translate' });
      }
    } else if (action === 'save' && message.context?.selection?.quote) {
      const sel = message.context.selection;
      const url = message.context.url || pageContextRef.current?.url || '';
      if (url) {
        const radarSummaryId =
          pageBriefRef.current?.radar?.summaryId ||
          message.context?.radarSummaryId ||
          message.context?.entrySummaryId ||
          pageContextRef.current?.radarSummaryId ||
          pageContextRef.current?.entrySummaryId ||
          undefined;
        await getKnowledgeBackend()
          .saveKnowledge({
            url,
            title: message.context.title || pageContextRef.current?.title || url,
            quote: sel.quote,
            anchor: sel,
            documentVersion: message.context.contentHash ?? pageContextRef.current?.contentHash ?? null,
            highlight: true,
            ...(radarSummaryId ? { radarSummaryId: String(radarSummaryId) } : {}),
            ...(message.quickResult?.answer
              ? { aiAnswer: String(message.quickResult.answer) }
              : {}),
          })
          .catch(() => null);
        await reloadLibrary();
        showToast(t('已保存到知识库'), 'success');
      }
    }
  };

  const locateEvidence = useCallback(
    async (anchor?: SourceAnchor) => {
      await sendToPage(
        anchor?.quote
          ? { type: 'deep-research:focus-anchor', anchor }
          : { type: 'deep-research:focus-page' },
      );
    },
    [sendToPage],
  );

  const dismissOnboarding = useCallback(async () => {
    setOnboardingDismissed(true);
    setOnboardingOverride(false);
    await readerStore.setSetting('onboardingDismissed', true).catch(() => {});
  }, []);

  const reopenOnboarding = useCallback(async () => {
    setOnboardingDismissed(false);
    setOnboardingOverride(true);
    await readerStore.setSetting('onboardingDismissed', false).catch(() => {});
  }, []);

  const openDemoArticle = useCallback(async () => {
    const chrome = getChrome();
    if (!chrome?.runtime?.getURL || !chrome?.tabs?.create) {
      await dismissOnboarding();
      setActiveTab('study');
      return;
    }
    const url = chrome.runtime.getURL('demo.html');
    const tab = await chrome.tabs.create({ url, active: true }).catch(() => null);
    if (Number.isInteger(tab?.id)) {
      activeTabIdRef.current = tab.id;
      await requestBundledDemoContext(tab.id, {
        sendMessage: (tabId: number, message: unknown) => chrome.tabs.sendMessage(tabId, message),
      }).catch(() => false);
    }
    await dismissOnboarding();
    setActiveTab('study');
    showToast(t('示例文章已打开：可以点击翻译或直接提问。'), 'success');
  }, [dismissOnboarding, showToast]);

  const activateCurrentPage = useCallback(async () => {
    const chrome = getChrome();
    if (!chrome?.runtime?.sendMessage) return;

    if (activationNeeded?.reason === 'unsupported') {
      showToast(t('当前页面不支持阅读，请切换到公开文章、文档或 GitHub 页面。'), 'warning');
      return;
    }

    if (activationNeeded?.reason === 'permission' && activationNeeded.url && chrome.permissions?.request) {
      try {
        const origin = `${new URL(activationNeeded.url).origin}/*`;
        const granted = await chrome.permissions.request({ origins: [origin] });
        if (!granted) {
          showToast(t('没有获得当前站点权限；页面内容仍未读取。'), 'warning');
          return;
        }
      } catch {
        showToast(t('站点权限申请失败。'), 'error');
        return;
      }
    }

    let tabId = activationNeeded?.tabId ?? activeTabIdRef.current;
    if (!Number.isInteger(tabId) && chrome.tabs?.query) {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
      tabId = tab?.id ?? null;
    }
    if (!Number.isInteger(tabId)) {
      showToast(t('没有找到当前页面，请重新点击扩展按钮。'), 'warning');
      return;
    }
    activeTabIdRef.current = tabId;
    const result = await chrome.runtime
      .sendMessage({ type: 'deep-research:activate-current-page', tabId })
      .catch(() => null);
    if (!result?.ok) {
      showToast(result?.error || t('当前页面无法启用阅读。'), 'error');
    } else {
      setActivationNeeded(null);
    }
  }, [activationNeeded, showToast]);

  const connectPlatform = useCallback(
    async (origin?: string) => {
      if (!capabilities.canConnectPlatform) return;
      const chrome = getChrome();
      const targetOrigin = resolvePlatformOrigin(origin || platformOrigin);
      setPlatformOrigin(targetOrigin);
      await Promise.all([
        readerStore.setSetting('platformUrl', targetOrigin).catch(() => {}),
        chrome?.storage?.local?.set?.({ readerPlatformUrl: targetOrigin }).catch(() => {}),
      ]);
      await setReadingMode('platform');
      const result = await chrome?.runtime?.sendMessage?.({ type: 'deep-research:connect' }).catch(() => null);
      if (!result?.ok) {
        showToast(result?.message || t('无法打开平台授权页'), 'error');
      }
    },
    [capabilities.canConnectPlatform, platformOrigin, setReadingMode, showToast],
  );

  const disconnectPlatform = useCallback(async () => {
    const chrome = getChrome();
    await chrome?.runtime?.sendMessage?.({ type: 'deep-research:disconnect' }).catch(() => {});
    setAccount({ connected: false, origin: platformOrigin });
    await setReadingMode('local');
  }, [platformOrigin, setReadingMode]);

  const detectLocalServices = useCallback(async (): Promise<LocalModelFinding[]> => {
    const chrome = getChrome();
    setLocalModelDetection('loading');
    setLocalModelError('');
    try {
      if (chrome?.permissions?.request) {
        const granted = await chrome.permissions
          .request({ origins: ['http://127.0.0.1/*'] })
          .catch(() => false);
        if (!granted) {
          throw new Error(t('未允许访问本机服务，检测已取消'));
        }
      }
      const findings = (await detectLocalModels((baseUrl: string) =>
        discoverModels({ providerKind: 'custom', baseUrl, apiKey: '' }, { timeoutMs: 2_000 }),
      )) as LocalModelFinding[];
      setLocalModelFindings(findings);
      setLocalModelDetection(findings.length > 0 ? 'ready' : 'empty');
      return findings;
    } catch (error) {
      const msg = error instanceof Error ? error.message : t('没有检测到本机模型服务');
      setLocalModelFindings([]);
      setLocalModelDetection('error');
      setLocalModelError(msg);
      return [];
    }
  }, []);

  const saveProviderConfig = useCallback(
    async (input: Partial<ProviderConfig>): Promise<ProviderConfig> => {
      const chrome = getChrome();
      const preset =
        input.providerKind && Object.hasOwn(PROVIDER_PRESETS, input.providerKind)
          ? PROVIDER_PRESETS[input.providerKind as keyof typeof PROVIDER_PRESETS]
          : undefined;
      const normalizedBaseUrl = normalizeModelBaseUrl(
        input.baseUrl || preset?.baseUrl || '',
        input.providerKind || '',
      );
      if (chrome?.permissions?.request) {
        const origin = `${new URL(normalizedBaseUrl).origin}/*`;
        const granted = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
        if (!granted) {
          throw new Error(t('未允许访问这个服务，模型配置未保存'));
        }
      }
      const saved = (await saveProvider({ ...input, baseUrl: normalizedBaseUrl })) as ProviderConfig;
      setProvider(saved);
      await setReadingMode('local');
      setOnboardingOverride(false);
      setOnboardingDismissed(true);
      await readerStore.setSetting('onboardingDismissed', true).catch(() => {});
      return saved;
    },
    [setReadingMode],
  );

  const clearSelectionContext = useCallback(() => {
    selectionContextRef.current = null;
    setSelectionContext(null);
    void sendToPage({ type: 'deep-research:clear-native-selection' });
  }, [sendToPage]);

  const clearImageContext = useCallback(() => {
    imageContextRef.current = null;
    setImageContext(null);
  }, []);

  const updateKnowledgeNote = useCallback(
    async (insightId: string, note: string, tags?: string[]): Promise<KnowledgeRecord | null> => {
      let resolvedId = insightId;
      let resolvedRecord: KnowledgeRecord | null = null;
      if (insightId.startsWith('pending-')) {
        const turnId = insightId.slice('pending-'.length);
        const pending = pendingSavePromisesRef.current.get(turnId);
        if (pending) {
          resolvedRecord = await pending;
        }
        const turnAfter = turnsRef.current.find((item) => item.id === turnId);
        const candidateId = resolvedRecord?.id || turnAfter?.savedInsightId || '';
        if (!candidateId || candidateId.startsWith('pending-')) {
          return null;
        }
        resolvedId = candidateId;
      }

      const existing = notesRef.current.find((item) => item.id === resolvedId) ?? resolvedRecord;
      const matchingTurn = turnsRef.current.find((item) => item.savedInsightId === resolvedId);
      const ctx = pageContextRef.current;
      const url = existing?.url || ctx?.url || '';
      if (!url) return null;

      try {
        const saved = await getKnowledgeBackend().saveKnowledge({
          id: resolvedId,
          url,
          title: existing?.title || ctx?.title || url,
          quote:
            existing?.quote ||
            matchingTurn?.structured?.evidence?.[0]?.quote ||
            ctx?.title ||
            url,
          note: note.trim(),
          tags: tags ?? existing?.tags ?? [],
          ...(existing?.aiAnswer ? { aiAnswer: existing.aiAnswer } : {}),
          ...(existing?.anchor ? { anchor: existing.anchor } : {}),
          documentVersion: existing ? (existing.documentVersion ?? null) : (ctx?.contentHash ?? null),
        });
        setNotes((prev) => {
          const rest = prev.filter((item) => item.id !== saved.id);
          return [saved, ...rest];
        });
        showToast(t('笔记已更新'), 'success');
        return saved;
      } catch (error) {
        showToast(error instanceof Error ? error.message : t('更新失败，请重试。'), 'error');
        return null;
      }
    },
    [getKnowledgeBackend, showToast],
  );

  const saveTurnKnowledge = useCallback(
    async (
      turnId: string,
      overrides?: { note?: string; tags?: string[] },
    ): Promise<KnowledgeRecord | null> => {
      const existingInFlight = pendingSavePromisesRef.current.get(turnId);
      if (existingInFlight) {
        const saved = await existingInFlight;
        if (!saved) return null;
        if (overrides && (overrides.note !== undefined || overrides.tags !== undefined)) {
          return updateKnowledgeNote(
            saved.id,
            overrides.note ?? saved.note,
            overrides.tags ?? saved.tags,
          );
        }
        return saved;
      }

      const currentTurns = turnsRef.current;
      const turnIdx = currentTurns.findIndex((item) => item.id === turnId);
      const turn = turnIdx >= 0 ? currentTurns[turnIdx] : null;
      const ctx = pageContextRef.current;
      if (!turn || !ctx?.url) {
        showToast(t('当前没有可保存的回答。'), 'warning');
        return null;
      }

      let questionTitle = '';
      for (let i = turnIdx - 1; i >= 0; i -= 1) {
        const candidate = currentTurns[i];
        if (candidate?.role === 'user' && candidate.content.trim()) {
          questionTitle = candidate.content.trim();
          break;
        }
      }

      const answerText = readingAnswerText(turn.structured?.answer || turn.content);
      const firstEvidence = turn.structured?.evidence?.[0];
      const quote =
        firstEvidence?.quote ||
        selectionContextRef.current?.selection?.quote ||
        answerText.slice(0, 240) ||
        ctx.title ||
        ctx.url;
      const anchor = firstEvidence?.anchor || selectionContextRef.current?.selection;
      const prevSavedId = turn.savedInsightId ?? null;
      const optimisticId = prevSavedId || `pending-${turn.id}`;

      const nextOptimisticTurns = currentTurns.map((item) =>
        item.id === turnId ? { ...item, savedInsightId: optimisticId } : item,
      );
      turnsRef.current = nextOptimisticTurns;
      setTurns(nextOptimisticTurns);

      const savePromise = (async (): Promise<KnowledgeRecord | null> => {
        try {
          const saved = await getKnowledgeBackend().saveKnowledge({
            ...(prevSavedId && !prevSavedId.startsWith('pending-') ? { id: prevSavedId } : {}),
            url: ctx.url,
            title: (questionTitle || ctx.title || ctx.url).slice(0, 120),
            quote,
            note: overrides?.note ?? '',
            aiAnswer: answerText,
            tags: overrides?.tags ?? [],
            ...(anchor ? { anchor } : {}),
            documentVersion: ctx.contentHash ?? null,
            ...(pageBriefRef.current?.radar?.summaryId
              ? { radarSummaryId: pageBriefRef.current.radar.summaryId }
              : ctx.radarSummaryId || ctx.entrySummaryId
                ? { radarSummaryId: String(ctx.radarSummaryId || ctx.entrySummaryId) }
                : {}),
          });

          const finalizedTurns = turnsRef.current.map((item) =>
            item.id === turnId ? { ...item, savedInsightId: saved.id } : item,
          );
          turnsRef.current = finalizedTurns;
          setTurns(finalizedTurns);
          setNotes((prev) => {
            const rest = prev.filter((item) => item.id !== saved.id);
            return [saved, ...rest];
          });
          showToast(
            saved.source === 'synced' ? t('已存为知识卡并同步至研究库') : t('已保存到本地知识库'),
            'success',
          );
          return saved;
        } catch (error) {
          const reverted = turnsRef.current.map((item) =>
            item.id === turnId ? { ...item, savedInsightId: prevSavedId } : item,
          );
          turnsRef.current = reverted;
          setTurns(reverted);
          showToast(error instanceof Error ? error.message : t('保存失败，请重试。'), 'error');
          return null;
        } finally {
          pendingSavePromisesRef.current.delete(turnId);
        }
      })();

      pendingSavePromisesRef.current.set(turnId, savePromise);
      return savePromise;
    },
    [getKnowledgeBackend, showToast, updateKnowledgeNote],
  );

  const submitCurrentPageToRadar = useCallback(async () => {
    const ctx = pageContextRef.current;
    if (!ctx?.url || typeof backend.submitToRadar !== 'function') return null;
    try {
      const result = await backend.submitToRadar(ctx.url);
      showToast(t('已提交到技术雷达'), 'success');
      const brief = await backend.getPageBrief(ctx.url, ctx.radarSummaryId ?? ctx.entrySummaryId ?? null).catch(() => null);
      if (brief && pageContextRef.current?.url === ctx.url) {
        setPageBrief(brief);
      }
      return result;
    } catch (error) {
      showToast(error instanceof Error ? error.message : t('提交雷达失败'), 'warning');
      return null;
    }
  }, [backend, showToast]);

  const openPlatformUrl = useCallback(
    async (pathOrUrl: string) => {
      try {
        const base = resolvePlatformOrigin(account.origin || platformOrigin);
        const resolved = new URL(pathOrUrl, base);
        if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return;
        const chrome = getChrome();
        if (chrome?.tabs?.create) {
          await chrome.tabs.create({ url: resolved.toString(), active: true });
        } else if (typeof window !== 'undefined' && typeof window.open === 'function') {
          window.open(resolved.toString(), '_blank', 'noopener,noreferrer');
        }
      } catch {
        showToast(t('无法打开平台页面'), 'warning');
      }
    },
    [account.origin, platformOrigin, showToast],
  );

  const openDeepResearch = useCallback(
    async (options: OpenDeepResearchOptions = {}) => {
      if (!capabilities.launchDeepResearch) return;
      const base = resolvePlatformOrigin(account.origin || platformOrigin);
      const target = new URL('/ai-research', base);
      const ctx = pageContextRef.current;
      if (ctx?.url) target.searchParams.set('url', ctx.url);
      if (ctx?.title) target.searchParams.set('title', ctx.title);
      if (options.quote) target.searchParams.set('quote', options.quote.slice(0, 500));
      if (options.radarSummaryId) target.searchParams.set('radarSummaryId', options.radarSummaryId);
      if (options.prompt) target.searchParams.set('prompt', options.prompt.slice(0, 500));
      await openPlatformUrl(target.toString());
    },
    [capabilities.launchDeepResearch, account.origin, platformOrigin, openPlatformUrl],
  );

  const updateSyncPrefs = useCallback(
    async (patch: Partial<SyncPrefs>) => {
      const prevRemoteSync = syncPrefsRef.current.remoteKnowledgeSync;
      const next: SyncPrefs = {
        ...syncPrefsRef.current,
        ...patch,
      };
      syncPrefsRef.current = next;
      setSyncPrefs(next);
      await readerStore.setSetting('syncPrefs', next).catch(() => {});
      if (prevRemoteSync !== next.remoteKnowledgeSync) {
        await reloadLibrary();
      }
    },
    [reloadLibrary],
  );

  const setTranslationLayout = useCallback(async (layout: 'stacked' | 'replace') => {
    const normalized = normalizeTranslationLayout(layout);
    setTranslationLayoutState(normalized);
    const chrome = getChrome();
    await chrome?.storage?.local?.set?.({ [TRANSLATION_LAYOUT_KEY]: normalized }).catch(() => {});
    if (translationModeRef.current !== 'off') {
      setTranslationModeState(normalized);
    }
  }, []);

  const updateSiteRule = useCallback(async (host: string, mode: SiteRuleMode) => {
    setSiteRulesState((prev) => {
      const next = setSiteRule(prev, host, mode);
      const chrome = getChrome();
      void chrome?.storage?.local?.set?.({ [SITE_RULES_KEY]: next }).catch(() => {});
      return next;
    });
  }, []);

  const saveGlossaryText = useCallback(async (raw: string): Promise<number> => {
    const entries = parseGlossary(raw);
    const serialized = serializeGlossary(entries);
    setGlossaryTextState(serialized);
    await readerStore.setSetting('glossary', serialized).catch(() => {});
    showToast(t('术语表已保存（{0} 条）。', entries.length), 'success');
    return entries.length;
  }, [showToast]);

  const monthUsage = useMemo(() => {
    const today = usageDay() || new Date().toISOString().slice(0, 10);
    const [year, month] = today.split('-');
    const from = `${year}-${month}-01`;
    return {
      translation: usageSummary(usageData, { from, to: today, kind: 'translation' }),
      answer: usageSummary(usageData, { from, to: today, kind: 'answer' }),
    };
  }, [usageData]);

  const saveUsageConfig = useCallback(
    async (config: { translationModel: string; inputPerMillion: number; outputPerMillion: number }) => {
      const cleanModel = config.translationModel.trim();
      const nextPricing: UsagePricing = {
        inputPerMillion: Math.max(0, Number(config.inputPerMillion) || 0),
        outputPerMillion: Math.max(0, Number(config.outputPerMillion) || 0),
      };
      setTranslationModelState(cleanModel);
      setPricingState(nextPricing);
      await Promise.all([
        readerStore.setSetting('translationModel', cleanModel).catch(() => {}),
        readerStore.setSetting('pricing', nextPricing).catch(() => {}),
      ]);
      showToast(t('用量设置已保存。'), 'success');
    },
    [showToast],
  );

  const deleteKnowledge = useCallback(
    async (record: KnowledgeRecord): Promise<boolean> => {
      if (!record?.id) return false;
      try {
        await Promise.all([
          readerStore.deleteInsight(record.id).catch(() => {}),
          readerStore.deleteAnnotation(record.id).catch(() => {}),
        ]);
        deletedStackRef.current.push(record);
        setDeletedUndoCount(deletedStackRef.current.length);
        setNotes((prev) => prev.filter((item) => item.id !== record.id));
        const label = (record.title || record.note || record.quote || t('未命名摘录')).slice(0, 40);
        showToast(t('已删除“{0}”。关闭面板前可撤销。', label), 'info');
        return true;
      } catch {
        showToast(t('删除失败，请刷新后重试。'), 'error');
        return false;
      }
    },
    [showToast],
  );

  const undoDeleteKnowledge = useCallback(async (): Promise<KnowledgeRecord | null> => {
    const snapshot = deletedStackRef.current.pop();
    setDeletedUndoCount(deletedStackRef.current.length);
    if (!snapshot) return null;
    try {
      const restored = await getKnowledgeBackend().saveKnowledge({
        id: snapshot.id,
        url: snapshot.url,
        title: snapshot.title,
        quote: snapshot.quote,
        note: snapshot.note,
        ...(snapshot.aiAnswer ? { aiAnswer: snapshot.aiAnswer } : {}),
        tags: snapshot.tags,
        ...(snapshot.anchor ? { anchor: snapshot.anchor } : {}),
        documentVersion: snapshot.documentVersion ?? null,
      });
      setNotes((prev) => [restored, ...prev.filter((item) => item.id !== restored.id)]);
      showToast(t('收藏已恢复。'), 'success');
      return restored;
    } catch {
      deletedStackRef.current.push(snapshot);
      setDeletedUndoCount(deletedStackRef.current.length);
      showToast(t('恢复失败，请重试。'), 'error');
      return null;
    }
  }, [getKnowledgeBackend, showToast]);

  const updateLibraryTags = useCallback(
    async (op: { renameFrom?: string; renameTo?: string; remove?: string }): Promise<number> => {
      const changed = await readerStore.updateInsightTags(op).catch(() => 0);
      let stateChanged = 0;
      setNotes((prev) =>
        prev.map((item) => {
          const nextTags = editTags(item.tags, op);
          if (
            nextTags.length === item.tags.length &&
            nextTags.every((tag, idx) => tag === item.tags[idx])
          ) {
            return item;
          }
          stateChanged += 1;
          return { ...item, tags: nextTags };
        }),
      );
      return Math.max(changed, stateChanged);
    },
    [],
  );

  const resumeSession = useCallback(
    (session: SessionSummary) => {
      if (!session) return;
      const nextTurns = normalizeReadingTurns(session.turns);
      turnsRef.current = nextTurns;
      setTurns(nextTurns);

      const currentPage = pageContextRef.current;
      const samePage =
        Boolean(currentPage?.url && session.url) &&
        readerStore.pageKey(currentPage!.url) === readerStore.pageKey(session.url);

      if (!samePage && session.url) {
        const restoredPage: PageContextData = {
          url: session.url,
          title: session.title || session.url,
          ...(session.version ? { contentHash: session.version } : {}),
          ...(session.radarSummaryId ? { radarSummaryId: session.radarSummaryId } : {}),
        };
        pageContextRef.current = restoredPage;
        setPageContext(restoredPage);
      }

      if (session.discussionScope === 'selection' && session.selection?.quote) {
        const nextSelection: SelectionContextData = {
          url: session.url,
          title: session.title,
          ...(session.version ? { contentHash: session.version } : {}),
          selection: session.selection,
        };
        selectionContextRef.current = nextSelection;
        imageContextRef.current = null;
        setSelectionContext(nextSelection);
        setImageContext(null);
      } else {
        selectionContextRef.current = null;
        imageContextRef.current = null;
        setSelectionContext(null);
        setImageContext(null);
      }

      const stale = Boolean(
        session.stale ||
          (samePage &&
            currentPage?.contentHash &&
            session.version &&
            currentPage.contentHash !== session.version),
      );
      setSessionStale(stale);
      setActiveTab('study');

      if (samePage) {
        void sendToPage({
          type: 'deep-research:restore-progress',
          scrollY: session.scrollY ?? 0,
          scrollHeight: session.scrollHeight ?? 0,
          anchor: session.selection ?? null,
        });
      }
      showToast(t('已恢复阅读会话：{0}', session.title || session.url), 'success');
    },
    [sendToPage, showToast],
  );

  const askLibrary = useCallback(
    async (question: string): Promise<LibraryAnswerResult> => {
      const trimmed = question.trim();
      const connectedPlatformMode =
        readingMode === 'platform' && capabilities.canConnectPlatform && account.connected;
      const mode: 'local' | 'platform' = connectedPlatformMode ? 'platform' : 'local';

      if (!trimmed) {
        return {
          ok: false,
          answer: '',
          citations: [],
          warnings: [],
          evidenceCount: 0,
          mode,
          error: t('先输入一个具体问题，例如“我之前记过哪些关于背压的结论？”。'),
        };
      }

      const selection = selectLibraryEvidence(notesRef.current, trimmed);
      if (!selection.terms.length) {
        return {
          ok: false,
          answer: '',
          citations: [],
          warnings: [],
          evidenceCount: 0,
          mode,
          error: t('这个问题没有可用于检索的关键词，换一个具体主题试试。'),
        };
      }
      if (!selection.evidence.length) {
        return {
          ok: false,
          answer: '',
          citations: [],
          warnings: [],
          evidenceCount: 0,
          mode,
          error: t('收藏库里没有匹配“{0}”的条目，换更具体的关键词试试。', selection.terms.slice(0, 3).join('、')),
        };
      }

      const messages = buildLibraryAnswerMessages(trimmed, selection.evidence);

      if (connectedPlatformMode) {
        try {
          const platformResult = (await requestPlatformAnswer(
            {
              url: platformOrigin || DEFAULT_WEB_APP_URL,
              title: t('知识库问答'),
              body: messages[1]?.content ?? '',
            },
            `${messages[0]?.content ?? ''}\n\n${trimmed}`,
            'page',
            {
              platformUrl: platformOrigin || DEFAULT_WEB_APP_URL,
              history: [],
              language: getUiLanguage(),
              replyLanguage: 'auto',
            },
          )) as { answer?: unknown } | null;
          const rawAnswer = String(platformResult?.answer || '');
          const parsed = parseLibraryAnswer(rawAnswer, selection.evidence);
          const citations: LibraryCitation[] =
            parsed.citations.length > 0
              ? parsed.citations
              : selection.evidence
                  .filter((_, idx) => rawAnswer.includes(`[${idx + 1}]`))
                  .map((item, idx) => ({
                    number: idx + 1,
                    id: item.id,
                    title: item.title,
                    url: item.url,
                    quote: item.quote,
                  }));
          return {
            ok: true,
            answer: parsed.answer || rawAnswer,
            citations,
            warnings: parsed.warnings,
            evidenceCount: selection.evidence.length,
            mode: 'platform',
          };
        } catch (error) {
          return {
            ok: false,
            answer: '',
            citations: [],
            warnings: [],
            evidenceCount: selection.evidence.length,
            mode: 'platform',
            error: error instanceof Error ? error.message : t('知识库问答失败，请稍后重试。'),
          };
        }
      }

      if (!providerReady(provider)) {
        return {
          ok: false,
          answer: '',
          citations: [],
          warnings: [],
          evidenceCount: selection.evidence.length,
          mode: 'local',
          error: t('请先在设置中配置阅读模型后再向知识库提问。'),
        };
      }

      try {
        const payload = await requestChat(provider, messages, {
          temperature: 0.2,
          maxTokens: 1_200,
          reasoningMode: reasoningModeRef.current,
        });
        const parsed = parseLibraryAnswer(messageText(payload), selection.evidence);
        const chrome = getChrome();
        void chrome?.runtime
          ?.sendMessage?.({
            type: 'deep-research:record-usage',
            event: {
              day: usageDay(),
              kind: 'answer',
              requests: 1,
              chars:
                trimmed.length +
                selection.evidence.reduce(
                  (sum, item) => sum + String(item.quote || '').length + String(item.note || '').length,
                  0,
                ),
            },
          })
          .catch(() => {});
        return {
          ok: true,
          answer: parsed.answer,
          citations: parsed.citations,
          warnings: parsed.warnings,
          evidenceCount: selection.evidence.length,
          mode: 'local',
        };
      } catch (error) {
        return {
          ok: false,
          answer: '',
          citations: [],
          warnings: [],
          evidenceCount: selection.evidence.length,
          mode: 'local',
          error: error instanceof Error ? error.message : t('收藏问答失败，请稍后重试。'),
        };
      }
    },
    [readingMode, capabilities.canConnectPlatform, account.connected, platformOrigin, provider],
  );

  const copyTextSafe = useCallback(async (text: string): Promise<boolean> => {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // Fallback below
    }
    if (typeof document !== 'undefined') {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;top:-1000px;left:-1000px;';
      document.body?.appendChild(area);
      area.select?.();
      const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
      area.remove();
      return ok;
    }
    return false;
  }, []);

  const triggerDownload = useCallback((content: string, filename: string, mimeType: string) => {
    if (typeof document === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return;
    if (typeof URL.createObjectURL !== 'function') return;
    const blob = new Blob([content], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body?.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL?.(objectUrl);
  }, []);

  const exportLibraryNotes = useCallback(
    async (
      format: LibraryExportFormat,
      itemsOverride?: KnowledgeRecord[],
    ): Promise<{ ok: boolean; count: number }> => {
      const source = itemsOverride ?? notesRef.current;
      const entries = source.map((record) => libraryItem('insight', record));
      if (!entries.length) {
        showToast(t('还没有收藏内容可以导出。'), 'warning');
        return { ok: false, count: 0 };
      }

      if (format === 'notion') {
        const copied = await copyTextSafe(exportNotion(entries, { title: t('Reader 收藏') }));
        if (copied) {
          showToast(t('已复制 {0} 条收藏，可直接粘贴到 Notion。', entries.length), 'success');
          return { ok: true, count: entries.length };
        }
        showToast(t('浏览器没有开放剪贴板权限，请手动选择内容复制。'), 'warning');
        return { ok: false, count: entries.length };
      }

      if (format === 'obsidian') {
        const files = exportObsidian(entries) as Record<string, string>;
        const names = Object.keys(files);
        for (const name of names) {
          triggerDownload(files[name] ?? '', name, 'text/markdown;charset=utf-8');
        }
        showToast(
          t('已导出 {0} 个页面到下载目录的 Reader 文件夹。', names.length),
          'success',
        );
        return { ok: true, count: names.length };
      }

      triggerDownload(
        libraryMarkdown(entries, { title: t('Reader 收藏') }),
        libraryFileName(),
        'text/markdown;charset=utf-8',
      );
      showToast(t('已导出 {0} 条收藏。', entries.length), 'success');
      return { ok: true, count: entries.length };
    },
    [copyTextSafe, showToast, triggerDownload],
  );

  const discoverProviderModels = useCallback(
    async (
      input: Partial<ProviderConfig>,
      options: { requestPermission?: boolean; signal?: AbortSignal } = {},
    ): Promise<Array<{ id: string; label: string }>> => {
      const chrome = getChrome();
      const preset =
        input.providerKind && Object.hasOwn(PROVIDER_PRESETS, input.providerKind)
          ? PROVIDER_PRESETS[input.providerKind as keyof typeof PROVIDER_PRESETS]
          : undefined;
      const candidate = validateModelConnection({
        ...input,
        baseUrl: input.baseUrl || preset?.baseUrl || '',
      });
      if (options.requestPermission !== false && chrome?.permissions?.request) {
        const origin = `${new URL(candidate.baseUrl).origin}/*`;
        const granted = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
        if (!granted) {
          throw new ModelConnectionError('PERMISSION', t('未允许访问这个服务，请再次点击并允许访问'));
        }
      }
      return (await discoverModels(candidate, { signal: options.signal })) as Array<{
        id: string;
        label: string;
      }>;
    },
    [],
  );

  const testProviderConnection = useCallback(
    async (
      input: Partial<ProviderConfig>,
      options: { signal?: AbortSignal } = {},
    ): Promise<{ latencyMs: number; model: string }> => {
      const chrome = getChrome();
      const preset =
        input.providerKind && Object.hasOwn(PROVIDER_PRESETS, input.providerKind)
          ? PROVIDER_PRESETS[input.providerKind as keyof typeof PROVIDER_PRESETS]
          : undefined;
      const candidate = validateModelConnection(
        {
          ...input,
          baseUrl: input.baseUrl || preset?.baseUrl || '',
        },
        { requireModel: true },
      );
      if (chrome?.permissions?.request) {
        const origin = `${new URL(candidate.baseUrl).origin}/*`;
        const granted = await chrome.permissions.request({ origins: [origin] }).catch(() => false);
        if (!granted) {
          throw new ModelConnectionError('PERMISSION', t('未允许访问这个服务，请重新测试并允许访问'));
        }
      }
      const started = Date.now();
      const controller = new AbortController();
      const onCallerAbort = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener('abort', onCallerAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), 8_000);
      try {
        const payload = await requestChat(
          candidate,
          [{ role: 'user', content: 'Reply with OK only. Do not reason.' }],
          { temperature: 0, maxTokens: 128, signal: controller.signal },
        );
        if (!payload?.choices?.[0]?.message?.content && !payload?.content?.length) {
          throw new ModelConnectionError(
            'EMPTY_REPLY',
            t('服务已响应，但短验证没有返回文本；可保存后试用，或选择其他聊天模型'),
          );
        }
        return { latencyMs: Date.now() - started, model: candidate.model };
      } finally {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onCallerAbort);
      }
    },
    [],
  );

  const exportAllData = useCallback(async (): Promise<Record<string, unknown>> => {
    const exported = (await readerStore.exportData()) as Record<string, unknown>;
    const stamp = new Date().toISOString().slice(0, 10);
    triggerDownload(
      JSON.stringify(exported, null, 2),
      `deep-research-reader-${stamp}.json`,
      'application/json;charset=utf-8',
    );
    showToast(t('阅读数据已导出（不含密钥）。'), 'success');
    return exported;
  }, [showToast, triggerDownload]);

  const importAllData = useCallback(
    async (payload: unknown): Promise<void> => {
      await readerStore.importData(payload);
      const [
        storedProvider,
        storedLang,
        storedReasoning,
        storedGlossary,
        storedSyncPrefs,
        storedTranslationModel,
        storedPricing,
      ] = await Promise.all([
        loadProvider().catch(() => null),
        getStoreSetting<string>('translationLanguage', 'interface').catch(() => 'interface'),
        getStoreSetting<string>('answerReasoningMode', 'auto').catch(() => 'auto'),
        getStoreSetting<string>('glossary', '').catch(() => ''),
        getStoreSetting<Partial<SyncPrefs> | null>('syncPrefs', null).catch(() => null),
        getStoreSetting<string>('translationModel', '').catch(() => ''),
        getStoreSetting<Partial<UsagePricing> | null>('pricing', null).catch(() => null),
      ]);
      if (storedProvider) setProvider(storedProvider as ProviderConfig);
      setTargetLanguageState(normalizeTranslationLanguage(storedLang));
      setReasoningModeState(normalizeReasoningMode(storedReasoning));
      setGlossaryTextState(
        typeof storedGlossary === 'string' && storedGlossary
          ? serializeGlossary(parseGlossary(storedGlossary))
          : '',
      );
      const nextSyncPrefs: SyncPrefs = {
        radarBrief: storedSyncPrefs?.radarBrief ?? true,
        crossDeviceSession: storedSyncPrefs?.crossDeviceSession ?? true,
        remoteKnowledgeSync: storedSyncPrefs?.remoteKnowledgeSync ?? true,
      };
      syncPrefsRef.current = nextSyncPrefs;
      setSyncPrefs(nextSyncPrefs);
      setTranslationModelState(typeof storedTranslationModel === 'string' ? storedTranslationModel.trim() : '');
      setPricingState({
        inputPerMillion: Math.max(0, Number(storedPricing?.inputPerMillion) || 0),
        outputPerMillion: Math.max(0, Number(storedPricing?.outputPerMillion) || 0),
      });
      await reloadLibrary();
      showToast(t('阅读数据已导入。'), 'success');
    },
    [reloadLibrary, showToast],
  );

  const clearTranslationCache = useCallback(async () => {
    await readerStore.clearCache();
    showToast(t('翻译缓存已清除。'), 'success');
  }, [showToast]);

  const clearLocalData = useCallback(async () => {
    const chrome = getChrome();
    await readerStore.clearAll();
    await chrome?.storage?.local
      ?.remove?.([
        'readerToken',
        'readerTokenOrigin',
        'readerPlatformUrl',
        SITE_RULES_KEY,
        USAGE_KEY,
      ])
      .catch(() => {});
    deletedStackRef.current = [];
    setDeletedUndoCount(0);
    setProvider(null);
    setNotes([]);
    setSessions([]);
    setTurns([]);
    setSiteRulesState({});
    setGlossaryTextState('');
    setUsageData({ days: {}, totals: {} });
    const defaultSyncPrefs: SyncPrefs = {
      radarBrief: true,
      crossDeviceSession: true,
      remoteKnowledgeSync: true,
    };
    syncPrefsRef.current = defaultSyncPrefs;
    setSyncPrefs(defaultSyncPrefs);
    setTranslationModelState('');
    setPricingState({ inputPerMillion: 0, outputPerMillion: 0 });
    webSearchRef.current = false;
    setWebSearchState(false);
    setAccount({ connected: false, origin: platformOrigin });
    setLocalResetCounter((prev) => prev + 1);
    await setReadingMode('local');
    showToast(t('本地阅读数据已清除。'), 'success');
  }, [platformOrigin, setReadingMode, showToast]);

  const value = useMemo<ReaderContextValue>(
    () => ({
      hydrated,
      activeTab,
      setActiveTab,
      onboardingOpen,
      flavor,
      backend,
      capabilities,
      account,
      readingMode,
      setReadingMode,
      provider,
      modelReady,
      scheme,
      schemePreference,
      setSchemePreference,
      typeScale,
      setTypeScale,
      translationMode,
      setTranslationMode,
      targetLanguage,
      setTargetLanguage,
      translationProgress,
      pauseTranslation,
      cancelTranslation,
      retryTranslationItem,
      pageContext,
      selectionContext,
      clearSelectionContext,
      imageContext,
      clearImageContext,
      activationNeeded,
      turns,
      activeAnswerTask,
      pageBrief,
      notes,
      sessions,
      toast,
      showToast,
      dismissToast,
      localModelFindings,
      localModelDetection,
      localModelError,
      webSearch,
      setWebSearch,
      useKb,
      setUseKb,
      reasoningMode,
      setReasoningMode,
      sessionStale,
      setProviderModel,
      detectLocalServices,
      saveProviderConfig,
      sendQuestion,
      stopAnswer,
      requestSummary,
      locateEvidence,
      saveTurnKnowledge,
      updateKnowledgeNote,
      submitCurrentPageToRadar,
      openDeepResearch,
      openPlatformUrl,
      openDemoArticle,
      activateCurrentPage,
      connectPlatform,
      disconnectPlatform,
      dismissOnboarding,
      reopenOnboarding,
      reloadLibrary,
      syncPrefs,
      updateSyncPrefs,
      translationLayout,
      setTranslationLayout,
      siteRules,
      updateSiteRule,
      glossaryText,
      saveGlossaryText,
      usageData,
      monthUsage,
      translationModel,
      pricing,
      saveUsageConfig,
      deletedUndoCount,
      deleteKnowledge,
      undoDeleteKnowledge,
      updateLibraryTags,
      resumeSession,
      askLibrary,
      exportLibraryNotes,
      discoverProviderModels,
      testProviderConnection,
      exportAllData,
      importAllData,
      clearTranslationCache,
      clearLocalData,
      localResetCounter,
    }),
    [
      hydrated,
      activeTab,
      onboardingOpen,
      flavor,
      backend,
      capabilities,
      account,
      readingMode,
      setReadingMode,
      provider,
      modelReady,
      scheme,
      schemePreference,
      setSchemePreference,
      typeScale,
      setTypeScale,
      translationMode,
      setTranslationMode,
      targetLanguage,
      setTargetLanguage,
      translationProgress,
      pauseTranslation,
      cancelTranslation,
      retryTranslationItem,
      pageContext,
      selectionContext,
      clearSelectionContext,
      imageContext,
      clearImageContext,
      activationNeeded,
      turns,
      activeAnswerTask,
      pageBrief,
      notes,
      sessions,
      toast,
      showToast,
      dismissToast,
      localModelFindings,
      localModelDetection,
      localModelError,
      webSearch,
      setWebSearch,
      useKb,
      setUseKb,
      reasoningMode,
      setReasoningMode,
      sessionStale,
      setProviderModel,
      detectLocalServices,
      saveProviderConfig,
      sendQuestion,
      stopAnswer,
      requestSummary,
      locateEvidence,
      saveTurnKnowledge,
      updateKnowledgeNote,
      submitCurrentPageToRadar,
      openDeepResearch,
      openPlatformUrl,
      openDemoArticle,
      activateCurrentPage,
      connectPlatform,
      disconnectPlatform,
      dismissOnboarding,
      reopenOnboarding,
      reloadLibrary,
      syncPrefs,
      updateSyncPrefs,
      translationLayout,
      setTranslationLayout,
      siteRules,
      updateSiteRule,
      glossaryText,
      saveGlossaryText,
      usageData,
      monthUsage,
      translationModel,
      pricing,
      saveUsageConfig,
      deletedUndoCount,
      deleteKnowledge,
      undoDeleteKnowledge,
      updateLibraryTags,
      resumeSession,
      askLibrary,
      exportLibraryNotes,
      discoverProviderModels,
      testProviderConnection,
      exportAllData,
      importAllData,
      clearTranslationCache,
      clearLocalData,
      localResetCounter,
    ],
  );

  return <ReaderContext.Provider value={value}>{children}</ReaderContext.Provider>;
}

export function useReader(): ReaderContextValue {
  const ctx = useContext(ReaderContext);
  if (!ctx) {
    throw new Error('useReader must be used inside <ReaderProvider>');
  }
  return ctx;
}
