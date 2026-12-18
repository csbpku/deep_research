import { createResultBatcher } from './result-batcher.js';
import { platformTranslationProvider, translatePlatformImage } from './platform-translation.js';
import { t, initializeLocale, getUiLanguage } from './i18n.js';
import './answer-worker.js';
import { applyTextTranslations, boundTaskContext, explainSelection, loadProvider, makeDocument, mergeProcessedIds, mergeTranslationFailures, providerReady, translateBlocks, translateImage } from './reader-core.js';
import { requestPlatformAnswer } from './platform-answer.js';
import { resolveTranslationLanguage } from './translation-language.js';
import { readerStore } from './reader-store.js';
import { activationReason } from './activation.js';
import { DEFAULT_WEB_APP_URL, resolvePlatformOrigin, tokenBoundToOrigin } from './platform-config.js';
import { getTrustedReaderPlatformOrigin, validateRadarSourceUrl } from './reader-platform-bridge-utils.js';
import { resumePendingInstall } from './reader-install-resume.js';
import { createUsageRecorder } from './usage-persistence.js';
import { estimateTranslation } from './cost-estimate.js';
import { GLOSSARY_MAX_PROMPT_CHARS, glossaryPrompt as buildGlossaryPrompt, parseGlossary } from './glossary.js';
import { isBundledDemoUrl, requestDemoContext } from './reader-demo.js';

const CONTENT_SCRIPT = 'content.js';
const RESUME_ALARM = 'deep-research-reader-resume';
const READING_WINDOW_PREFIX = 'readingWindow:';
const translationJobs = new Map();
const recordReaderUsage = createUsageRecorder(chrome.storage.local);
// A window enters reading mode only after the user has clicked the extension
// action once.  Keeping this state per window gives us a safe second stage:
// switching tabs while the panel is open can follow the user, but opening a
// random tab never grants the extension implicit access to its contents.
const readingWindows = new Set();

function readingWindowKey(windowId) {
  return `${READING_WINDOW_PREFIX}${windowId}`;
}

async function markReadingWindow(windowId) {
  if (!Number.isInteger(windowId)) return;
  readingWindows.add(windowId);
  try {
    if (chrome.storage.session?.set) await chrome.storage.session.set({ [readingWindowKey(windowId)]: true });
  } catch {
    // The in-memory marker is enough until the worker is restarted.
  }
}

async function isReadingWindow(windowId) {
  if (!Number.isInteger(windowId)) return false;
  if (readingWindows.has(windowId)) return true;
  try {
    const stored = await chrome.storage.session?.get(readingWindowKey(windowId));
    if (stored?.[readingWindowKey(windowId)]) {
      readingWindows.add(windowId);
      return true;
    }
  } catch {
    // Session storage is a convenience for worker restarts. The in-memory
    // marker remains the source of truth when it is unavailable.
  }
  return false;
}

function notifyPageActivationNeeded(tab, reason = activationReason(tab)) {
  return chrome.runtime.sendMessage({
    type: 'deep-research:page-activation-needed',
    tabId: tab?.id,
    windowId: tab?.windowId,
    url: tab?.url || '',
    reason,
  }).catch(() => {});
}

async function activateTabForReading(tab, { engageWindow = false } = {}) {
  if (!tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) {
    return { ok: false, reason: 'unsupported' };
  }
  const bundledDemo = isBundledDemoUrl(tab.url, chrome.runtime.getURL('demo.html'));
  try {
    if (bundledDemo) {
      const ready = await requestDemoContext(tab.id, { sendMessage: (id, message) => chrome.tabs.sendMessage(id, message) });
      if (!ready) throw new Error('示例文章尚未准备好，请重试');
      if (engageWindow) await markReadingWindow(tab.windowId);
    } else {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: [CONTENT_SCRIPT] });
      if (engageWindow) await markReadingWindow(tab.windowId);
      await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
    }
    return { ok: true, tabId: tab.id, windowId: tab.windowId };
  } catch (error) {
    const reason = bundledDemo ? 'unknown' : activationReason(tab);
    await notifyPageActivationNeeded(tab, reason);
    console.warn('Deep Research could not activate this page', error);
    return {
      ok: false,
      reason,
      error: reason === 'unsupported'
        ? '当前页面受 Chrome 保护，扩展无法注入阅读助手。请切换到公开文章、文档或 GitHub 页面。'
        : reason === 'permission'
          ? '还没有启用当前站点。点击“启用此站点”后，Reader 才会读取页面正文。'
          : '暂时无法确认当前网页，请切换到普通网页后重试。',
    };
  }
}

function sendToTab(tabId, payload) {
  if (typeof tabId !== 'number') return Promise.resolve();
  return chrome.tabs.sendMessage(tabId, payload).catch(() => {});
}

function sendWorkerEvent(payload) {
  return chrome.runtime.sendMessage(payload).catch(() => {});
}

const jobWrites = new WeakMap();
function persistJob(job, terminal = false) {
  let state = jobWrites.get(job);
  if (!state) { state = { timer: null, tail: Promise.resolve() }; jobWrites.set(job, state); }
  if (terminal) clearTimeout(state.timer);
  else if (state.timer) return state.tail;
  const write = () => {
    state.timer = null;
    const snapshot = { ...job };
    state.tail = state.tail.catch(() => undefined).then(() => readerStore.saveJob(snapshot));
    return state.tail;
  };
  if (terminal) return write();
  state.timer = setTimeout(() => { void write(); }, 100);
  return state.tail;
}

function patchJob(job, patch) {
  const statusChanged = patch.status && patch.status !== job.status;
  Object.assign(job, patch, { updatedAt: new Date().toISOString() });
  void persistJob(job, Boolean(statusChanged));
  return job;
}

/**
 * Commit a terminal job state before it is announced.
 *
 * `patchJob` persists in the background, so a panel that reopened right after
 * the completion event could still read the previous `running` record and
 * start the whole translation a second time. The terminal write has to be
 * durable before the event leaves the worker.
 */
async function commitJob(job, patch) {
  Object.assign(job, patch, { updatedAt: new Date().toISOString() });
  await persistJob(job, true);
  return job;
}

function summarizeFailure(item, kind) {
  return {
    id: item.id,
    kind,
    label: item.sourceText?.slice(0, 96) || item.alt || item.src || item.id,
    error: item.error || item.note || '处理失败',
  };
}

