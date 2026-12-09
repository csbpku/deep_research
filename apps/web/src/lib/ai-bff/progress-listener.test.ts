import { afterEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ clients: [] as Array<{
  handlers: Record<string, (event?: unknown) => void>; query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}> }));
vi.mock('pg', () => ({ Client: class {
  handlers: Record<string, (event?: unknown) => void> = {};
  query = vi.fn(async () => ({}));
  end = vi.fn(async () => { this.handlers.end?.(); });
  constructor() { state.clients.push(this); }
  on(event: string, callback: (event?: unknown) => void) { this.handlers[event] = callback; }
  async connect() {}
} }));
import { ProgressListener } from './progress-listener';
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); state.clients.length = 0; });
it('fans out with one connection and sweeps after reconnect without leaking the previous connection', async () => {
  vi.stubEnv('DATABASE_URL', 'postgresql://fixture:fixture@127.0.0.1:1/fixture?connection_limit=10');
  vi.useFakeTimers();
  const listener = new ProgressListener();
  const a = vi.fn(), b = vi.fn();
  const stopA = listener.subscribe('one', a), stopB = listener.subscribe('two', b);
  await vi.advanceTimersByTimeAsync(0);
  expect(state.clients).toHaveLength(1);
  expect(state.clients[0].query).toHaveBeenCalledWith('LISTEN ai_job_progress');
  a.mockClear(); b.mockClear();
  state.clients[0].handlers.notification({ channel: 'ai_job_progress', payload: 'one' });
  expect(a).toHaveBeenCalledTimes(1); expect(b).not.toHaveBeenCalled();
  state.clients[0].handlers.error(new Error('socket lost'));
  expect(state.clients[0].end).toHaveBeenCalledTimes(1);
  a.mockClear(); b.mockClear();
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.clients).toHaveLength(2);
  expect(a).toHaveBeenCalledTimes(1); expect(b).toHaveBeenCalledTimes(1);
  stopA(); stopB();
  expect(state.clients[1].end).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(state.clients).toHaveLength(2);
});
