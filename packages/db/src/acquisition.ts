import {
  type Day,
  type DayInput,
  type Overview,
  manualDays,
  pacificDate,
  shiftDate,
  storedDay,
} from '@vibelingan-channel/shared/acquisition';
import { InquiryStatusSchema } from '@vibelingan-channel/shared/catalog-inquiry';
import { z } from 'zod';
import type { ArticleDatabase } from './article-repository.ts';
import { assertDocumentWrite, sdkAnswer } from './cloudbase-sdk-answer.ts';
import { normalizeSalesSdkDocument } from './sales-inquiry-read.ts';
import type { SalesCaptureScope } from './sales-inquiry-submission.ts';

export const collection = 'searchInsights';
export const snapshotId = 'supplychainsai-web-v1';
export class ImportDenied extends Error {}
export class InvalidPeriod extends Error {}
type Row = Record<string, unknown>;
type Records = { oem: Row[]; products: Row[] | null };
export interface AcquisitionStore {
  read(): Promise<Day[]>;
  save(input: DayInput[], actor: string | null, today: string): Promise<number>;
  records(start: string, products: boolean): Promise<Records>;
}

export function readDays(row: Row | null) {
  if (!row) return [];
  if (row._id !== snapshotId) throw Error('Unexpected property');
  return z
    .array(storedDay)
    .max(90)
    .refine((rows) => rows.every((d, i) => !i || d.date > (rows[i - 1]?.date ?? '')))
    .parse(row.days);
}
export function checkImport(actor: Row | null) {
  if (actor?.role !== 'admin' || actor.status === 'suspended') throw new ImportDenied();
}
// One transaction per batch, with no Google calls inside the retryable callback.
export function mergeDays(before: Day[], input: DayInput[], source: Day['source'], today: string) {
  if (source === 'manual') manualDays.parse(input);
  const first = shiftDate(today, -90);
  const byDate = new Map(before.filter((d) => d.date >= first).map((d) => [d.date, d]));
  let changed = 0;
  const seen = new Set<string>();
  for (const item of input) {
    const day = storedDay.parse({ ...item, source, pairs: item.pairs ?? [] });
    if (day.date < first || day.date >= today || seen.has(day.date)) throw new InvalidPeriod();
    seen.add(day.date);
    const prior = byDate.get(day.date);
    if (
      (prior?.source === 'api' && source === 'manual') ||
      JSON.stringify(prior) === JSON.stringify(day)
    )
      continue;
    byDate.set(day.date, day);
    changed++;
  }
  const days = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  if (Buffer.byteLength(JSON.stringify(days)) > 768 * 1024)
    throw Error('Search snapshot exceeds budget');
  return { changed, days };
}

const round = (n: number) => Math.round(n * 100) / 100;
function aggregate(rows: Pick<Day, 'clicks' | 'impressions' | 'position'>[]) {
  let clicks = 0;
  let impressions = 0;
  let weighted = 0;
  for (const r of rows) {
    clicks += r.clicks;
    impressions += r.impressions;
    weighted += r.position * r.impressions;
  }
  return {
    clicks,
    impressions,
    ctr: impressions ? round((100 * clicks) / impressions) : null,
    position: impressions ? round(weighted / impressions) : null,
  };
}
// Same buckets as scripts/seo-opportunities.py. Property totals never come from these samples.
function opportunities(days: Day[]): Overview['pairs'] {
  const groups = new Map<string, Day['pairs']>();
  for (const d of days)
    for (const p of d.pairs) {
      const key = JSON.stringify([p.query, p.page]);
      const rows = groups.get(key) ?? [];
      rows.push(p);
      groups.set(key, rows);
    }
  const pairs: Overview['pairs'] = [];
  for (const rows of groups.values()) {
    const first = rows[0];
    if (!first) continue;
    const { impressions, clicks, position } = aggregate(rows);
    if (position === null) continue;
    pairs.push({
      query: first.query,
      page: first.page,
      clicks,
      impressions,
      position,
      group: clicks
        ? 'already_clicked'
        : impressions < 5
          ? 'small_sample'
          : position > 10
            ? 'improve_rank'
            : 'review_result',
    });
  }
  return pairs
    .sort(
      (a, b) =>
        b.impressions - a.impressions ||
        a.query.localeCompare(b.query) ||
        a.page.localeCompare(b.page),
    )
    .slice(0, 50);
}
export function report(days: Day[], end: string, length: 7 | 28) {
  const window = (last: string, n: number) => {
    const start = shiftDate(last, 1 - n);
    const dates = days.filter((d) => d.date >= start && d.date <= last);
    const present = new Set(dates.map((d) => d.date));
    const missing = Array.from({ length: n }, (_, i) => shiftDate(start, i)).filter(
      (d) => !present.has(d),
    );
    const metrics = missing.length
      ? { clicks: null, impressions: null, position: null, ctr: null }
      : aggregate(dates);
    return { start, end: last, missing, ...metrics };
  };
  const current = window(end, length);
  const selected = days.filter((d) => d.date >= current.start && d.date <= end);
  return {
    current,
    previous: window(shiftDate(end, -length), length),
    weekly: window(end, 7),
    latest: days.at(-1)?.date ?? null,
    latestApi: days.filter((d) => d.source === 'api').at(-1)?.date ?? null,
    dates: selected.map(({ pairs, ...day }) => day),
    pairDays: selected.filter((d) => d.source === 'api').length,
    pairs: opportunities(selected),
  };
}