async function translationConfiguration(context, { glossaryPrompt, translationModel }) {
  const previous = context?.translationConfig;
  const model = typeof translationModel === 'string' ? translationModel
    : typeof previous?.translationModel === 'string' ? previous.translationModel
      : await readerStore.getSetting('translationModel', '').catch(() => '');
  const glossary = typeof glossaryPrompt === 'string' ? glossaryPrompt
    : typeof previous?.glossaryPrompt === 'string' ? previous.glossaryPrompt
      : buildGlossaryPrompt(parseGlossary(await readerStore.getSetting('glossary', '').catch(() => '')), context?.targetLanguage || 'zh-CN');
  // Only non-secret, bounded translation options travel with temporary input.
  // Empty strings are explicit settings, not a request to reuse an older one.
  return {
    translationModel: typeof model === 'string' ? model.trim().slice(0, 256) : '',
    glossaryPrompt: typeof glossary === 'string' ? glossary.slice(0, GLOSSARY_MAX_PROMPT_CHARS) : '',
  };
}

async function executeTranslationJob({ jobId, tabId, context, reapply = false, glossaryPrompt, translationModel }) {
  const existing = translationJobs.get(jobId);
  if (existing) {
    existing.tabId = tabId;
    const nextHash = context?.contentHash || context?.version || null;
    const currentHash = existing.job?.contentHash || existing.contextHash || null;
    // A duplicate start for the same snapshot is harmless. A newer DOM
    // snapshot, however, must wait for the current request to unwind; simply
    // returning here loses the dynamic update because the side panel has
    // already sent its one full-document request.
    if (nextHash && currentHash && nextHash !== currentHash) {
      existing.pending = { tabId, context, reapply, glossaryPrompt, translationModel };
      existing.controller.abort();
    }
    return;
  }
  const controller = new AbortController();
  const boundedContext = boundTaskContext(context, { preserveAllBlocks: true });
  // Reserve the job ID before any IndexedDB await so duplicate messages from
  // a recreated panel cannot start two model pipelines.
  const entry = { controller, tabId, job: null, pending: null, contextHash: boundedContext.contentHash || boundedContext.version || null };
  translationJobs.set(jobId, entry);
  const translationConfig = await translationConfiguration(boundedContext, { glossaryPrompt, translationModel });
  boundedContext.translationConfig = translationConfig;
  entry.translationConfig = translationConfig;
  const persisted = await readerStore.getJob(jobId).catch(() => null);
  const job = {
    ...(persisted || {}),
    id: jobId,
    documentUrl: boundedContext.url,
    contentHash: boundedContext.contentHash || boundedContext.version || null,
    kind: 'text',
    targetLanguage: boundedContext.targetLanguage,
    status: 'queued',
    textDone: Number.isFinite(Number(persisted?.textDone)) ? Number(persisted.textDone) : 0,
    textTotal: Math.max(Number(persisted?.textTotal) || 0, Array.isArray(boundedContext.blocks) ? boundedContext.blocks.length : 0),
    imageDone: Number.isFinite(Number(persisted?.imageDone)) ? Number(persisted.imageDone) : 0,
    imageTotal: Math.max(Number(persisted?.imageTotal) || 0, Array.isArray(boundedContext.images) ? boundedContext.images.length : 0),
    failedItems: mergeTranslationFailures(persisted?.failedItems, [], [], boundedContext),
    processedTextIds: (Array.isArray(persisted?.processedTextIds) ? persisted.processedTextIds : []).filter(id => !boundedContext.full || boundedContext.blocks?.some(block => block.id === id)),
    processedImageIds: Array.isArray(persisted?.processedImageIds) ? persisted.processedImageIds : [],
    workerManaged: true,
    inputReady: false,
    recoveryRequired: false,
    error: null,
    tabId,
  };
  // Mutate in place: a second start or tab-close recovery flag may have been
  // recorded on the entry while the job record was being read.
  entry.job = job;
  // Commit the recoverable job before storing its (potentially large) input.
  // If MV3 suspends the worker between these awaits, the next alarm/startup
  // can still see a queued job and decide whether it is safe to resume.
  await readerStore.saveJob(job);
  // Keep the potentially large page/image input in its own temporary store.
  // Progress writes therefore stay small, and terminal tasks do not become a
  // second permanent copy of the document.
  await readerStore.saveTaskInput(jobId, boundedContext);
  // Mark the hand-off complete only after the temporary input is durable. A
  // worker that stops between the two writes is therefore distinguishable from
  // a recoverable queued task and will be reported explicitly on startup.
  job.inputReady = true;
  await readerStore.saveJob(job);
  let lastProgress = 0;
  const emit = (type, extra = {}) => {
    if (type === 'deep-research:translation-progress') {
      if (Date.now() - lastProgress < 100) return;
      lastProgress = Date.now();
    }
    void sendWorkerEvent({ type, jobId, tabId, ...extra });
  };
  try {
    let provider;
    if (boundedContext.executionMode === 'platform') {
      const origin = await webAppUrl();
      const stored = await chrome.storage.local.get(['readerToken', 'readerTokenOrigin', 'readerPlatformUrl']);
      if (!stored.readerToken || !tokenBoundToOrigin(stored.readerTokenOrigin || stored.readerPlatformUrl, origin)) throw new Error('平台连接已失效，请重新连接');
      provider = await platformTranslationProvider(origin, stored.readerToken, boundedContext.targetLanguage || 'zh-CN', controller.signal);
    } else provider = await loadProvider();
    if (!providerReady(provider)) throw new Error('本地模型配置已失效，请重新打开设置测试连接');
    const readingProvider = {
      ...provider,
      ...(!provider.platform && translationConfig.translationModel ? { model: translationConfig.translationModel } : {}),
      language: boundedContext.targetLanguage || provider.language || 'zh-CN',
    };
    // A dedicated fast text model must not replace the tested vision route.
    const visionProvider = { ...provider, language: readingProvider.language };
    const document = makeDocument(boundedContext);
    const blocks = Array.isArray(boundedContext.blocks) ? boundedContext.blocks : [];
    const images = Array.isArray(boundedContext.images) ? boundedContext.images : [];
    const translatableBlocks = blocks.filter((block) => block.kind !== 'code');
    const skippedCodeBlocks = blocks.length - translatableBlocks.length;
    const appliedTextIds = new Set();
    const blockIds = blocks.map((block) => block.id).filter(Boolean);
    const imageIds = images.map((image) => image.id).filter(Boolean);
    patchJob(job, {
      status: 'running',
      appliedTextIds: [],
      skippedTextIds: blocks.filter((block) => block.kind === 'code').map((block) => block.id),
      textDone: Math.max(Number(job.textDone) || 0, job.processedTextIds.length),
      textTotal: boundedContext.full ? blocks.length : Math.max(Number(job.textTotal) || 0, new Set([...job.processedTextIds, ...blockIds]).size),
      imageDone: Math.max(Number(job.imageDone) || 0, job.processedImageIds.length),
      imageTotal: Math.max(Number(job.imageTotal) || 0, new Set([...job.processedImageIds, ...imageIds]).size),
      reapply,
    });
    emit('deep-research:translation-progress', { progress: { ...job } });

    const applyTranslations = async (items) => {
      const results = await applyTextTranslations(items.map(item => ({ ...item, targetLanguage: boundedContext.targetLanguage })), payload => sendToTab(tabId, { ...payload, documentUrl: boundedContext.url }));
      for (const item of results) {
        if (item.text) appliedTextIds.add(item.id); else appliedTextIds.delete(item.id);
      }
      patchJob(job, { appliedTextIds: [...appliedTextIds] });
      return results;
    };
    const appliedValues = new Map();
    const resultBatcher = createResultBatcher(async items => {
      if (controller.signal.aborted) return [];
      const changed = items.filter(item => appliedValues.get(item.id) !== item.text);
      if (!changed.length) return [];
      const results = await applyTranslations(changed);
      for (const result of results) if (result.text) appliedValues.set(result.id, result.text);
      return results;
    });
    let translations = await translateBlocks(readingProvider, document, translatableBlocks, {
      signal: controller.signal,
      glossaryPrompt: translationConfig.glossaryPrompt,
      flushResults: () => resultBatcher.flush(),
      onInvalidate: async ids => {
        // A queued provisional paint must settle before its removal, otherwise
        // the batch timer could resurrect a row after stream failure.
        await resultBatcher.flush();
        ids.forEach(id => { appliedValues.delete(id); appliedTextIds.delete(id); });
        await sendToTab(tabId, { type: 'deep-research:remove-translations', documentUrl: boundedContext.url, ids });
      },
      // The content script can paint a paragraph as soon as its model call
      // completes. The final aggregate below remains as a recovery pass for
      // a page that changed while the job was running.
      onResult: (item) => {
        if (!item?.text) return;
        return resultBatcher.add(item);
      },
      onProgress: (done) => {
        patchJob(job, {
          textDone: Math.max(Number(job.textDone) || 0, done + skippedCodeBlocks),
          textTotal: boundedContext.full ? blocks.length : Math.max(Number(job.textTotal) || 0, new Set([...job.processedTextIds, ...blockIds]).size),
        });
        emit('deep-research:translation-progress', { progress: { ...job } });
      },
    });
    // A cancel can land after the last batch resolved but before the terminal
    // commit. Without this check the job would overwrite the user's cancel with
    // "completed" and re-apply translations on the next page refresh.
    if (controller.signal.aborted) throw new DOMException('用户取消了翻译', 'AbortError');
    job.processedTextIds = mergeProcessedIds(job.processedTextIds, [
      ...translations.filter((item) => item.text || item.error).map((item) => item.id),
      ...blocks.filter((block) => block.kind === 'code').map((block) => block.id),
    ]);
    await resultBatcher.flush();
    const usableTranslations = translations.filter((item) => item.text && appliedValues.get(item.id) !== item.text);
    const renderedById = new Map((await applyTranslations(usableTranslations)).map((item) => [item.id, item]));
    translations = translations.map((item) => renderedById.get(item.id) || item);

    const imageTranslations = [];
    for (const image of images) {
      if (controller.signal.aborted) throw new DOMException('翻译已取消', 'AbortError');
      try {
        const translated = await (visionProvider.platform
          ? translatePlatformImage(visionProvider, document, image, { signal: controller.signal })
          : translateImage(visionProvider, document, image, { signal: controller.signal, fetchImageBytes: true }));
        if (controller.signal.aborted) throw new DOMException('翻译已取消', 'AbortError');
        imageTranslations.push(translated);
        if (translated.regions?.length || translated.fallbackText || translated.fallbackRegions?.length) {
          await sendToTab(tabId, { type: 'deep-research:apply-image-translations', documentUrl: boundedContext.url, translations: [translated] });
        }
      } catch (error) {
        if (controller.signal.aborted) throw new DOMException('翻译已取消', 'AbortError');
        if ([401, 403, 404, 429].includes(error?.status)) throw error;
        imageTranslations.push({ ...image, regions: [], confidence: 0, note: error instanceof Error ? error.message : '图片翻译失败' });
      }
      job.processedImageIds = mergeProcessedIds(job.processedImageIds, [image.id]);
      patchJob(job, {
        imageDone: Math.max(Number(job.imageDone) || 0, job.processedImageIds.length),
        imageTotal: Math.max(Number(job.imageTotal) || 0, new Set([...job.processedImageIds, ...imageIds]).size),
      });
      emit('deep-research:translation-progress', { progress: { ...job } });
    }
    if (controller.signal.aborted) throw new DOMException('用户取消了翻译', 'AbortError');
    const currentFailures = translations.filter((item) => item.error).map((item) => summarizeFailure(item, 'text'));
    currentFailures.push(...imageTranslations.filter((item) => !item.regions?.length && !item.fallbackText && !item.noText && !item.keptOriginal).map((item) => summarizeFailure(item, 'image')));
    const resolvedIds = [
      ...translations.filter((item) => item.text).map((item) => item.id),
      ...imageTranslations.filter((item) => item.regions?.length || item.fallbackText || item.noText || item.keptOriginal).map((item) => item.id),
    ].filter(Boolean);
    const failures = mergeTranslationFailures(job.failedItems, currentFailures, resolvedIds);
    const warnings = [
      ...(boundedContext.taskWarnings || []),
      ...imageTranslations.filter((item) => item.noText || item.keptOriginal || item.sourceWarning || (item.fallbackText && item.note)).map((item) => `图片 ${item.id}: ${[item.sourceWarning, item.noText ? '未发现可可靠读取的文字' : '', item.keptOriginal ? '图片文字为技术标识符，保留原文' : '', item.note].filter(Boolean).join('；')}`),
    ];
    if (controller.signal.aborted) throw new DOMException('用户取消了翻译', 'AbortError');
    await commitJob(job, {
      status: failures.length ? 'completed_with_errors' : 'completed',
      textDone: Math.max(Number(job.textDone) || 0, job.processedTextIds.length),
      textTotal: boundedContext.full ? blocks.length : Math.max(Number(job.textTotal) || 0, new Set([...job.processedTextIds, ...blockIds]).size),
      imageDone: Math.max(Number(job.imageDone) || 0, job.processedImageIds.length),
      imageTotal: Math.max(Number(job.imageTotal) || 0, new Set([...job.processedImageIds, ...imageIds]).size),
      failedItems: failures,
      warnings,
      completedAt: new Date().toISOString(),
      tabId: undefined,
      inputReady: false,
      recoveryRequired: false,
    });
    await readerStore.deleteTaskInput(jobId);
    // Count the job only once it reached a terminal success state. Recording at
    // hand-off made a cancelled translation look like a completed one.
    try {
      const usage = estimateTranslation({ blocks, body: boundedContext.body });
      // An image-only page has no text batches, so `usage.requests` is 0 even
      // though every image was a billable model call. Count images first.
      const requests = usage.requests + images.length;
      if (requests) {
        await recordReaderUsage({
          kind: 'translation',
          requests,
          chars: usage.chars,
          tokens: usage.tokens,
        });
      }
    } catch {
      // Usage is best-effort evidence; it must never fail a finished translation.
    }
    emit('deep-research:translation-complete', { job: { ...job }, failures, warnings });
  } catch (error) {
    const recoverForNewPage = Boolean(translationJobs.get(jobId)?.preserveForRecovery);
    const hasPending = Boolean(translationJobs.get(jobId)?.pending);
    const cancelled = error instanceof DOMException && error.name === 'AbortError';
    if (hasPending && cancelled) return;
    await commitJob(job, {
      status: recoverForNewPage ? 'queued' : (cancelled ? 'cancelled' : 'failed'),
      error: recoverForNewPage ? '原网页标签页已关闭，重新打开同一页面后将继续翻译' : (error instanceof Error ? error.message : '全文翻译失败'),
      tabId: undefined,
      inputReady: recoverForNewPage,
      recoveryRequired: recoverForNewPage,
    });
    if (!recoverForNewPage) await readerStore.deleteTaskInput(jobId);
    emit('deep-research:translation-complete', { job: { ...job }, failures: job.failedItems || [], cancelled: !recoverForNewPage && cancelled });
  } finally {
    const active = translationJobs.get(jobId);
    const pending = active?.pending;
    translationJobs.delete(jobId);
    if (pending) {
      // Let the terminal write and task-input cleanup commit before starting
      // the queued snapshot with the same durable job id. This keeps failure
      // history and processed IDs available to the incremental run.
      const context = { ...pending.context, translationConfig: pending.context?.translationConfig ?? active.translationConfig };
      queueMicrotask(() => void executeTranslationJob({ jobId, ...pending, context }));
    }
  }
}

