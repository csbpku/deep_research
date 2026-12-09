import { translateImage, translateBlocks } from './reader-core.js';

export async function platformTranslationProvider(origin, token, language, signal) {
  const response = await fetch(`${origin}/api/reading/translate`, {
    headers: { authorization: `Bearer ${token}` }, signal,
  });
  if (!response.ok) { const error = new Error('平台连接已失效或翻译服务不可用'); error.status = response.status; throw error; }
  const profile = await response.json();
  if (typeof profile.cacheIdentity !== 'string' || !profile.cacheIdentity) throw new Error('平台未返回翻译模型标识');
  // Credentials are scoped to this invocation and never put into taskInputs.
  return { platform: true, baseUrl: origin, apiKey: token, model: profile.cacheIdentity, visionModel: profile.visionCacheIdentity || '', language, visionReady: true };
}

export function translatePlatformImage(provider, document, image, options = {}) {
  if (!provider.visionModel) throw new Error('平台未返回视觉模型缓存标识，请更新平台后重试');
  return translateImage(provider, document, image, {
    ...options, fetchImageBytes: true, requireImageBytes: true,
    requestText: async ({ userPrompt, signal }) => {
      const [translated] = await translateBlocks(provider, document, [{ id: `svg-${image.id}`, text: userPrompt }], { signal });
      if (!translated?.text) throw new Error(translated?.error || 'SVG 图中文字翻译失败');
      return { choices: [{ message: { content: translated.text } }] };
    },
    requestVision: async ({ imageDataUrl, userText, signal }) => {
      const response = await fetch(`${provider.baseUrl}/api/reading/translate-image`, {
        method: 'POST', signal, headers: { 'content-type': 'application/json', authorization: `Bearer ${provider.apiKey}` },
        body: JSON.stringify({ imageDataUrl, alt: String(image.alt || '').slice(0, 500), title: String(document.title || '').slice(0, 300), language: provider.language, retry: Boolean(options.retry || userText.includes('上一轮')) }),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) { const error = new Error(payload.message || '平台图片翻译失败'); error.status = response.status; throw error; }
      return payload;
    },
  });
}
