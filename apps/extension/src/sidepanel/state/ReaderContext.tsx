import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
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
  boundTaskContext,
  discoverModels,
  loadProvider,
  providerReady,
  saveProvider,
} from '../../../reader-core.js';
import { normalizeModelBaseUrl } from '../../../model-connection.js';
import { detectLocalModels } from '../../../local-models.js';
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

export interface ToastState {
  id: number;
  message: string;
  tone: ToastTone;
}

export interface SendQuestionOptions {
  scope?: 'page' | 'selection' | 'image';
  intent?: string;
  webSearch?: boolean;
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
  detectLocalServices: () => Promise<LocalModelFinding[]>;
  saveProviderConfig: (input: Partial<ProviderConfig>) => Promise<ProviderConfig>;
  sendQuestion: (question: string, options?: SendQuestionOptions) => Promise<void>;
  stopAnswer: () => void;
  requestSummary: () => Promise<void>;
  locateEvidence: (anchor?: SourceAnchor) => Promise<void>;
  openDemoArticle: () => Promise<void>;
  activateCurrentPage: () => Promise<void>;
  connectPlatform: (origin?: string) => Promise<void>;
  disconnectPlatform: () => Promise<void>;
  dismissOnboarding: () => Promise<void>;
  reopenOnboarding: () => Promise<void>;
  reloadLibrary: () => Promise<void>;
}

const ReaderContext = createContext<ReaderContextValue | null>(null);

const DARK_QUERY = '(prefers-color-scheme: dark)';