function cancelTranslationJob(jobId, { preserveForRecovery = false } = {}) {
  const active = translationJobs.get(jobId);
  if (active) {
    active.preserveForRecovery = preserveForRecovery;
    active.controller.abort();
    return;
  }
  void readerStore.getJob(jobId).then((job) => {
    if (job && ['queued', 'running'].includes(job.status)) {
      if (preserveForRecovery) {
        void readerStore.saveJob({
          ...job,
          status: 'queued',
          error: '原网页标签页已关闭，重新打开同一页面后将继续翻译',
          tabId: undefined,
          inputReady: true,
          recoveryRequired: true,
          updatedAt: new Date().toISOString(),
        });
      } else {
        patchJob(job, { status: 'cancelled', error: '用户取消了翻译', tabId: undefined, inputReady: false, recoveryRequired: false });
        void readerStore.deleteTaskInput(jobId);
      }
    }
  });
}

function cancelTranslationJobsForTab(tabId, options = {}) {
  translationJobs.forEach((active, jobId) => {
    if (active.tabId === tabId) cancelTranslationJob(jobId, options);
  });
}

function cancelTranslationJobsExceptTab(tabId) {
  translationJobs.forEach((active, jobId) => {
    if (active.tabId !== tabId) cancelTranslationJob(jobId);
  });
}

