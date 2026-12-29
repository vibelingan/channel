import { request } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import type { WakeProtocol } from '@vibelingan-channel/ai-store';

export function workerLink(origin: string, protocol: WakeProtocol, stop: AbortSignal) {
  let lastReceipt = 0;
  const target = new URL('/internal/jobs/wake', origin);
  function send(hint: string) {
    return new Promise<boolean>((resolve) => {
      const req = request(
        target,
        {
          method: 'POST',
          headers: { 'x-chat-wake': hint },
          signal: AbortSignal.any([stop, AbortSignal.timeout(750)]),
        },
        (response) => {
          response.resume();
          resolve(
            response.statusCode === 204 &&
              response.headers['x-chat-received'] === protocol.receipt(hint),
          );
        },
      );
      req.on('error', () => resolve(false));
      req.end();
    });
  }

  async function issue(action: 'job' | 'probe') {
    try {
      const hint = protocol.sign(action);
      for (let i = 0; i < 2 && !stop.aborted; i++) {
        if (i) await pause(150, undefined, { signal: stop });
        if (await send(hint)) {
          lastReceipt = Date.now();
          return true;
        }
      }
    } catch {
      // A failed hint cannot undo an accepted job. The pool sweeps for it.
    }
    if (!stop.aborted) console.warn(JSON.stringify({ event: 'worker_wake_unconfirmed', action }));
    return false;
  }
  return {
    connected: () => Date.now() - lastReceipt < 90000,
    notify: () => issue('job'),
    start() {
      if (stop.aborted) return;
      void issue('probe');
      const timer = setInterval(() => void issue('probe'), 30000);
      timer.unref();
      stop.addEventListener('abort', () => clearInterval(timer), { once: true });
    },
  };
}