const getStoreReadingSession = readerStore.getReadingSession as (
  url: string,
  version?: string | null,
) => Promise<any>;
const mergeStoreRemoteSession = readerStore.mergeRemoteSession as (
  remoteSession: any,
  currentVersion?: string | null,
) => Promise<any>;
const getStoreSetting = readerStore.getSetting as <T>(id: string, fallback?: T) => Promise<T>;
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

  const activeTabIdRef = useRef<number | null>(null);
  const boundWindowIdRef = useRef<number | null>(null);
  const answerAbortRef = useRef<AbortController | null>(null);
  const answerDetachRef = useRef<AbortController | null>(null);
  const pendingTranslationRef = useRef<{
    mode: TranslationMode;
    jobId: string;
    targetLanguage?: string;
  } | null>(null);
  const pendingPageActionRef = useRef<string | null>(null);
  const consumedSelectionActionsRef = useRef<Set<string>>(new Set());
  const activeJobIdRef = useRef<string | null>(initialState?.translationProgress?.jobId ?? null);
  const pageContextRef = useRef<PageContextData | null>(pageContext);
  pageContextRef.current = pageContext;
  const selectionContextRef = useRef<SelectionContextData | null>(selectionContext);
  selectionContextRef.current = selectionContext;
  const imageContextRef = useRef<ImageContextData | null>(imageContext);
  imageContextRef.current = imageContext;
  const activeAnswerTaskRef = useRef<ActiveAnswerTask | null>(activeAnswerTask);
  activeAnswerTaskRef.current = activeAnswerTask;
  const targetLanguageRef = useRef<string>(targetLanguage);
  targetLanguageRef.current = targetLanguage;
  const translationModeRef = useRef<TranslationMode>(translationMode);
  translationModeRef.current = translationMode;
  const translationProgressRef = useRef<TranslationProgressState | null>(translationProgress);
  translationProgressRef.current = translationProgress;
  const turnsRef = useRef<ReadingTurn[]>(turns);
  turnsRef.current = turns;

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
      },
    });
  }, [backendProp, flavor, readingMode, platformOrigin]);

  const capabilities = useMemo<ConnectorCapabilities>(() => backend.getCapabilities(), [backend]);

  const modelReady = useMemo(() => {
    if (readingMode === 'platform' && capabilities.canConnectPlatform) {
      return account.connected;
    }
    return providerReady(provider);
  }, [readingMode, capabilities.canConnectPlatform, account.connected, provider]);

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
    try {
      const [nextNotes, nextSessions] = await Promise.all([
        backend.listKnowledge().catch(() => []),
        backend.listSessions().catch(() => []),
      ]);
      setNotes(nextNotes);
      setSessions(nextSessions);
    } catch {
      // Keep existing library snapshot when storage is temporarily unavailable.
    }
  }, [backend]);

  const hydrateTurnsAndBrief = useCallback(
    async (ctx: PageContextData) => {
      if (!ctx?.url) return;
      try {
        const localSession = await getStoreReadingSession(ctx.url, ctx.contentHash || null);
        if (pageContextRef.current?.url !== ctx.url) return;
        setTurns(normalizeReadingTurns(localSession?.discussion));
      } catch {
        // Ignore IndexedDB unavailability in tests
      }

      try {
        const brief = await backend.getPageBrief(ctx.url, ctx.radarSummaryId ?? null);
        if (pageContextRef.current?.url !== ctx.url) return;
        setPageBrief(brief);
        if (brief?.latestRemoteSession && typeof readerStore.mergeRemoteSession === 'function') {
          const merged = await mergeStoreRemoteSession(brief.latestRemoteSession, ctx.contentHash || null);
          if (pageContextRef.current?.url !== ctx.url) return;
          if (merged?.discussion && Array.isArray(merged.discussion)) {
            setTurns(normalizeReadingTurns(merged.discussion));
          }
        }
      } catch {
        if (pageContextRef.current?.url === ctx.url) {
          setPageBrief(null);
        }
      }
    },
    [backend],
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
        const nextLayout = changes[TRANSLATION_LAYOUT_KEY]?.newValue;
        setTranslationModeState((prev) =>
          prev === 'off' ? prev : normalizeTranslationLayout(nextLayout),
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
          localStorageData,
        ] = await Promise.all([
          loadProvider().catch(() => null),
          getStoreSetting<string>('readingMode', 'local').catch(() => 'local'),
          getStoreSetting<boolean>('onboardingDismissed', false).catch(() => false),
          getStoreSetting<string>('translationLanguage', 'interface').catch(() => 'interface'),
          chrome?.storage?.local?.get?.([
            READER_COLOR_SCHEME_KEY,
            READER_TYPE_SCALE_KEY,
            'readerPlatformUrl',
          ]).catch(() => ({})),
        ]);
        if (cancelled) return;

        if (storedProvider) setProvider(storedProvider as ProviderConfig);
        if (flavor === 'full' && storedMode === 'platform') {
          setReadingModeState('platform');
        }
        setOnboardingDismissed(Boolean(storedDismissed));
        setTargetLanguageState(normalizeTranslationLanguage(storedLang));

        if (localStorageData?.[READER_COLOR_SCHEME_KEY]) {
          setSchemePreferenceState(normalizeColorSchemePreference(localStorageData[READER_COLOR_SCHEME_KEY]));
        }
        if (localStorageData?.[READER_TYPE_SCALE_KEY]) {
          setTypeScaleState(normalizeTypeScale(localStorageData[READER_TYPE_SCALE_KEY]));
        }
        if (typeof localStorageData?.readerPlatformUrl === 'string' && localStorageData.readerPlatformUrl) {
          setPlatformOrigin(resolvePlatformOrigin(localStorageData.readerPlatformUrl));
        }

        if (chrome?.windows?.getCurrent) {
          const win = await chrome.windows.getCurrent().catch(() => null);
          if (!cancelled && Number.isInteger(win?.id)) {
            boundWindowIdRef.current = win.id;
          }
        }

        if (chrome?.tabs?.query) {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
          if (!cancelled && Number.isInteger(tab?.id)) {
            activeTabIdRef.current = tab.id;
            if (boundWindowIdRef.current === null && Number.isInteger(tab?.windowId)) {
              boundWindowIdRef.current = tab.windowId;
            }
            const sessionData = await chrome?.storage?.session
              ?.get?.([
                `readerContext:${tab.id}`,
                'readerPendingPageAction',
                'readerPendingSelectionAction',
              ])
              .catch(() => ({}));
            const cachedCtx = sessionData?.[`readerContext:${tab.id}`];
            let hasPageCtx = false;
            if (!cancelled && cachedCtx?.type === 'deep-research:page-context' && cachedCtx?.context) {
              hasPageCtx = true;
              pageContextRef.current = cachedCtx.context;
              setPageContext(cachedCtx.context);
              void hydratePageSession(cachedCtx.context);
            } else if (!cancelled && cachedCtx?.type === 'deep-research:selection' && cachedCtx?.context?.selection?.quote) {
              selectionContextRef.current = cachedCtx.context as SelectionContextData;
              setSelectionContext(cachedCtx.context as SelectionContextData);
            }

            if (!cancelled && !hasPageCtx) {
              void chrome.runtime
                ?.sendMessage?.({ type: 'deep-research:activate-current-page', tabId: tab.id })
                .catch(() => {});
            }

            const pendingPage = sessionData?.readerPendingPageAction;
            if (!cancelled && pendingPage?.action) {
              const fresh =
                Number.isFinite(Number(pendingPage.createdAt)) &&
                Date.now() - Number(pendingPage.createdAt) <= 15_000;
              const sameTab = !Number.isInteger(pendingPage.tabId) || pendingPage.tabId === tab.id;
              if (fresh && sameTab) {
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

            const pendingSelection = sessionData?.readerPendingSelectionAction;
            if (!cancelled && pendingSelection) {
              const fresh =
                Number.isFinite(Number(pendingSelection.createdAt)) &&
                Date.now() - Number(pendingSelection.createdAt) <= 15_000;
              const sameTab = !Number.isInteger(pendingSelection.tabId) || pendingSelection.tabId === tab.id;
              if (fresh && sameTab) {
                await chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
                void handleSelectionActionRef.current?.(pendingSelection);
              } else if (!fresh) {
                void chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
              }
            }
          }
        }
      } finally {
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
    async (ctx: PageContextData, mode: TranslationMode, jobId: string, languageOverride?: string) => {
      const chrome = getChrome();
      const tabId = activeTabIdRef.current;
      if (!chrome?.runtime?.sendMessage || !Number.isInteger(tabId) || !ctx?.url) return;

      const resolvedLang = resolveTranslationLanguage(
        languageOverride ?? targetLanguageRef.current,
        getUiLanguage(),
      );
      const bounded = boundTaskContext({ ...ctx, targetLanguage: resolvedLang }, { preserveAllBlocks: true });
      const executionMode = readingMode === 'platform' && capabilities.canConnectPlatform ? 'platform' : 'local';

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

      await chrome.runtime
        .sendMessage({
          type: 'deep-research:translation-start',
          jobId,
          tabId,
          context: { ...bounded, executionMode, layout: mode },
          reapply: false,
        })
        .catch(() => ({ ok: false }));
    },
    [readingMode, capabilities.canConnectPlatform],
  );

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
        'deep-research:image-action',
        'deep-research:page-action',
      ]);
      if (
        tabScopedTypes.has(message.type) &&
        activeTabIdRef.current !== null &&
        Number.isInteger(message.tabId) &&
        message.tabId !== activeTabIdRef.current
      ) {
        return;
      }

      if (message.type === 'deep-research:page-activation-needed') {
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
        const urlChanged = Boolean(prevUrl && prevUrl !== nextCtx.url);
        pageContextRef.current = nextCtx;
        setPageContext(nextCtx);
        if (urlChanged) {
          answerDetachRef.current?.abort();
          answerDetachRef.current = null;
          activeAnswerTaskRef.current = null;
          setActiveAnswerTask(null);
          selectionContextRef.current = null;
          imageContextRef.current = null;
          translationProgressRef.current = null;
          activeJobIdRef.current = null;
          pendingTranslationRef.current = null;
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
          void dispatchTranslationStart(fullCtx, pending.mode, pending.jobId, pending.targetLanguage);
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

      if (message.type === 'deep-research:selection-action') {
        void chrome.storage?.session?.remove?.('readerPendingSelectionAction').catch(() => {});
        void handleSelectionActionRef.current?.(message);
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
        const failedItems = Array.isArray(message.failures)
          ? message.failures
          : Array.isArray(job.failedItems)
            ? job.failedItems
            : [];
        const nextProgress: TranslationProgressState = {
          jobId: message.jobId || activeJobIdRef.current || '',
          status: message.cancelled
            ? 'cancelled'
            : failedItems.length > 0
              ? 'completed_with_errors'
              : job.status || 'completed',
          textDone: Number(job.textDone) || 0,
          textTotal: Number(job.textTotal) || 0,
          imageDone: Number(job.imageDone) || 0,
          imageTotal: Number(job.imageTotal) || 0,
          targetLanguage: job.targetLanguage,
          failedItems,
          error: job.error,
        };
        translationProgressRef.current = nextProgress;
        setTranslationProgress(nextProgress);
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
    const onTabActivated = (info: { tabId: number; windowId?: number }) => {
      if (
        boundWindowIdRef.current !== null &&
        Number.isInteger(info?.windowId) &&
        info.windowId !== boundWindowIdRef.current
      ) {
        return;
      }
      if (Number.isInteger(info?.tabId)) activeTabIdRef.current = info.tabId;
    };
    const onTabUpdated = (tabId: number, _changeInfo: unknown, tab?: { active?: boolean; windowId?: number }) => {
      if (!tab?.active) return;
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
  }, [backend, dispatchTranslationStart, hydratePageSession, showToast]);

  const handlePageActionRef = useRef<((action: string) => Promise<void>) | null>(null);
  const handleSelectionActionRef = useRef<((message: any) => Promise<void>) | null>(null);
  const valueRef = useRef<number>(0);
  void valueRef;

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
    [dispatchTranslationStart, sendToPage],
  );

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

      const newJobId = safeRandomId('translation');
      activeJobIdRef.current = newJobId;
      if (ctx.full === true) {
        await dispatchTranslationStart(ctx, currentMode, newJobId, normalized);
      } else {
        pendingTranslationRef.current = { mode: currentMode, jobId: newJobId, targetLanguage: normalized };
        await sendToPage({ type: 'deep-research:request-full-document' });
      }
    },
    [dispatchTranslationStart, sendToPage],
  );

  const pauseTranslation = useCallback(async () => {
    const chrome = getChrome();
    const jobId = activeJobIdRef.current;
    if (jobId) {
      await chrome?.runtime?.sendMessage?.({ type: 'deep-research:translation-cancel', jobId }).catch(() => {});
    }
    setTranslationProgress((prev) => (prev ? { ...prev, status: 'paused' } : null));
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
      try {
        await requestAnswerTask(
          {
            id: taskId,
            context: scope === 'selection' && activeSel ? { ...ctx, ...activeSel, scope } : { ...ctx, scope },
            question: trimmed || (intent === 'summary' ? 'Summarize this article clearly with citations.' : 'Explain this.'),
            history: turnsRef.current,
            userMessage,
            scope,
            intent,
            webSearch: Boolean(options.webSearch),
            mode: readingMode === 'platform' && capabilities.canConnectPlatform ? 'platform' : 'standalone',
            platformUrl: platformOrigin,
            language: resolvedReplyLanguage,
            replyLanguage: intent === 'ask' && trimmed ? 'auto' : resolvedReplyLanguage,
            image: scope === 'image' ? activeImg?.image ?? null : null,
            action: intent === 'summary' ? 'ask' : 'ask',
            maxTokens: intent === 'summary' ? 6000 : 5000,
          },
          {
            signal: controller.signal,
            onProgress: (_done: number, _total: number, phase: string) => {
              setActiveAnswerTask((prev) =>
                prev ? { ...prev, statusText: phase || t('正在核对原文依据…') } : null,
              );
            },
            onDelta: (streamedText: string) => {
              setActiveAnswerTask((prev) =>
                prev ? { ...prev, statusText: t('正在生成回答…'), streamedText } : null,
              );
            },
          },
        );
        await hydratePageSession(ctx);
        await reloadLibrary();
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
    },
    [
      readingMode,
      capabilities.canConnectPlatform,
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
    const action = typeof message.action === 'string' ? message.action : 'ask';
    if (action === 'explain') {
      await sendQuestion('', { scope: 'selection', intent: 'explain' });
    } else if (action === 'summary') {
      await sendQuestion('', { scope: 'selection', intent: 'selection-summary' });
    } else if (action === 'translate') {
      await sendQuestion('', { scope: 'selection', intent: 'translate' });
    } else if (action === 'save' && message.context?.selection?.quote) {
      const sel = message.context.selection;
      const url = message.context.url || pageContextRef.current?.url || '';
      if (url) {
        await backend
          .saveKnowledge({
            url,
            title: message.context.title || pageContextRef.current?.title || url,
            quote: sel.quote,
            anchor: sel,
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
    setSelectionContext(null);
    void sendToPage({ type: 'deep-research:clear-native-selection' });
  }, [sendToPage]);

  const clearImageContext = useCallback(() => {
    setImageContext(null);
  }, []);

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
      detectLocalServices,
      saveProviderConfig,
      sendQuestion,
      stopAnswer,
      requestSummary,
      locateEvidence,
      openDemoArticle,
      activateCurrentPage,
      connectPlatform,
      disconnectPlatform,
      dismissOnboarding,
      reopenOnboarding,
      reloadLibrary,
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
      detectLocalServices,
      saveProviderConfig,
      sendQuestion,
      stopAnswer,
      requestSummary,
      locateEvidence,
      openDemoArticle,
      activateCurrentPage,
      connectPlatform,
      disconnectPlatform,
      dismissOnboarding,
      reopenOnboarding,
      reloadLibrary,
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