async function resumePersistedTranslationJobs() {
  const jobs = await readerStore.listJobs().catch(() => []);
  for (const job of jobs) {
    if (['completed', 'completed_with_errors', 'cancelled', 'failed', 'stale'].includes(job.status)) {
      // A crash can happen after the terminal job write and before the
      // temporary page input is deleted. Clean that disposable copy on the
      // next worker start without touching the user's durable reading data.
      void readerStore.deleteTaskInput(job.id);
      continue;
    }
    if (!['queued', 'running'].includes(job.status)) continue;
    const taskContext = await readerStore.getTaskInput(job.id).catch(() => null);
    if (!taskContext) {
      const textComplete = Number(job.textTotal) > 0 && Number(job.textDone) >= Number(job.textTotal);
      const imageComplete = Number(job.imageTotal) === 0 || Number(job.imageDone) >= Number(job.imageTotal);
      if (textComplete && imageComplete) {
        // The browser can close just after the worker writes its final
        // progress and just before the disposable input delete commits. The
        // counters are durable evidence that this is a completed job, not a
        // lost input. Recover the terminal state and let the next startup
        // perform the harmless cleanup.
        await readerStore.saveJob({
          ...job,
          status: Array.isArray(job.failedItems) && job.failedItems.length ? 'completed_with_errors' : 'completed',
          error: null,
          tabId: undefined,
          inputReady: false,
          recoveryRequired: false,
          completedAt: job.completedAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        continue;
      }
      await readerStore.saveJob({
        ...job,
        status: 'failed',
        error: '翻译任务的临时正文已丢失，请重新打开页面后重试',
        tabId: undefined,
        inputReady: false,
        recoveryRequired: false,
        updatedAt: new Date().toISOString(),
      });
      continue;
    }
    if (job.inputReady === false) {
      await readerStore.saveJob({
        ...job,
        status: 'failed',
        error: '翻译任务在保存临时正文前中断，请重新开始',
        tabId: undefined,
        recoveryRequired: false,
        updatedAt: new Date().toISOString(),
      });
      await readerStore.deleteTaskInput(job.id);
      continue;
    }
    if (!Number.isInteger(job.tabId)) continue;
    try {
      await chrome.tabs.get(job.tabId);
      void executeTranslationJob({ jobId: job.id, tabId: job.tabId, context: taskContext });
    } catch {
      // The source tab may have disappeared while the browser was restoring a
      // session. Keep the input and make the job recoverable when the user
      // opens the same URL again; do not silently discard the only context.
      await readerStore.saveJob({
        ...job,
        status: 'queued',
        error: '原网页标签页暂不可用，重新打开同一页面后将继续翻译',
        tabId: undefined,
        recoveryRequired: true,
        updatedAt: new Date().toISOString(),
      });
    }
  }
}

async function cancelPersistedJobsForTab(tabId) {
  const jobs = await readerStore.listJobs().catch(() => []);
  for (const job of jobs) {
    if (job.tabId !== tabId || !['queued', 'running'].includes(job.status)) continue;
    await readerStore.saveJob({
      ...job,
      status: 'queued',
      error: '原网页标签页已关闭，重新打开同一页面后可以继续翻译',
      tabId: undefined,
      recoveryRequired: true,
      updatedAt: new Date().toISOString(),
    });
  }
}

void resumePersistedTranslationJobs();
chrome.runtime.onStartup?.addListener(() => { void resumePersistedTranslationJobs(); });

// MV3 workers may be suspended while a provider request is in flight.  The
// durable job plus task-input records make resumption idempotent; an alarm is
// the wake-up path when the browser starts the worker again without a new
// side-panel message.
async function ensureResumeAlarm() {
  if (!chrome.alarms?.create) return;
  try {
    await chrome.alarms.create(RESUME_ALARM, { periodInMinutes: 0.5 });
  } catch {
    // Older Chromium builds may reject a sub-minute period.  Startup and the
    // next user action still provide a safe recovery path in that case.
  }
}

void ensureResumeAlarm();
chrome.runtime.onStartup?.addListener(() => { void ensureResumeAlarm(); });
chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm.name === RESUME_ALARM) void resumePersistedTranslationJobs();
});

