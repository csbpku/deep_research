/** Batch page receipts without serializing model workers behind IPC. */
export function createResultBatcher(deliver, { delay = 16 } = {}) {
  let pending = new Map();
  let waiters = [];
  let timer;
  let tail = Promise.resolve();
  const flush = () => {
    clearTimeout(timer); timer = null;
    if (!pending.size) return tail;
    const items = [...pending.values()]; const listeners = waiters;
    pending = new Map(); waiters = [];
    tail = tail.catch(() => undefined).then(() => deliver(items));
    tail.then(value => listeners.forEach(({ resolve }) => resolve(value)), error => listeners.forEach(({ reject }) => reject(error)));
    return tail;
  };
  return {
    add(item) {
      pending.set(item.id, item);
      const receipt = new Promise((resolve, reject) => waiters.push({ resolve, reject }));
      timer ||= setTimeout(flush, delay);
      return receipt;
    },
    flush,
  };
}
