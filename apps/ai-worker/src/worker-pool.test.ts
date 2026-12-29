/**
 * The pool's polling. Every empty poll is one billed database read, all day,
 * so an idle worker must ask rarely; a visitor's question must still start
 * quickly, and several questions queued together must start together.
 *
 * Time is simulated: `sleep` records the pause and moves the clock, so a
 * minute of polling runs in milliseconds and every count is exact.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as settle } from 'node:timers/promises';
import { ACTIVE_WINDOW_MS, IDLE_POLL_MS, runWorkerPool } from './worker.ts';

const POLL_MS = 250;

interface Gate {
  promise: Promise<void>;
  open: () => void;
}

function gate(): Gate {
  let open = (): void => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

function simulatedTime() {
  let clock = 0;
  const pauses: number[] = [];
  return {
    pauses,
    now: () => clock,
    // Let finished jobs record their end before the clock moves.
    sleep: async (ms: number): Promise<void> => {
      pauses.push(ms);
      await settle();
      clock += ms;
    },
  };
}

test('an idle pool of four reads the database once a second, not sixteen times', async () => {
  const time = simulatedTime();
  let claims = 0;
  await runWorkerPool(
    {
      claim: async () => {
        claims += 1;
        return null;
      },
      handle: async () => {},
      pollMs: POLL_MS,
      now: time.now,
      sleep: time.sleep,
      shouldStop: () => time.now() >= 60_000,
    },
    4,
  );
  // 60 a minute is 86,400 a day. Four loops at 250 ms made 960 a minute.
  assert.equal(claims, 60);
  assert.ok(time.pauses.every((ms) => ms === IDLE_POLL_MS));
});

test('the pool polls at once when it starts, before any pause', async () => {
  const time = simulatedTime();
  const order: string[] = [];
  let claims = 0;
  await runWorkerPool({
    claim: async () => {
      claims += 1;
      order.push('claim');
      return null;
    },
    handle: async () => {},
    pollMs: POLL_MS,
    now: time.now,
    sleep: async (ms) => {
      order.push('pause');
      await time.sleep(ms);
    },
    shouldStop: () => claims >= 1,
  });
  assert.deepEqual(order, ['claim', 'pause']);
});

test('a found job is followed by a poll at once, then fast polls for the active window', async () => {
  const time = simulatedTime();
  const queue: Array<string | null> = [null, 'question'];
  const handled: string[] = [];
  const claimedAt: number[] = [];
  await runWorkerPool({
    claim: async () => {
      claimedAt.push(time.now());
      return queue.shift() ?? null;
    },
    handle: async (item) => {
      handled.push(item);
    },
    pollMs: POLL_MS,
    now: time.now,
    sleep: time.sleep,
    shouldStop: () => time.now() >= IDLE_POLL_MS + ACTIVE_WINDOW_MS + 3 * IDLE_POLL_MS,
  });
  assert.deepEqual(handled, ['question']);
  // Resting poll, the job one second later, and the next poll with no pause.
  assert.deepEqual(claimedAt.slice(0, 3), [0, IDLE_POLL_MS, IDLE_POLL_MS]);
  const fast = ACTIVE_WINDOW_MS / POLL_MS;
  assert.equal(time.pauses[0], IDLE_POLL_MS);
  assert.ok(time.pauses.slice(1, 1 + fast).every((ms) => ms === POLL_MS));
  assert.deepEqual(time.pauses.slice(1 + fast), [IDLE_POLL_MS, IDLE_POLL_MS, IDLE_POLL_MS]);
});

test('the pool stays fast for as long as a job is running', async () => {
  const time = simulatedTime();
  const queue: Array<string | null> = ['long answer'];
  const running = gate();
  await runWorkerPool(
    {
      claim: async () => queue.shift() ?? null,
      handle: () => running.promise,
      pollMs: POLL_MS,
      activeWindowMs: 1_000,
      now: time.now,
      sleep: async (ms) => {
        await time.sleep(ms);
        // The answer outlives the active window several times over.
        if (time.now() >= 10_000) running.open();
      },
      shouldStop: () => time.now() >= 10_000,
    },
    2,
  );
  assert.ok(time.pauses.every((ms) => ms === POLL_MS));
});

test('jobs queued together are claimed back to back; a third waits only for a free slot', async () => {
  const time = simulatedTime();
  const queue = ['first', 'second', 'third'];
  const gates = new Map(queue.map((name) => [name, gate()]));
  const started: string[] = [];
  let claims = 0;
  let stop = false;
  const pool = runWorkerPool(
    {
      claim: async () => {
        claims += 1;
        return queue.shift() ?? null;
      },
      handle: async (item) => {
        started.push(item);
        await gates.get(item)?.promise;
      },
      pollMs: POLL_MS,
      now: time.now,
      sleep: time.sleep,
      shouldStop: () => stop,
    },
    2,
  );
  await settle();
  // Both slots filled without a pause in between; the third job is not even
  // claimed, so its lease does not run while it would only wait.
  assert.deepEqual(started, ['first', 'second']);
  assert.equal(claims, 2);
  assert.deepEqual(time.pauses, []);

  gates.get('first')?.open();
  await settle();
  assert.deepEqual(started, ['first', 'second', 'third']);
  assert.equal(claims, 3);
  assert.deepEqual(time.pauses, []);

  stop = true;
  gates.get('second')?.open();
  gates.get('third')?.open();
  await pool;
});

test('the pause after failed polls doubles and stops growing at thirty seconds', async () => {
  const time = simulatedTime();
  let claims = 0;
  const failures: unknown[] = [];
  await runWorkerPool({
    claim: async () => {
      claims += 1;
      throw new Error('database is out');
    },
    handle: async () => {},
    pollMs: POLL_MS,
    now: time.now,
    sleep: time.sleep,
    onError: (error) => failures.push(error),
    shouldStop: () => claims >= 9,
  });
  assert.equal(failures.length, 9);
  assert.deepEqual(time.pauses, [500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000]);
});

test('a job that ends during an outage pause does not cut the pause short', async () => {
  const queue: Array<string | Error | null> = ['answer', new Error('database is out')];
  const running = gate();
  const pause = gate();
  let claims = 0;
  let stop = false;
  const pool = runWorkerPool(
    {
      claim: async () => {
        claims += 1;
        const next = queue.shift() ?? null;
        if (next instanceof Error) throw next;
        return next;
      },
      handle: () => running.promise,
      pollMs: POLL_MS,
      sleep: () => pause.promise,
      onError: () => {},
      shouldStop: () => stop,
    },
    2,
  );
  await settle();
  assert.equal(claims, 2);
  running.open();
  await settle();
  assert.equal(claims, 2, 'the outage pause still holds');
  stop = true;
  pause.open();
  await pool;
  assert.equal(claims, 2);
});

test('shutdown claims nothing more and waits for the running answer', async () => {
  const queue: Array<string | null> = ['answer'];
  const running = gate();
  const pause = gate();
  let claims = 0;
  let stop = false;
  let finished = false;
  const pool = runWorkerPool(
    {
      claim: async () => {
        claims += 1;
        return queue.shift() ?? null;
      },
      handle: () => running.promise,
      pollMs: POLL_MS,
      sleep: () => pause.promise,
      shouldStop: () => stop,
    },
    2,
  ).then(() => {
    finished = true;
  });
  await settle();
  assert.equal(claims, 2);
  stop = true;
  pause.open();
  await settle();
  assert.equal(claims, 2);
  assert.equal(finished, false, 'the answer is still running');
  running.open();
  await pool;
  assert.equal(finished, true);
});

test('a job returned by a poll that was in flight at shutdown is still handled', async () => {
  const arrival = gate();
  const handled: string[] = [];
  let claims = 0;
  let stop = false;
  const pool = runWorkerPool({
    claim: async () => {
      claims += 1;
      await arrival.promise;
      return 'late question';
    },
    handle: async (item) => {
      handled.push(item);
    },
    pollMs: POLL_MS,
    sleep: async () => {},
    shouldStop: () => stop,
  });
  await settle();
  stop = true;
  arrival.open();
  await pool;
  // Dropping it would leave the question leased, unanswered, until the lease
  // runs out.
  assert.deepEqual(handled, ['late question']);
  assert.equal(claims, 1);
});

test('a failed job is reported, frees its slot, and polling goes on', async () => {
  const time = simulatedTime();
  const queue: Array<string | null> = ['breaks', 'works'];
  const handled: string[] = [];
  const failures: unknown[] = [];
  const broken = new Error('handler failed');
  await runWorkerPool({
    claim: async () => queue.shift() ?? null,
    handle: async (item) => {
      if (item === 'breaks') throw broken;
      handled.push(item);
    },
    pollMs: POLL_MS,
    now: time.now,
    sleep: time.sleep,
    onError: (error) => failures.push(error),
    shouldStop: () => time.pauses.length >= 1,
  });
  assert.deepEqual(failures, [broken]);
  assert.deepEqual(handled, ['works']);
  // No outage pause for a failed job: only the ordinary pause after an empty poll.
  assert.deepEqual(time.pauses, [POLL_MS]);
});

test('a reporter that throws ends the pool with its error instead of vanishing', async () => {
  const time = simulatedTime();
  const queue: Array<string | null> = ['breaks'];
  const reporterBroken = new Error('reporter failed');
  await assert.rejects(
    runWorkerPool({
      claim: async () => queue.shift() ?? null,
      handle: async () => {
        throw new Error('handler failed');
      },
      pollMs: POLL_MS,
      now: time.now,
      sleep: time.sleep,
      onError: () => {
        throw reporterBroken;
      },
      shouldStop: () => time.pauses.length >= 3,
    }),
    reporterBroken,
  );
});

test('the resting pause is never shorter than the active one', async () => {
  const time = simulatedTime();
  let claims = 0;
  await runWorkerPool({
    claim: async () => {
      claims += 1;
      return null;
    },
    handle: async () => {},
    pollMs: 5_000,
    now: time.now,
    sleep: time.sleep,
    shouldStop: () => claims >= 2,
  });
  assert.deepEqual(time.pauses, [5_000, 5_000]);
});

test('a confirmed push link costs at most 20 idle checks per five minutes, including startup', async () => {
  let clock = 0;
  let reads = 0;
  const wake = {
    connected: () => true,
    wait: async (ms: number) => {
      clock += ms;
    },
    notify: () => {},
  };
  await runWorkerPool(
    {
      wake,
      claim: async () => {
        reads++;
        return null;
      },
      handle: async () => {},
      sleep: async (ms) => {
        clock += ms;
      },
      pollMs: POLL_MS,
      shouldStop: () => clock >= 300_000,
    },
    4,
  );
  assert.equal(reads, 20);
});

test('a lost notification is recovered by the sweep and the completed job leaves no hot polling tail', async () => {
  let clock = 0;
  const times: number[] = [];
  let done = false;
  const wake = {
    connected: () => true,
    wait: async (ms: number) => {
      await settle();
      clock += ms;
    },
    notify: () => {},
  };
  await runWorkerPool(
    {
      wake,
      claim: async () => {
        times.push(clock);
        return times.length === 2 ? 'orphan' : null;
      },
      handle: async () => {
        done = true;
      },
      sleep: async (ms) => {
        await settle();
        clock += ms;
      },
      pollMs: POLL_MS,
      shouldStop: () => clock >= 60_000,
    },
    1,
  );
  assert.equal(done, true);
  assert.deepEqual(times, [0, 15000, 15000, 30000, 45000]);
});

test(
  'a commit during an empty query wakes immediately, duplicates coalesce and backoff still wins',
  { timeout: 1500 },
  async () => {
    const { WorkerWake } = await import('./wake.ts');
    const wake = new WorkerWake();
    wake.confirmLink();
    const handled: number[] = [];
    let reads = 0;
    const backoff: number[] = [];
    await runWorkerPool(
      {
        wake,
        pollMs: POLL_MS,
        claim: async () => {
          reads++;
          if (reads === 1) {
            wake.notify();
            wake.notify();
            return null;
          }
          if (reads === 2) {
            wake.notify();
            throw Error('offline');
          }
          return reads === 3 ? 42 : null;
        },
        onError: () => {},
        handle: async (job) => {
          handled.push(job);
        },
        shouldStop: () => handled.length > 0,
        sleep: async (ms) => {
          backoff.push(ms);
        },
      },
      4,
    );
    assert.deepEqual(backoff, [500]);
    assert.deepEqual(handled, [42]);
    assert.equal(reads, 4);
  },
);

test(
  'a lost link reverts to compatibility polling and a new notification interrupts a sleeping pool',
  { timeout: 1500 },
  async () => {
    const { WorkerWake } = await import('./wake.ts');
    const wake = new WorkerWake();
    assert.equal(wake.connected(1), false);
    wake.confirmLink(1000);
    assert.equal(wake.connected(90999), true);
    assert.equal(wake.connected(91000), false);
    const asleep = wake.wait(15000);
    await settle();
    wake.notify();
    await asleep;
  },
);