async function webAppUrl() {
  const stored = await chrome.storage.local.get(['readerPlatformUrl']);
  const value = typeof stored.readerPlatformUrl === 'string' ? stored.readerPlatformUrl.trim() : '';
  return resolvePlatformOrigin(value);
}

function base64Url(bytes) {
  let binary = '';
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

async function makePkce() {
  const raw = new Uint8Array(32);
  crypto.getRandomValues(raw);
  const verifier = base64Url(raw);
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return { verifier, challenge: base64Url(new Uint8Array(digest)), state: base64Url(crypto.getRandomValues(new Uint8Array(16))) };
}

async function createReaderMenus() {
  await initializeLocale();
  chrome.contextMenus?.removeAll(() => {
    for (const [id, title, contexts] of [
      ['image', '图示 · 解读与提问', ['image']],
      ['ask', '对话 · 针对选段提问', ['selection']],
      ['explain', '解释 · 理解选段', ['selection']],
      ['translate', '翻译 · 选段', ['selection']],
      ['save', '收藏 · 保存摘录', ['selection']],
      ['chat', '对话 · 打开阅读助手', ['page']],
      ['summary', '总结 · 整篇文章', ['page']],
      ['translate-page', '翻译 · 整篇文章', ['page']],
    ]) chrome.contextMenus.create({ id: `reader:${id}`, title: t(title), contexts });
    chrome.contextMenus.create({ id: 'reader:toggle-paragraph', title: t('查看这一段原文 / 译文'), contexts: ['page', 'selection'], visible: false });
  });
}
chrome.runtime.onInstalled.addListener(createReaderMenus);
chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') void resumePendingInstall(chrome).catch(() => {});
});
chrome.runtime.onStartup.addListener(createReaderMenus);
chrome.storage.onChanged.addListener((changes, area) => { if (area === 'local' && changes.readerUiLanguage) void createReaderMenus(); });
chrome.contextMenus?.onClicked.addListener((info, tab) => {
  if (!String(info.menuItemId).startsWith('reader:') || !Number.isInteger(tab?.id)) return;
  if (info.menuItemId === 'reader:toggle-paragraph') {
    if (!info.frameId) void sendToTab(tab.id, { type: 'deep-research:toggle-paragraph' });
    return;
  }
  void chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  if (info.menuItemId === 'reader:image') {
    if (!info.frameId && typeof info.srcUrl === 'string') void activateTabForReading(tab, { engageWindow: true }).then(() => sendToTab(tab.id, { type: 'deep-research:select-image', src: info.srcUrl }));
    return;
  }
  const action = String(info.menuItemId).slice(7).replace('translate-page', 'translate');
  void activateTabForReading(tab, { engageWindow: true }).then(() => sendToTab(tab.id, { type: 'deep-research:context-action', action }));
});

chrome.action.onClicked.addListener((tab) => {
  if (tab.id === undefined || tab.windowId === undefined) return;

  // Chrome requires sidePanel.open() to run synchronously in the action's
  // user-gesture handler. Calling it after an awaited script injection loses
  // that gesture and leaves the page injected but the panel closed.
  const panelOpen = chrome.sidePanel.open({ windowId: tab.windowId }).catch((error) => {
    console.warn('Deep Research could not open the side panel', error);
  });
  void panelOpen;
  void activateTabForReading(tab, { engageWindow: true });
});

// A side panel is scoped to a window, while its content is scoped to the
// active tab. Clear stale evidence immediately when the user changes tabs.
// Injection on the new tab is the second, explicit stage of startup: it runs
// only for a window that the user already engaged with the toolbar action and
// never requests a new host permission from a background event.
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  chrome.contextMenus?.update('reader:toggle-paragraph', { visible: false }, () => void chrome.runtime.lastError);
  void (async () => {
    if (!(await isReadingWindow(windowId))) return;
    cancelTranslationJobsExceptTab(tabId);
    chrome.runtime.sendMessage({ type: 'deep-research:clear-page' }).catch(() => {});
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const activation = await activateTabForReading(tab);
    if (!activation.ok) return;
    chrome.storage.session.get([`readerContext:${tabId}`]).then((stored) => {
      const context = stored[`readerContext:${tabId}`];
      if (context) chrome.runtime.sendMessage({ ...context, tabId, windowId }).catch(() => {});
    }).catch(() => {});
  })();
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status !== 'complete' || !tab?.active || !Number.isInteger(tab.windowId)) return;
  void (async () => {
    if (!(await isReadingWindow(tab.windowId))) return;
    await activateTabForReading(tab);
  })();
});

