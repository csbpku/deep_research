import { test, expect } from '@playwright/test';

const jobId = 'b0000000-0000-4000-8000-000000000001';
const job = {
  jobId, topic: 'Event driven fixture', status: 'stored', finalStatus: 'running', currentStep: 'search',
  sourcesCount: 0, partialSourcesCount: 0, failedSourcesCount: 0, draftResearchId: null,
  reportType: 'research_report', outputText: null, artifact: null, sources: [], review: null, reviewRun: null,
};

test('SSE suppresses both polling observers; disconnect resumes progress ETag reads', async ({ page }) => {
  await page.clock.install();
  await page.addInitScript(({ job, jobId }) => {
    const runtime = window as typeof window & { __closeProgress?: () => void; __streamOpen?: boolean };
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof Request ? input.url : input.toString();
      if (url.includes(`/api/ai-research/${jobId}/stream`)) {
        return new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(`event: progress\ndata: ${JSON.stringify(job)}\n\n`));
            runtime.__streamOpen = true;
            runtime.__closeProgress = () => { runtime.__streamOpen = false; controller.close(); };
          },
        }), { headers: { 'content-type': 'text/event-stream' } });
      }
      return original(input, init);
    };
  }, { job, jobId });
  await page.route('**/api/auth/session', route => route.fulfill({ json: { user: {
    id: 'a0000000-0000-4000-8000-000000000001', name: 'Fixture', email: 'fixture@e2e.local', role: 'member', disabledAt: null,
  } } }));
  await page.route('**/api/ai-research/conversations**', route => route.fulfill({ json: { items: [], total: 0 } }));
  await page.route('**/api/ai-research/jobs*', route => route.fulfill({ json: { items: [], total: 0 } }));
  let full = 0;
  const conditional: Array<string | undefined> = [];
  await page.route(`**/api/ai-research/${jobId}*`, route => {
    if (new URL(route.request().url()).searchParams.get('view') === 'progress') {
      const etag = route.request().headers()['if-none-match'];
      conditional.push(etag);
      return etag === '"fixture-progress"'
        ? route.fulfill({ status: 304, headers: { etag: '"fixture-progress"' } })
        : route.fulfill({ json: job, headers: { etag: '"fixture-progress"' } });
    }
    full++;
    return route.fulfill({ json: job });
  });
  await page.goto(`/ai-research?job=${jobId}`);
  await expect.poll(() => page.evaluate(() => (window as typeof window & { __streamOpen?: boolean }).__streamOpen)).toBe(true);
  await page.waitForTimeout(100);
  const initialFull = full;
  await page.clock.fastForward(6_000);
  expect(full).toBe(initialFull);
  expect(conditional).toHaveLength(0);
  await page.evaluate(() => (window as typeof window & { __closeProgress?: () => void }).__closeProgress?.());
  // Let the stream reader's completion publish React state before moving its timer.
  await page.waitForTimeout(100);
  await page.clock.fastForward(5_100);
  await expect.poll(() => conditional.length).toBe(1);
  await page.clock.fastForward(5_100);
  await expect.poll(() => conditional.length).toBe(2);
  expect(conditional[1]).toBe('"fixture-progress"');
  expect(full).toBe(initialFull);
});
