import { Client } from 'pg';

/** One dedicated connection per Web process; notifications never carry content. */
export class ProgressListener {
  private client: Client | null = null;
  private connecting = false;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private listeners = new Map<string, Set<() => void>>();
  subscribe(jobId: string, listener: () => void): () => void {
    const callbacks = this.listeners.get(jobId) ?? new Set();
    callbacks.add(listener);
    this.listeners.set(jobId, callbacks);
    void this.connect();
    return () => {
      callbacks.delete(listener);
      if (!callbacks.size) this.listeners.delete(jobId);
      if (!this.listeners.size) {
        if (this.retry) clearTimeout(this.retry);
        this.retry = null;
        const client = this.client;
        this.client = null;
        void client?.end().catch(() => {});
      }
    };
  }
  private sweep() {
    for (const callbacks of this.listeners.values()) for (const wake of callbacks) wake();
  }
  private async connect() {
    if (this.client || this.connecting || !this.listeners.size) return;
    this.connecting = true;
    const url = new URL(process.env.DATABASE_URL!);
    for (const key of ['connection_limit', 'pool_timeout', 'schema', 'pgbouncer']) url.searchParams.delete(key);
    const client = new Client({ connectionString: url.toString(), application_name: 'web-progress-listener',
      connectionTimeoutMillis: 5_000, keepAlive: true, keepAliveInitialDelayMillis: 30_000 });
    const disconnect = () => {
      if (this.client !== client) return;
      this.client = null;
      void client.end().catch(() => {});
      this.sweep();
      if (this.listeners.size && !this.retry) this.retry = setTimeout(() => {
        this.retry = null;
        void this.connect();
      }, 1_000);
    };
    client.on('error', disconnect);
    client.on('end', disconnect);
    client.on('notification', event => {
      if (event.channel === 'ai_job_progress' && event.payload)
        for (const wake of this.listeners.get(event.payload) ?? []) wake();
    });
    this.client = client;
    try {
      await client.connect();
      await client.query('LISTEN ai_job_progress');
      this.sweep(); // closes the subscribe/initial snapshot race, and reconnect loss
    } catch { disconnect(); }
    finally {
      this.connecting = false;
      if (!this.client && this.listeners.size && !this.retry) this.retry = setTimeout(() => {
        this.retry = null;
        void this.connect();
      }, 1_000);
    }
  }
}
const state = globalThis as typeof globalThis & { __aiProgressListener?: ProgressListener };
export const progressListener = state.__aiProgressListener ??= new ProgressListener();