chrome.windows?.onRemoved?.addListener((windowId) => {
  readingWindows.delete(windowId);
  chrome.storage.session?.remove?.(readingWindowKey(windowId)).catch?.(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  cancelTranslationJobsForTab(tabId, { preserveForRecovery: true });
  void cancelPersistedJobsForTab(tabId);
  // Page context is intentionally session-only. Remove orphaned tab entries
  // immediately instead of waiting for the browser session to end.
  chrome.storage.session.remove(`readerContext:${tabId}`).catch(() => {});
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === 'deep-research:open-reader-source') {
    const platformOrigin = getTrustedReaderPlatformOrigin(sender);
    const sourceTab = sender.tab;
    const sourceUrl = validateRadarSourceUrl(message.url, platformOrigin);
    if (!platformOrigin || sender.frameId !== 0 || !Number.isInteger(sourceTab?.id)
      || !Number.isInteger(sourceTab?.windowId) || !sourceUrl) {
      sendResponse?.({ ok: false, reason: 'invalid-request' });
      return false;
    }

    // This message is sent synchronously from the platform bridge's trusted
    // click listener. Open the native panel before any async work consumes
    // Chrome's user gesture, then navigate the same window to the article.
    let panelOpening;
    try {
      panelOpening = chrome.sidePanel.open({ windowId: sourceTab.windowId });
    } catch {
      sendResponse?.({ ok: false, reason: 'panel-unavailable' });
      return false;
    }
    void Promise.resolve(panelOpening).then(async () => {
      await markReadingWindow(sourceTab.windowId);
      const articleTab = await chrome.tabs.create({
        url: sourceUrl,
        windowId: sourceTab.windowId,
        active: true,
      });
      sendResponse?.({ ok: true, tabId: articleTab.id });
    }).catch(() => {
      sendResponse?.({ ok: false, reason: 'launch-failed' });
    });
    return true;
  }
  if (message?.type === 'deep-research:open-panel') {
    const tab = sender.tab;
    if (!tab || !Number.isInteger(tab.id) || !Number.isInteger(tab.windowId)) {
      sendResponse?.({ ok: false, reason: 'unsupported' });
      return false;
    }
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sendResponse?.(result);
    };
    // Already-open panels can leave Chrome's promise pending. Bound the
    // response channel and let the page offer the toolbar fallback.
    const timer = setTimeout(() => finish({ ok: false, reason: 'panel-timeout' }), 4000);
    try {
      Promise.resolve(chrome.sidePanel.open({ windowId: tab.windowId }))
        .then(() => finish({ ok: true }))
        .catch(() => finish({ ok: false, reason: 'panel-unavailable' }));
    } catch { finish({ ok: false, reason: 'panel-unavailable' }); }
    void activateTabForReading(tab, { engageWindow: true });
    return true;
  }
  if (message?.type === 'deep-research:activate-current-page') {
    const requestedTabId = Number.isInteger(message.tabId) ? message.tabId : sender.tab?.id;
    if (!Number.isInteger(requestedTabId)) {
      sendResponse?.({ ok: false, reason: 'unsupported', error: '没有找到当前页面' });
      return false;
    }
    chrome.tabs.get(requestedTabId).then((tab) => activateTabForReading(tab, { engageWindow: true }))
      .then((result) => sendResponse?.(result))
      .catch((error) => sendResponse?.({ ok: false, reason: activationReason({}), error: error instanceof Error ? error.message : '页面无法启用阅读' }));
    return true;
  }
  if (message?.type === 'deep-research:record-usage') {
    if (sender.id !== chrome.runtime.id || !message.event || typeof message.event !== 'object') {
      sendResponse?.({ ok: false, error: 'invalid-usage-event' });
      return false;
    }
    void recordReaderUsage(message.event)
      .then(usage => sendResponse?.({ ok: true, usage }))
      .catch(() => sendResponse?.({ ok: false, error: 'usage-storage-unavailable' }));
    return true;
  }
  if (message?.type === 'deep-research:translation-start') {
    if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(''))) {
      sendResponse?.({ ok: false, error: 'untrusted-translation-sender' }); return false;
    }
    const jobId = typeof message.jobId === 'string' ? message.jobId : '';
    const tabId = Number.isInteger(message.tabId) ? message.tabId : sender.tab?.id;
    if (!jobId || !message.context?.url || !Number.isInteger(tabId)) {
      sendResponse?.({ ok: false, error: '翻译任务缺少页面上下文' });
      return false;
    }
    void executeTranslationJob({
      jobId,
      tabId,
      context: message.context,
      reapply: Boolean(message.reapply),
      glossaryPrompt: typeof message.glossaryPrompt === 'string' ? message.glossaryPrompt : undefined,
      translationModel: typeof message.translationModel === 'string' ? message.translationModel : undefined,
    });
    sendResponse?.({ ok: true });
    return true;
  }
  if (message?.type === 'deep-research:translation-cancel') {
    if (typeof message.jobId === 'string') cancelTranslationJob(message.jobId);
    sendResponse?.({ ok: true });
    return true;
  }
  if (message?.type === 'deep-research:connect') {
    Promise.all([makePkce(), webAppUrl()]).then(async ([pkce, baseUrl]) => {
      const { verifier, challenge, state } = pkce;
      const redirect = chrome.runtime.getURL('callback.html');
      await chrome.storage.session.set({ readerPkce: { verifier, state, redirect } });
      const url = `${baseUrl}/reading/connect?redirect=${encodeURIComponent(redirect)}&code_challenge=${encodeURIComponent(challenge)}&code_challenge_method=S256&state=${encodeURIComponent(state)}`;
      await chrome.tabs.create({ url });
      sendResponse?.({ ok: true });
    }).catch((error) => {
      sendResponse?.({ ok: false, message: error instanceof Error ? error.message : '无法打开平台授权页' });
    });
    return true;
  }
  if (message?.type === 'deep-research:disconnect') {
    chrome.storage.local
      .get(['readerToken', 'readerTokenOrigin', 'readerPlatformUrl'])
      .then(async (stored) => {
        const origin = resolvePlatformOrigin(
          stored?.readerTokenOrigin || stored?.readerPlatformUrl || (await webAppUrl()),
        );
        if (stored?.readerToken) {
          await fetch(`${origin}/api/reading/token/revoke`, {
            method: 'POST',
            headers: { authorization: `Bearer ${stored.readerToken}` },
          }).catch(() => {});
        }
        await chrome.storage.local.remove(['readerToken', 'readerTokenOrigin']).catch(() => {});
        chrome.runtime
          .sendMessage({ type: 'deep-research:connection-state', connected: false, status: '已断开平台连接' })
          .catch(() => {});
        sendResponse?.({ ok: true });
      })
      .catch((error) => {
        sendResponse?.({ ok: false, message: error instanceof Error ? error.message : '断开平台连接失败' });
      });
    return true;
  }
  if (message?.type === 'deep-research:exchange-code') {
    const code = typeof message.code === 'string' ? message.code : '';
    const state = typeof message.state === 'string' ? message.state : '';
    if (!code || !state) {
      sendResponse?.({ ok: false, message: '授权参数无效，请重新连接' });
      return false;
    }
    Promise.all([chrome.storage.session.get(['readerPkce']), webAppUrl()]).then(async ([{ readerPkce }, baseUrl]) => {
      if (!readerPkce || readerPkce.state !== state || !readerPkce.verifier || !readerPkce.redirect) {
        throw new Error('授权状态无效或已过期，请重新连接');
      }
      const response = await fetch(`${baseUrl}/api/reading/token/exchange`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, redirect: readerPkce.redirect, code_verifier: readerPkce.verifier }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.token) throw new Error(payload.message || '授权交换失败');
      await chrome.storage.local.set({ readerToken: payload.token, readerTokenOrigin: baseUrl });
      await chrome.storage.session.remove('readerPkce');
      chrome.runtime.sendMessage({ type: 'deep-research:connection-state', connected: true }).catch(() => {});
      sendResponse?.({ ok: true });
    }).catch((error) => {
      const failure = error instanceof Error ? error.message : '平台授权失败，请重新连接';
      chrome.runtime.sendMessage({
        type: 'deep-research:connection-state',
        connected: false,
        status: failure,
      }).catch(() => {});
      console.warn('Deep Research authorization exchange failed', error);
      sendResponse?.({ ok: false, message: failure });
    });
    return true;
  }
  if (message?.type === 'deep-research:from-page') {
    const pageTabId = sender.tab?.id;
    const pagePayload = message.payload;
    if (pagePayload?.type === 'deep-research:paragraph-menu') {
      if (Number.isInteger(pageTabId) && !sender.frameId && sender.tab.active) {
        const properties = { visible: Boolean(pagePayload.available) };
        // Hiding an unavailable action must retain its last direction. Use the
        // sender's tab snapshot so updates keep message order before Chrome
        // snapshots the native menu; an async tabs.get can reorder hover events.
        if (pagePayload.available) properties.title = t(pagePayload.showingTranslation ? '查看这一段原文' : '查看这一段译文');
        chrome.contextMenus?.update('reader:toggle-paragraph', properties, () => void chrome.runtime.lastError);
      }
      return false;
    }
    if (pageTabId !== undefined && (
      pagePayload?.type === 'deep-research:page-context'
      || pagePayload?.type === 'deep-research:selection'
    )) {
      // Side-panel documents can be recreated while the worker is idle. Keep
      // only the current tab's transient context in session storage; it is
      // cleared by tab switches and never enters the product database.
      chrome.storage.session.set({ [`readerContext:${pageTabId}`]: pagePayload }).catch(() => {});
    }
    const forwarded = {
      type: message.payload?.type || 'deep-research:selection',
      ...message.payload,
      tabId: sender.tab?.id,
      windowId: sender.tab?.windowId,
    };
    // Opening the native panel is best-effort.  In automation or after the
    // panel is already open, Chrome may leave that Promise pending because the
    // message no longer carries a toolbar user gesture.  The page context must
    // still be forwarded immediately; otherwise clicking a figure appears to
    // do nothing and the image discussion scope is lost.
    if (['deep-research:image-action', 'deep-research:selection-action', 'deep-research:quick-promote'].includes(message.payload?.type) && sender.tab?.windowId !== undefined) {
      try {
        chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
      } catch {
        // Some Chromium builds throw synchronously when the gesture is stale.
      }
    }
    // Inactive articles still emit mutation and reading-progress messages.
    // Keep their cached context, but never let them replace the visible tab.
    if (pageTabId !== undefined) {
      chrome.tabs.query({ active: true, windowId: sender.tab.windowId }).then(([activeTab]) => {
        const extBase = typeof chrome.runtime?.getURL === 'function' ? chrome.runtime.getURL('') : '';
        const activeIsExtensionUi =
          Boolean(extBase) &&
          typeof activeTab?.url === 'string' &&
          activeTab.url.startsWith(extBase) &&
          !(typeof isBundledDemoUrl === 'function' && isBundledDemoUrl(activeTab.url, `${extBase}demo.html`));
        if (activeTab?.id !== pageTabId && !activeIsExtensionUi) return;
        if (['deep-research:selection-action', 'deep-research:quick-promote'].includes(forwarded.type) && forwarded.context?.selection?.quote) {
          const pending = { ...forwarded, actionId: crypto.randomUUID(), createdAt: Date.now() };
          void chrome.storage.session.set({ readerPendingSelectionAction: pending }).then(() => chrome.runtime.sendMessage(pending)).catch(() => {});
        } else chrome.runtime.sendMessage(forwarded).catch(() => {});
      }).catch(() => {});
    }
    return;
  }
  if (message?.type === 'deep-research:selection-action') {
    if (sender.tab?.windowId !== undefined) chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'deep-research:selection-action', action: message.action }).catch(() => {});
    return;
  }
  if (message?.type === 'deep-research:quick-selection-action') {
    const action = message.action === 'translate' ? 'translate' : message.action === 'explain' ? 'explain' : '';
    const rawContext = message.context;
    if (!action || !rawContext?.selection?.quote) {
      sendResponse?.({ ok: false, error: '缺少选段上下文' });
      return false;
    }
    void (async () => {
      try {
        await initializeLocale().catch(() => {});
        const uiLanguage = typeof getUiLanguage === 'function' ? getUiLanguage() : 'zh-CN';
        const boundedContext = boundTaskContext({ ...rawContext, scope: 'selection' });
        const mode = await readerStore.getSetting('readingMode', 'local').catch(() => 'local');
        if (mode === 'platform') {
          const origin = await webAppUrl();
          const stored = await chrome.storage.local.get(['readerToken', 'readerTokenOrigin', 'readerPlatformUrl']);
          if (!stored.readerToken || !tokenBoundToOrigin(stored.readerTokenOrigin || stored.readerPlatformUrl, origin)) {
            throw new Error('平台连接已失效，请重新连接');
          }
          const targetPref = await readerStore.getSetting('translationLanguage', 'interface').catch(() => 'interface');
          const resolvedLang = action === 'translate' ? resolveTranslationLanguage(targetPref, uiLanguage) : uiLanguage;
          const res = await requestPlatformAnswer(boundedContext, '', 'selection', {
            action,
            platformUrl: origin,
            language: resolvedLang,
            replyLanguage: action === 'translate' ? resolvedLang : uiLanguage,
            history: [],
          });
          sendResponse?.({
            ok: true,
            result: {
              action,
              answer: res?.answer || '',
              text: res?.answer || '',
              evidence: Array.isArray(res?.evidence) ? res.evidence : [],
              warnings: Array.isArray(res?.warnings) ? res.warnings : [],
            },
          });
          return;
        }
        const provider = await loadProvider();
        if (!providerReady(provider)) {
          throw new Error('请先在设置中配置阅读模型，或连接调研平台');
        }
        if (action === 'translate') {
          const targetPref = await readerStore.getSetting('translationLanguage', 'interface').catch(() => 'interface');
          const resolvedLang = resolveTranslationLanguage(targetPref, uiLanguage);
          const config = await translationConfiguration({ ...boundedContext, targetLanguage: resolvedLang }, {});
          const readingProvider = {
            ...provider,
            ...(config.translationModel ? { model: config.translationModel } : {}),
            language: resolvedLang,
          };
          const [translated] = await translateBlocks(
            readingProvider,
            makeDocument(boundedContext),
            [{ id: 'selection', text: boundedContext.selection.quote, kind: 'text' }],
            { glossaryPrompt: config.glossaryPrompt },
          );
          if (translated?.error || !translated?.text) {
            throw new Error(translated?.error || '选段翻译失败');
          }
          sendResponse?.({
            ok: true,
            result: {
              action: 'translate',
              answer: translated.text,
              text: translated.text,
              evidence: [],
              warnings: [],
            },
          });
          return;
        }
        const explained = await explainSelection(
          { ...provider, language: uiLanguage },
          { ...boundedContext, scope: 'selection' },
          '',
          [],
          { maxTokens: 1500, replyLanguage: uiLanguage },
        );
        sendResponse?.({
          ok: true,
          result: {
            action: 'explain',
            answer: explained?.answer || '',
            text: explained?.answer || '',
            evidence: Array.isArray(explained?.evidence) ? explained.evidence : [],
            warnings: Array.isArray(explained?.warnings) ? explained.warnings : [],
          },
        });
      } catch (error) {
        sendResponse?.({
          ok: false,
          error: error instanceof Error ? error.message : '快速操作失败，请重试',
        });
      }
    })();
    return true;
  }
  if (message?.type === 'deep-research:quick-saved') {
    if (message.saved) return false;
    const context = message.context;
    const quickResult = message.quickResult || null;
    if (!context?.url || !context?.selection?.quote) {
      sendResponse?.({ ok: false, error: '缺少选段上下文' });
      return false;
    }
    void (async () => {
      try {
        const rawRadarId = context.radarSummaryId || context.entrySummaryId || '';
        const radarSummaryId = (typeof readerStore.normalizeRadarSummaryId === 'function'
          ? readerStore.normalizeRadarSummaryId(rawRadarId)
          : '') || undefined;
        const documentVersion = context.contentHash ?? null;
        let saved = await readerStore.saveInsight({
          url: context.url,
          title: context.title || context.url,
          quote: context.selection.quote,
          note: '',
          ...(quickResult?.answer ? { aiAnswer: String(quickResult.answer) } : {}),
          tags: [],
          anchor: context.selection,
          document: {
            url: context.url,
            title: context.title || context.url,
            version: documentVersion,
          },
          documentVersion,
          highlight: true,
          ...(radarSummaryId ? { radarSummaryId } : {}),
        });
        try {
          const [mode, syncPrefs] = await Promise.all([
            readerStore.getSetting('readingMode', 'local').catch(() => 'local'),
            readerStore.getSetting('syncPrefs', { remoteKnowledgeSync: true }).catch(() => ({ remoteKnowledgeSync: true })),
          ]);
          if (mode === 'platform' && syncPrefs?.remoteKnowledgeSync !== false) {
            const origin = await webAppUrl();
            const stored = await chrome.storage.local.get(['readerToken', 'readerTokenOrigin', 'readerPlatformUrl']);
            if (stored.readerToken && tokenBoundToOrigin(stored.readerTokenOrigin || stored.readerPlatformUrl, origin)) {
              const payload = {
                idempotencyKey: saved.id,
                url: saved.url,
                title: saved.title,
                quote: saved.quote,
                note: saved.note || '',
                ...(saved.aiAnswer ? { aiAnswer: saved.aiAnswer } : {}),
                ...(saved.anchor ? { anchor: saved.anchor } : {}),
                tags: Array.isArray(saved.tags) ? saved.tags : [],
                ...(radarSummaryId ? { radarSummaryId } : {}),
              };
              const headers = { 'content-type': 'application/json', authorization: `Bearer ${stored.readerToken}` };
              let response = await fetch(`${origin}/api/reading/save`, { method: 'POST', headers, body: JSON.stringify(payload) });
              let body = response.ok ? await response.json().catch(() => ({})) : {};
              if (response.ok && body?.deduplicated) {
                response = await fetch(`${origin}/api/reading/save`, { method: 'PUT', headers, body: JSON.stringify(payload) });
                body = response.ok ? await response.json().catch(() => ({})) : {};
              }
              if (response.ok && body?.draft?.id) {
                const draftId = String(body.draft.id);
                const linked = await readerStore.linkInsightToPlatform?.(saved.id, draftId, origin).catch(() => null);
                saved = linked || { ...saved, source: 'synced', platformResearchId: draftId, platformOrigin: origin };
              }
            }
          }
        } catch {
          // Remote sync is best-effort when sidepanel is closed; local record remains saved.
        }
        void sendWorkerEvent({
          type: 'deep-research:quick-saved',
          saved,
          context,
          quickResult,
          tabId: sender.tab?.id,
          windowId: sender.tab?.windowId,
        });
        sendResponse?.({ ok: true, saved });
      } catch (error) {
        sendResponse?.({ ok: false, error: error instanceof Error ? error.message : '保存失败' });
      }
    })();
    return true;
  }
  if (message?.type === 'deep-research:page-action') {
    const action = typeof message.action === 'string' ? message.action : '';
    if (!action) return;
    const pending = {
      action,
      tabId: Number.isInteger(sender.tab?.id) ? sender.tab.id : null,
      windowId: Number.isInteger(sender.tab?.windowId) ? sender.tab.windowId : null,
      createdAt: Date.now(),
    };
    const pendingWrite = chrome.storage.session?.set?.({ readerPendingPageAction: pending });
    pendingWrite?.catch?.(() => {});
    if (sender.tab?.windowId !== undefined) chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
    chrome.runtime.sendMessage({ type: 'deep-research:page-action', ...pending }).catch(() => {});
    return;
  }
  if (message?.type === 'deep-research:to-page') {
    const respond = (result) => sendResponse?.(result || { ok: false });
    const deliver = (tabId) => chrome.tabs.sendMessage(tabId, message.payload)
      .then(respond).catch(() => respond({ ok: false }));
    if (Number.isInteger(message.tabId) && sender.url?.startsWith(chrome.runtime.getURL('sidepanel.html'))) {
      void deliver(message.tabId);
      return true;
    }
    chrome.tabs.query({ active: true, lastFocusedWindow: true }).then(([tab]) => {
      if (tab?.id) return deliver(tab.id);
      respond({ ok: false });
    }).catch(() => respond({ ok: false }));
    return true;
  }
});