const contact = z.object({
  email: z.string().trim().email(),
  company: z.string().trim().min(1),
  contact: z.string().trim().min(1),
});
const ownership = ['client_id', 'business_line', 'source_installation_id'] as const;
const oemStatus = z.enum(['new', 'reviewing', 'quoted', 'closed']);
function eligible(row: Row, start: string, end: string, scope?: SalesCaptureScope) {
  if (
    typeof row._id !== 'string' ||
    !row._id ||
    typeof row.createdAt !== 'string' ||
    !z.string().datetime().safeParse(row.createdAt).success
  )
    return false;
  const date = pacificDate(new Date(row.createdAt));
  if (date < start || date > end) return false;
  // Legacy unscoped submissions belong to the original single-site database.
  if (ownership.some((k) => Object.hasOwn(row, k)))
    return !!scope && ownership.every((k) => row[k] === scope[k]);
  return true;
}
export function countInquiries(
  records: Records,
  start: string,
  end: string,
  scope?: SalesCaptureScope,
) {
  let assistant = 0;
  let oem = 0;
  let unknown = 0;
  let quote = 0;
  let customization = 0;
  const ids = new Set<unknown>();
  for (const r of records.oem) {
    if (
      !eligible(r, start, end, scope) ||
      ids.has(r._id) ||
      !contact.safeParse(r).success ||
      !oemStatus.safeParse(r.status).success
    )
      continue;
    ids.add(r._id);
    if (r.assistantSubmission === undefined) oem++;
    else if (
      z.object({ consentVersion: z.literal('inquiry-contact-v1') }).safeParse(r.assistantSubmission)
        .success
    )
      assistant++;
    else unknown++;
  }
  ids.clear();
  for (const r of records.products ?? []) {
    if (
      !eligible(r, start, end, scope) ||
      ids.has(r._id) ||
      !InquiryStatusSchema.safeParse(r.status).success
    )
      continue;
    const fields = z
      .object({
        contactName: z.string(),
        email: z.string(),
        company: z.string(),
        intent: z.string().optional(),
      })
      .safeParse(r.fields);
    if (
      !fields.success ||
      !contact.safeParse({ ...fields.data, contact: fields.data.contactName }).success
    )
      continue;
    ids.add(r._id);
    const target = z
      .object({ intent: z.string(), productId: z.string().min(1) })
      .safeParse(r.target);
    if (!target.success || target.data.intent !== fields.data.intent) unknown++;
    else if (target.data.intent === 'variant_quote') quote++;
    else if (target.data.intent === 'customization') customization++;
    else unknown++;
  }
  return {
    assistant,
    oem,
    unknown,
    quote: records.products ? quote : null,
    customization: records.products ? customization : null,
    total: assistant + oem + unknown + quote + customization,
  };
}

const rowsResult = z.object({
  data: z.array(z.object({ _id: z.string().min(1) }).passthrough()),
  error: z.never().optional(),
  code: z.never().optional(),
});
type Database = Pick<ArticleDatabase, 'collection' | 'runTransaction' | 'command'>;
export function acquisitionStore(db: Database): AcquisitionStore {
  async function scan(name: string, start: string) {
    const rows: Row[] = [];
    const common = {
      _id: true,
      createdAt: true,
      status: true,
      client_id: true,
      business_line: true,
      source_installation_id: true,
    };
    const fields =
      name === 'oemProjects'
        ? {
            ...common,
            contact: true,
            email: true,
            company: true,
            'assistantSubmission.consentVersion': true,
          }
        : {
            ...common,
            'target.intent': true,
            'target.productId': true,
            'fields.intent': true,
            'fields.contactName': true,
            'fields.email': true,
            'fields.company': true,
          };
    let cursor = '';
    // UTC midnight precedes Pacific midnight. Filter the exact window locally, including DST.
    for (let page = 0; page < 20; page++) {
      const filter = {
        createdAt: db.command.gt(start),
        ...(cursor ? { _id: db.command.gt(cursor) } : {}),
      };
      const result = await db
        .collection(name)
        .where(filter)
        .field(fields)
        .orderBy('_id', 'asc')
        .limit(100)
        .get();
      const batch = rowsResult.parse(sdkAnswer(result)).data;
      for (const row of batch) {
        if (row._id <= cursor) throw Error('Invalid inquiry cursor');
        cursor = row._id;
        rows.push(row);
      }
      if (batch.length < 100) return rows;
    }
    throw Error('Inquiry window exceeded');
  }
  return {
    async read() {
      const result = await db.collection(collection).where({ _id: snapshotId }).limit(1).get();
      return readDays(rowsResult.parse(sdkAnswer(result)).data[0] ?? null);
    },
    async save(input, actor, today) {
      return db.runTransaction(async (tx) => {
        if (actor !== null)
          checkImport(
            normalizeSalesSdkDocument(await tx.collection('users').doc(actor).get(), actor),
          );
        const ref = tx.collection(collection).doc(snapshotId);
        const previous = readDays(normalizeSalesSdkDocument(await ref.get(), snapshotId));
        const { changed, days } = mergeDays(
          previous,
          input,
          actor === null ? 'api' : 'manual',
          today,
        );
        if (changed || days.length !== previous.length)
          assertDocumentWrite(await ref.set({ days }), snapshotId, 'set');
        return changed;
      });
    },
    async records(start, products) {
      const [oem, quotes] = await Promise.all([
        scan('oemProjects', start),
        products ? scan('catalogQuoteRequests', start) : null,
      ]);
      return { oem, products: quotes };
    },
  };
}
