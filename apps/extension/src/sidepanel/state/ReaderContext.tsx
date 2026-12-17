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
  boundTaskContext,
  discoverModels,
  loadProvider,
  providerReady,
  saveProvider,
} from '../../../reader-core.js';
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
import { requestAnswerTask } from '../../../answer-task.js';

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
  const answerAbortRef = useRef<AbortController | null>(null);
  const pendingTranslationRef = useRef<{ mode: TranslationMode; jobId: string } | null>(null);
  const activeJobIdRef = useRef<string | null>(initialState?.translationProgress?.jobId ?? null);
  const pageContextRef = useRef<PageContextData | null>(pageContext);
  pageContextRef.current = pageContext;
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

  const hydratePageSession = useCallback(
    async (ctx: PageContextData) => {
      if (!ctx?.url) return;
      try {
        const localSession = await getStoreReadingSession(ctx.url, ctx.contentHash || null);
        if (localSession?.discussion && Array.isArray(localSession.discussion)) {
          setTurns(
            localSession.discussion.map((item: any, idx: number): ReadingTurn => ({
              id: typeof item?.id === 'string' && item.id ? item.id : `turn:${idx}`,
              role: item?.role === 'assistant' ? 'assistant' : 'user',
              content: String(item?.content || ''),
              ...(typeof item?.scopeLabel === 'string' && item.scopeLabel ? { scopeLabel: item.scopeLabel } : {}),
              ...(item?.structured !== undefined ? { structured: item.structured } : {}),
              ...(Array.isArray(item?.webSources) ? { webSources: item.webSources } : {}),
              ...(item?.searchStatus ? { searchStatus: item.searchStatus } : {}),
              ...(item?.savedInsightId !== undefined ? { savedInsightId: item.savedInsightId } : {}),
            })),
          );
        } else {
          setTurns([]);
        }
      } catch {
        // Ignore IndexedDB unavailability in tests
      }

      try {
        const brief = await backend.getPageBrief(ctx.url, ctx.radarSummaryId ?? null);
        setPageBrief(brief);
        if (brief?.latestRemoteSession && typeof readerStore.mergeRemoteSession === 'function') {
          const merged = await mergeStoreRemoteSession(brief.latestRemoteSession, ctx.contentHash || null);
          if (merged?.discussion && Array.isArray(merged.discussion)) {
            setTurns(merged.discussion);
          }
        }
      } catch {
        setPageBrief(null);
      }
    },
    [backend],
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

        if (chrome?.tabs?.query) {
          const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []);
          if (!cancelled && Number.isInteger(tab?.id)) {
            activeTabIdRef.current = tab.id;
            const sessionData = await chrome?.storage?.session
              ?.get?.([`readerContext:${tab.id}`])
              .catch(() => ({}));
            const cachedCtx = sessionData?.[`readerContext:${tab.id}`];
            if (!cancelled && cachedCtx?.context) {
              setPageContext(cachedCtx.context);
              void hydratePageSession(cachedCtx.context);
            } else if (!cancelled) {
              void chrome.runtime
                ?.sendMessage?.({ type: 'deep-research:activate-current-page', tabId: tab.id })
                .catch(() => {});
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
    async (ctx: PageContextData, mode: TranslationMode, jobId: string) => {
      const chrome = getChrome();
      const tabId = activeTabIdRef.current;
      if (!chrome?.runtime?.sendMessage || !Number.isInteger(tabId) || !ctx?.url) return;

      const resolvedLang = resolveTranslationLanguage(targetLanguage, getUiLanguage());
      const bounded = boundTaskContext({ ...ctx, targetLanguage: resolvedLang }, { preserveAllBlocks: true });
      const executionMode = readingMode === 'platform' && capabilities.canConnectPlatform ? 'platform' : 'local';

      setTranslationProgress({
        jobId,
        status: 'queued',
        textDone: 0,
        textTotal: Array.isArray(bounded.blocks) ? bounded.blocks.length : 0,
        imageDone: 0,
        imageTotal: Array.isArray(bounded.images) ? bounded.images.length : 0,
        targetLanguage: resolvedLang,
      });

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
    [targetLanguage, readingMode, capabilities.canConnectPlatform],
  );

  // Runtime message listener (background <-> content <-> panel)
  useEffect(() => {
    const chrome = getChrome();
    if (!chrome?.runtime?.onMessage?.addListener) return;

    const handleMessage = (message: any) => {
      if (!message || typeof message.type !== 'string') return;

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
        setPageContext(nextCtx);
        if (prevUrl && prevUrl !== nextCtx.url) {
          setSelectionContext(null);
          setImageContext(null);
          setTranslationProgress(null);
          setTranslationModeState('off');
        }
        void hydratePageSession(nextCtx);
        return;
      }

      if (message.type === 'deep-research:full-document' && message.context) {
        if (Number.isInteger(message.tabId)) activeTabIdRef.current = message.tabId;
        const fullCtx = message.context as PageContextData;
        setPageContext(fullCtx);
        if (pendingTranslationRef.current) {
          const pending = pendingTranslationRef.current;
          pendingTranslationRef.current = null;
          void dispatchTranslationStart(fullCtx, pending.mode, pending.jobId);
        }
        return;
      }

      if (message.type === 'deep-research:selection' && message.context) {
        setImageContext(null);
        setSelectionContext(message.context as SelectionContextData);
        return;
      }

      if (message.type === 'deep-research:selection-action' && message.context) {
        setImageContext(null);
        setSelectionContext(message.context as SelectionContextData);
        setActiveTab('study');
        return;
      }

      if (message.type === 'deep-research:image-action' && message.image) {
        setSelectionContext(null);
        setImageContext({
          ...(pageContextRef.current || {}),
          image: message.image,
          restored: false,
        });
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
        setTranslationProgress({
          jobId: message.jobId || activeJobIdRef.current || '',
          status: p.status || 'running',
          textDone: Number(p.textDone) || 0,
          textTotal: Number(p.textTotal) || 0,
          imageDone: Number(p.imageDone) || 0,
          imageTotal: Number(p.imageTotal) || 0,
          targetLanguage: p.targetLanguage,
          failedItems: Array.isArray(p.failedItems) ? p.failedItems : [],
          error: p.error,
        });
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
        setTranslationProgress({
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
        });
        return;
      }

      if (message.type === 'deep-research:translations-restored') {
        setTranslationModeState('off');
        setTranslationProgress(null);
      }
    };

    chrome.runtime.onMessage.addListener(handleMessage);
    const onTabActivated = (info: { tabId: number }) => {
      if (Number.isInteger(info?.tabId)) activeTabIdRef.current = info.tabId;
    };
    chrome.tabs?.onActivated?.addListener?.(onTabActivated);

    return () => {
      chrome.runtime.onMessage.removeListener(handleMessage);
      chrome.tabs?.onActivated?.removeListener?.(onTabActivated);
    };
  }, [backend, dispatchTranslationStart, hydratePageSession, showToast]);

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
      setTranslationModeState(mode);

      if (mode === 'off') {
        pendingTranslationRef.current = null;
        if (activeJobIdRef.current) {
          await chrome?.runtime
            ?.sendMessage?.({ type: 'deep-research:translation-cancel', jobId: activeJobIdRef.current })
            .catch(() => {});
        }
        await sendToPage({ type: 'deep-research:restore-translations' });
        setTranslationProgress(null);
        return;
      }

      const prevMode = translationMode;
      const layout = normalizeTranslationLayout(mode);
      await chrome?.storage?.local?.set?.({ [TRANSLATION_LAYOUT_KEY]: layout }).catch(() => {});

      const ctx = pageContextRef.current;
      if (!ctx?.url) return;

      const alreadyActiveOrDone =
        prevMode !== 'off' &&
        translationProgress &&
        ['queued', 'running', 'completed', 'completed_with_errors'].includes(translationProgress.status);
      if (alreadyActiveOrDone) return;

      const jobId = activeJobIdRef.current || safeRandomId('translation');
      activeJobIdRef.current = jobId;

      if (Array.isArray(ctx.blocks) && ctx.blocks.length > 0) {
        await dispatchTranslationStart(ctx, mode, jobId);
      } else {
        pendingTranslationRef.current = { mode, jobId };
        await sendToPage({ type: 'deep-research:request-full-document' });
      }
    },
    [dispatchTranslationStart, sendToPage, translationMode, translationProgress],
  );

  const setTargetLanguage = useCallback(async (language: string) => {
    const normalized = normalizeTranslationLanguage(language);
    setTargetLanguageState(normalized);
    await readerStore.setSetting('translationLanguage', normalized).catch(() => {});
  }, []);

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
      if (!ctx?.url || translationMode === 'off') return;
      const jobId = activeJobIdRef.current || safeRandomId('translation');
      activeJobIdRef.current = jobId;
      await dispatchTranslationStart(ctx, translationMode, jobId);
    },
    [dispatchTranslationStart, translationMode],
  );

  const stopAnswer = useCallback(() => {
    const chrome = getChrome();
    if (activeAnswerTask?.id) {
      void chrome?.runtime?.sendMessage?.({ type: 'deep-research:answer-cancel', id: activeAnswerTask.id }).catch(() => {});
    }
    answerAbortRef.current?.abort();
    answerAbortRef.current = null;
    setActiveAnswerTask(null);
  }, [activeAnswerTask?.id]);

  const sendQuestion = useCallback(
    async (question: string, options: SendQuestionOptions = {}) => {
      const ctx = pageContextRef.current;
      if (!ctx?.url) {
        showToast(t('请先打开一篇网页后再提问。'), 'warning');
        return;
      }
      const scope = options.scope ?? (selectionContext ? 'selection' : imageContext ? 'image' : 'page');
      const intent = options.intent ?? 'ask';
      const trimmed = question.trim();
      const userMessage = trimmed || (intent === 'summary' ? t('全文总结') : t('解读当前内容'));
      const taskId = safeRandomId('answer');

      answerAbortRef.current?.abort();
      const controller = new AbortController();
      answerAbortRef.current = controller;

      setActiveAnswerTask({
        id: taskId,
        userMessage,
        statusText: t('正在读取文章内容…'),
        streamedText: '',
        scope,
        intent,
      });

      const resolvedReplyLanguage = getUiLanguage();
      try {
        await requestAnswerTask(
          {
            id: taskId,
            context: scope === 'selection' && selectionContext ? { ...ctx, ...selectionContext, scope } : { ...ctx, scope },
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
            image: scope === 'image' ? imageContext?.image ?? null : null,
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
          setActiveAnswerTask(null);
        }
      }
    },
    [
      selectionContext,
      imageContext,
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
      const saved = (await saveProvider(input)) as ProviderConfig;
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
