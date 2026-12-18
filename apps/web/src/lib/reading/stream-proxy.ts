import { aiEngineServiceAuthHeaders } from '../ai-bff/fetch-ai-engine';
import { getWebEnv } from '../env';

/** No body parsing, base64 decoding, tee or replay in the BFF. Auth and CSRF
 * have already run; the engine validates the full image schema and signature.
 * Both directions remain bounded by stream backpressure and one deadline.
 */
export async function proxyReadingStream(
  req: Request, path: string, userId: string, requestId: string,
  options: { body?: string; maxBytes?: number; timeoutMs?: number } = {},
): Promise<Response> {
  if (!/^application\/json(?:;|$)/iu.test(req.headers.get('content-type') || '')) {
    return Response.json({ code: 'VALIDATION_FAILED', message: '请求内容必须为 JSON', requestId }, { status: 400 });
  }
  const maxBytes = options.maxBytes ?? 10 * 1024 * 1024;
  const length = req.headers.get('content-length');
  if (length && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) {
    return Response.json({ code: 'VALIDATION_FAILED', message: '请求图片超过大小上限', requestId }, { status: 413 });
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (req.signal.aborted) abort();
  else req.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, options.timeoutMs ?? 125_000);
  const cleanup = () => { clearTimeout(timer); req.signal.removeEventListener('abort', abort); };
  let bytes = 0;
  const input = options.body ?? req.body?.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, output) {
      bytes += chunk.byteLength;
      if (bytes > maxBytes) throw new Error('reading request exceeds byte limit');
      output.enqueue(chunk);
    },
  }));
  try {
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST', body: input, duplex: 'half', signal: controller.signal,
      headers: {
        'content-type': 'application/json',
        accept: req.headers.get('accept') || 'application/json',
        'x-request-id': requestId,
        'x-reading-user-id': userId,
        ...aiEngineServiceAuthHeaders(),
      },
    };
    const upstream = await fetch(`${getWebEnv().AI_ENGINE_URL.replace(/\/$/u, '')}${path}`, init);
    if (!upstream.body) { cleanup(); return new Response(null, { status: upstream.status }); }
    const reader = upstream.body.getReader();
    const stream = new ReadableStream<Uint8Array>({
      async pull(output) {
        try {
          const result = await reader.read();
          if (result.done) { cleanup(); output.close(); }
          else output.enqueue(result.value);
        } catch (error) { cleanup(); controller.abort(); output.error(error); }
      },
      async cancel(reason) {
        cleanup(); controller.abort(); await reader.cancel(reason).catch(() => undefined);
      },
    });
    return new Response(stream, {
      status: upstream.status,
      headers: {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        'cache-control': 'no-store', 'x-accel-buffering': 'no', 'x-request-id': requestId,
      },
    });
  } catch {
    cleanup(); controller.abort();
    return Response.json({ code: 'AI_ENGINE_UNAVAILABLE', message: 'AI 阅读服务暂时不可用', requestId }, { status: 503 });
  }
}
