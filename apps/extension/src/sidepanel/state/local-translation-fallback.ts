import { readerStore } from '../../lib/reader-store.js';
import {
  applyTextTranslations,
  loadProvider,
  makeDocument,
  mergeProcessedIds,
  mergeTranslationFailures,
  providerReady,
  translateBlocks,
  translateImage,
} from '../../lib/reader-core.js';
import {
  platformTranslationProvider,
  translatePlatformImage,
} from '../../lib/platform-translation.js';
import { glossaryPrompt as buildGlossaryPrompt, parseGlossary } from '../../lib/glossary.js';
import { getUiLanguage, t } from '../../lib/i18n.js';
import { resolvePlatformOrigin } from '../../lib/platform-config.js';
import type {
  FailedTranslationItem,
  TranslationMode,
  TranslationProgressState,
  ToastTone,
} from './ReaderContext.tsx';

export interface LocalTranslationFallbackParams {
  jobId: string;
  tabId: number | null;
  mode: TranslationMode;
  bounded: any;
  resolvedLang: string;
  isPlatform: boolean;
  platformOrigin: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  sendToPage: (
    payload: Record<string, unknown>,
    explicitTabId?: number | null,
  ) => Promise<any>;
  onProgress: (progress: TranslationProgressState) => void;
  onToast: (message: string, tone?: ToastTone) => void;
}

function isAbortError(error: unknown, signal: AbortSignal): boolean {
  return (
    signal.aborted ||
    (typeof error === 'object' && error !== null && (error as any).name === 'AbortError')
  );
}

/**
 * Execute whole-article translation locally inside the side panel when the
 * MV3 background worker rejects or cannot accept `deep-research:translation-start`.
 */
export async function runLocalTranslationFallback(
  params: LocalTranslationFallbackParams,
): Promise<void> {
  const {
    jobId,
    tabId,
    mode,
    bounded,
    resolvedLang,
    isPlatform,
    platformOrigin,
    signal,
    isCurrent,
    sendToPage,
    onProgress,
    onToast,
  } = params;

  const chrome = (globalThis as any).chrome;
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

  let textDone = Math.max(
    Number(persisted?.textDone) || 0,
    Array.isArray(persisted?.processedTextIds) ? persisted.processedTextIds.length : 0,
  );
  let imageDone = Math.max(
    Number(persisted?.imageDone) || 0,
    Array.isArray(persisted?.processedImageIds) ? persisted.processedImageIds.length : 0,
  );

  try {
    let baseProvider: any = null;
    if (isPlatform) {
      const storedAuth = await chrome?.storage?.local
        ?.get?.(['readerToken', 'readerPlatformUrl'])
        .catch(() => ({}));
      const token = String(storedAuth?.readerToken || '');
      const origin = resolvePlatformOrigin(
        String(storedAuth?.readerPlatformUrl || platformOrigin || ''),
      );
      if (token) {
        baseProvider = await platformTranslationProvider(origin, token, resolvedLang, signal);
      }
    } else {
      baseProvider = await loadProvider().catch(() => null);
    }

    if (!providerReady(baseProvider)) {
      throw new Error(t('请先配置可用阅读模型后再开启全文翻译。'));
    }

    const [storedGlossary, storedTranslationModel] = await Promise.all([
      typeof readerStore.getSetting === 'function'
        ? readerStore.getSetting('glossary').catch(() => '')
        : Promise.resolve(''),
      typeof readerStore.getSetting === 'function'
        ? readerStore.getSetting('translationModel').catch(() => '')
        : Promise.resolve(''),
    ]);

    const glossaryPromptText = buildGlossaryPrompt(
      parseGlossary(typeof storedGlossary === 'string' ? storedGlossary : ''),
      resolvedLang || getUiLanguage(),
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

    const emitProgress = (patch: Partial<TranslationProgressState>) => {
      if (!isCurrent()) return;
      onProgress({
        jobId,
        status: 'running',
        textDone,
        textTotal,
        imageDone,
        imageTotal,
        targetLanguage: resolvedLang,
        failedItems: reconciledFailures,
        ...patch,
      });
    };

    emitProgress({ status: 'running' });

    const sendTranslationsToTab = (payload: Record<string, unknown>) =>
      sendToPage({ ...payload, documentUrl: bounded.url }, tabId);

    const translations: any[] = await translateBlocks(readingProvider, doc, translatableBlocks, {
      signal,
      glossaryPrompt: glossaryPromptText,
      onResult: async (item: any) => {
        if (!isCurrent() || !item?.text) return;
        await applyTextTranslations(
          [{ ...item, targetLanguage: resolvedLang }],
          sendTranslationsToTab,
        );
      },
      onProgress: (done: number) => {
        textDone = Math.max(textDone, done + skippedCodeBlocks);
        emitProgress({ status: 'running', textDone });
      },
    });

    if (!isCurrent()) return;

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
    textDone = Math.max(textDone, processedTextIds.length);

    const imageTranslations: any[] = [];
    let processedImageIds: string[] = Array.isArray(persisted?.processedImageIds)
      ? [...persisted.processedImageIds]
      : [];

    for (const image of images) {
      if (signal.aborted || !isCurrent()) {
        throw new DOMException(t('翻译已取消'), 'AbortError');
      }
      try {
        const translated = await (visionProvider.platform
          ? translatePlatformImage(visionProvider, doc, image, { signal })
          : translateImage(visionProvider, doc, image, {
              signal,
              fetchImageBytes: true,
            }));
        if (signal.aborted || !isCurrent()) {
          throw new DOMException(t('翻译已取消'), 'AbortError');
        }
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
        if (isAbortError(error, signal)) throw error;
        if ([401, 403, 404, 429].includes((error as any)?.status)) throw error;
        imageTranslations.push({
          ...image,
          regions: [],
          confidence: 0,
          note: error instanceof Error ? error.message : t('图片翻译失败'),
        });
      }
      processedImageIds = mergeProcessedIds(processedImageIds, [image.id]);
      imageDone = Math.max(imageDone, processedImageIds.length);
      emitProgress({ status: 'running', textDone, imageDone });
    }

    if (!isCurrent()) return;

    const currentFailures: FailedTranslationItem[] = [
      ...translations
        .filter((item) => item?.error)
        .map((item) => ({
          id: String(item.id),
          kind: 'text' as const,
          error: String(item.error),
        })),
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
          textDone,
          textTotal,
          imageDone,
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

    if (!isCurrent()) return;
    onProgress({
      jobId,
      status: finalStatus,
      textDone,
      textTotal,
      imageDone,
      imageTotal,
      targetLanguage: resolvedLang,
      failedItems: failures,
    });
    onToast(
      failures.length ? t('翻译未完成，可重试') : t('全文翻译完成。'),
      failures.length ? 'warning' : 'success',
    );
  } catch (error) {
    if (isAbortError(error, signal)) {
      return;
    }
    const message = error instanceof Error ? error.message : t('全文翻译失败');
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
          status: 'failed',
          textDone,
          textTotal,
          imageDone,
          imageTotal,
          failedItems: reconciledFailures,
          error: message,
          workerManaged: false,
          recoveryRequired: false,
          updatedAt: new Date().toISOString(),
        })
        .catch(() => {});
    }
    if (!isCurrent()) return;
    onProgress({
      jobId,
      status: 'failed',
      textDone,
      textTotal,
      imageDone,
      imageTotal,
      targetLanguage: resolvedLang,
      failedItems: reconciledFailures,
      error: message,
    });
    onToast(message, 'error');
  }
}
