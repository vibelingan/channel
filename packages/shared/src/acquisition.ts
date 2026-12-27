import { z } from 'zod';

export const property = 'https://supplychainsai.com/';
export const dateKey = z
  .string()
  .date()
  .min(10)
  .regex(/^20\d\d-/);
export function shiftDate(day: string, delta: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + delta);
  return date.toISOString().slice(0, 10);
}
const pacific = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Los_Angeles' });
export function pacificDate(now = new Date()) {
  return pacific.format(now);
}
const count = z.number().int().nonnegative().max(1e10);
const metrics = z.object({
  clicks: count,
  impressions: count,
  position: z.number().finite().min(0).max(1e6),
});
const valid = (r: z.infer<typeof metrics>) =>
  r.clicks <= r.impressions && (r.impressions === 0 ? r.position === 0 : r.position >= 1);
export const daily = metrics.extend({ date: dateKey }).strict().refine(valid);
export const pair = metrics
  .extend({
    query: z.string().trim().min(1).max(256),
    page: z
      .string()
      .max(512)
      .regex(/^\/[^?#]*$/),
  })
  .strict()
  .refine(valid);
export const storedDay = metrics
  .extend({
    date: dateKey,
    source: z.enum(['manual', 'api']),
    pairs: z.array(pair).max(20),
  })
  .strict()
  .refine(valid);
export type Day = z.infer<typeof storedDay>;
export type DayInput = z.infer<typeof daily> & { pairs?: z.infer<typeof pair>[] };
export const manualDays = z
  .array(daily)
  .min(1)
  .max(90)
  .transform((rows) => rows.sort((a, b) => a.date.localeCompare(b.date)))
  .refine((rows) =>
    rows.every((d, i) => i === 0 || d.date === shiftDate(rows[i - 1]?.date ?? '', 1)),
  );
export const request = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('read'),
      end: dateKey.optional(),
      length: z.union([z.literal(7), z.literal(28)]),
    })
    .strict(),
  z
    .object({
      operation: z.literal('import'),
      property: z.literal(property),
      type: z.literal('web'),
      days: manualDays,
    })
    .strict(),
]);

// Dates.csv has one line per day. Reject malformed quoting, multi-line fields and ambiguous headers.
function csvLine(line: string) {
  const parts = line.match(/(?:^|,)(?:"(?:[^"]|"")*"|[^",]*)(?=,|$)/g);
  if (!parts || parts.join('') !== line || line.startsWith(',')) throw Error('Invalid CSV row');
  return parts.map((p) => p.replace(/^,/, '').replace(/^"|"$/g, '').trim());
}
export function parseDates(raw: string) {
  if (raw.trimStart().startsWith('{')) {
    return z
      .object({ property: z.literal(property), type: z.literal('web'), days: manualDays })
      .strict()
      .parse(JSON.parse(raw)).days;
  }
  const [head, ...lines] = raw.trim().split(/\r?\n/);
  const columns = csvLine(head ?? '');
  const indexes = [
    ['Date', '日期'],
    ['Clicks', '点击次数'],
    ['Impressions', '展示次数', '展示'],
    ['Position', '平均排名', '排名'],
  ].map((names) => {
    const found = columns.flatMap((s, i) => (names.includes(s) ? [i] : []));
    if (found.length !== 1) throw Error('Missing or repeated column');
    return found[0] as number;
  });
  return manualDays.parse(
    lines.map((line) => {
      const cells = csvLine(line);
      if (cells.length !== columns.length) throw Error('Invalid CSV row');
      const [date = '', c = '', n = '', p = ''] = indexes.map((i) => cells[i]);
      const integer = (s: string) =>
        /^(?:\d+|\d{1,3}(?:,\d{3})+)$/.test(s) ? Number(s.replaceAll(',', '')) : Number.NaN;
      const impressions = integer(n);
      const position =
        impressions === 0 && ['', '-', '—'].includes(p)
          ? 0
          : /^\d+(\.\d+)?$/.test(p)
            ? Number(p)
            : Number.NaN;
      return { date, clicks: integer(c), impressions, position };
    }),
  );
}

const period = z.object({
  start: dateKey,
  end: dateKey,
  missing: z.array(dateKey),
  clicks: count.nullable(),
  impressions: count.nullable(),
  position: z.number().nullable(),
  ctr: z.number().nullable(),
});
export const totals = z.object({
  total: count,
  quote: count.nullable(),
  customization: count.nullable(),
  assistant: count,
  oem: count,
  unknown: count,
});
export const overview = z.object({
  current: period,
  previous: period,
  weekly: period,
  latest: dateKey.nullable(),
  latestApi: dateKey.nullable(),
  today: dateKey,
  dates: z.array(
    z.object({
      date: dateKey,
      source: z.enum(['manual', 'api']),
      clicks: count,
      impressions: count,
      position: z.number(),
    }),
  ),
  pairDays: count,
  pairs: z.array(
    z.object({
      query: z.string(),
      page: z.string(),
      clicks: count,
      impressions: count,
      position: z.number(),
      group: z.enum(['improve_rank', 'review_result', 'small_sample', 'already_clicked']),
    }),
  ),
  inquiries: z.object({ current: totals, previous: totals }).nullable(),
});
export type Overview = z.infer<typeof overview>;
