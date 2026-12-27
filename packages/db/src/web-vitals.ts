import {
  type WebVitalsSample,
  deviceSchema,
  maxCls,
  maxTimingMs,
  templateSchema,
  versionSchema,
} from '@vibelingan-channel/shared/web-vitals';
import { z } from 'zod';
import type { NodeSdkDatabase } from './cloudbase-adapter.ts';
import { assertDocumentWrite } from './cloudbase-sdk-answer.ts';
import { type SalesReadDatabase, normalizeSalesSdkDocument } from './sales-inquiry-read.ts';

const collection = 'webVitalsDaily';
const dayMs = 86_400_000;
const retention = 28;
const dailyLimit = 1500;
const perMinute = 30;
const slot = (day: number) => `day-${day % retention}`;
const date = (day: number) => new Date(day * dayMs).toISOString().slice(0, 10);
const count = z.number().int().nonnegative().max(dailyLimit);
const histogram = (max: number) =>
  z.record(
    z
      .string()
      .regex(/^v(0|[1-9]\d{0,5})$/)
      .refine((key) => Number(key.slice(1)) <= max),
    count.min(1),
  );
const groupSchema = z
  .object({
    template: templateSchema,
    device: deviceSchema,
    version: versionSchema,
    samples: count,
    noInteraction: count,
    inpUnavailable: count,
    lcpMs: histogram(maxTimingMs),
    inpMs: histogram(maxTimingMs),
    cls: histogram(maxCls * 1000),
  })
  .strict();
type Group = z.infer<typeof groupSchema>;
const metrics = ['lcpMs', 'inpMs', 'cls'] as const;
type Histogram = Record<string, number>;
const total = (h: Histogram) => Object.values(h).reduce((a, b) => a + b, 0);
const dailySchema = z
  .object({
    _id: z.string(),
    day: z.number().int().nonnegative(),
    minute: z.number().int().min(0).max(1439),
    minuteCount: count.min(1).max(perMinute),
    groups: z.array(groupSchema).min(1).max(128),
  })
  .strict()
  .refine((row) => {
    const samples = row.groups.reduce((n, g) => n + g.samples, 0);
    return (
      row._id === slot(row.day) &&
      samples >= row.minuteCount &&
      samples <= dailyLimit &&
      row.groups.every(
        (g) =>
          total(g.inpMs) + g.noInteraction + g.inpUnavailable === g.samples &&
          total(g.lcpMs) <= g.samples &&
          total(g.cls) <= g.samples,
      )
    );
  });

function readDay(result: unknown, id: string) {
  const doc = normalizeSalesSdkDocument(result, id);
  return doc ? dailySchema.parse(doc) : null;
}

function groupFor(
  groups: Group[],
  { template, device, version }: Pick<Group, 'template' | 'device' | 'version'>,
) {
  const prior = groups.find(
    (g) => g.template === template && g.device === device && g.version === version,
  );
  if (prior) return prior;
  const group: Group = {
    template,
    device,
    version,
    samples: 0,
    noInteraction: 0,
    inpUnavailable: 0,
    lcpMs: {},
    inpMs: {},
    cls: {},
  };
  groups.push(group);
  return group;
}

// A single bounded daily document serializes admission and aggregation across instances.
// The return value is Retry-After in seconds, or zero after an acknowledged write.
export async function recordWebVitals(
  db: Pick<NodeSdkDatabase, 'runTransaction'>,
  sample: WebVitalsSample,
  now = Date.now(),
): Promise<number> {
  const day = Math.floor(now / dayMs);
  const minute = Math.floor((now % dayMs) / 60_000);
  const id = slot(day);
  return db.runTransaction(async (tx) => {
    const ref = tx.collection(collection).doc(id);
    const prior = readDay(await ref.get(), id);
    if (prior && (prior.day > day || (prior.day === day && prior.minute > minute))) return 60;
    const current = prior?.day === day ? prior : null;
    const minuteCount = current?.minute === minute ? current.minuteCount : 0;
    if (minuteCount >= perMinute) return 60;
    const groups = current?.groups ?? [];
    if (groups.reduce((n, g) => n + g.samples, 0) >= dailyLimit)
      return Math.ceil(((day + 1) * dayMs - now) / 1000);
    const group = groupFor(groups, sample);
    if (groups.length > 128) return 86400;
    group.samples++;
    if (sample.interaction === 'none') group.noInteraction++;
    if (sample.interaction === 'unavailable') group.inpUnavailable++;
    for (const name of metrics) {
      const value = sample[name];
      if (value === null) continue;
      const key = `v${Math.round(value * (name === 'cls' ? 1000 : 1))}`;
      group[name][key] = (group[name][key] ?? 0) + 1;
    }
    assertDocumentWrite(
      await ref.set({ day, minute, minuteCount: minuteCount + 1, groups }),
      id,
      'set',
    );
    return 0;
  });
}

function percentile(h: Histogram, scale = 1) {
  const n = total(h);
  let rank = Math.ceil(0.75 * n);
  for (const v of Object.keys(h)
    .map((k) => Number(k.slice(1)))
    .sort((a, b) => a - b)) {
    rank -= h[`v${v}`] ?? 0;
    if (rank <= 0) return { n, p75: v / scale };
  }
  return { n: 0, p75: null };
}

// Server only. Callers enforce their own reporting permission before supplying the DB.
export async function readWebVitalsReport(db: SalesReadDatabase, days = 7, now = Date.now()) {
  if (!Number.isInteger(days) || days < 1 || days > retention)
    throw new RangeError('Expected 1 to 28 UTC days');
  const through = Math.floor(now / dayMs);
  const from = through - days + 1;
  const groups: Group[] = [];
  for (let day = from; day <= through; day++) {
    const id = slot(day);
    const row = readDay(await db.collection(collection).doc(id).get(), id);
    if (row?.day !== day) continue;
    for (const part of row.groups) {
      const target = groupFor(groups, part);
      target.samples += part.samples;
      target.noInteraction += part.noInteraction;
      target.inpUnavailable += part.inpUnavailable;
      for (const metric of metrics) {
        for (const [key, n] of Object.entries(part[metric]))
          target[metric][key] = (target[metric][key] ?? 0) + n;
      }
    }
  }
  const rows = groups.map(
    ({ template, device, version, samples, noInteraction, inpUnavailable, lcpMs, inpMs, cls }) => ({
      template,
      device,
      version,
      samples,
      noInteraction,
      inpUnavailable,
      lcpMs: percentile(lcpMs),
      inpMs: percentile(inpMs),
      cls: percentile(cls, 1000),
    }),
  );
  return { from: date(from), through: date(through), rows };
}

// Run daily even when no new visits overwrite the ring. Re-read before removal
// within the same transaction so a fresh replacement can never be deleted.
export async function pruneWebVitals(
  db: Pick<NodeSdkDatabase, 'runTransaction'>,
  now = Date.now(),
) {
  const expiredThrough = Math.floor(now / dayMs) - retention;
  let removed = 0;
  for (let i = 0; i < retention; i++) {
    const id = slot(i);
    removed += await db.runTransaction(async (tx) => {
      const ref = tx.collection(collection).doc(id);
      const row = readDay(await ref.get(), id);
      if (!row || row.day > expiredThrough) return 0;
      assertDocumentWrite(await ref.remove(), id, 'remove');
      return 1;
    });
  }
  return removed;
}
