import { sign } from 'node:crypto';
import {
  type DayInput,
  daily,
  pair,
  property,
  shiftDate,
} from '@vibelingan-channel/shared/acquisition';
import { z } from 'zod';
import type { AcquisitionStore } from './acquisition.ts';

const oauth = 'https://oauth2.googleapis.com/token';
const site = `https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(property)}`;
const scope = 'https://www.googleapis.com/auth/webmasters.readonly';
export class SyncFailure extends Error {}

function assertion(input: unknown) {
  const account = z
    .object({
      type: z.literal('service_account'),
      private_key: z.string(),
      client_email: z.string().email(),
    })
    .parse(input);
  const encode = (obj: object) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const iat = Math.floor(Date.now() / 1000);
  const message = `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode({ iss: account.client_email, scope, aud: oauth, iat, exp: iat + 600 })}`;
  return `${message}.${sign('RSA-SHA256', Buffer.from(message), account.private_key).toString('base64url')}`;
}

const googleRow = z.object({
  keys: z.array(z.string()),
  clicks: z.number(),
  impressions: z.number(),
  position: z.number(),
});
const response = z.object({
  responseAggregationType: z.enum(['byProperty', 'byPage']),
  rows: z.array(googleRow).default([]),
});
type GoogleRow = z.infer<typeof googleRow>;

function samples(rows: GoogleRow[]) {
  const pairs: z.infer<typeof pair>[] = [];
  const seen = new Set<string>();
  // Never persist URL parameters, fragments or userinfo. Bounded sample, not a property total.
  for (const row of rows) {
    const [query, page] = row.keys;
    if (row.keys.length !== 2 || !query || !page || seen.has(JSON.stringify(row.keys)))
      throw new SyncFailure('Invalid query/page response');
    seen.add(JSON.stringify(row.keys));
    const url = new URL(page);
    if (`${url.origin}/` !== property || url.username || url.password)
      throw new SyncFailure('Unexpected property');
    if (query.length > 256 || url.pathname.length > 512 || query.includes('@')) continue;
    const item = pair.parse({
      query,
      page: url.pathname,
      clicks: row.clicks,
      impressions: row.impressions,
      position: row.position,
    });
    if (Buffer.byteLength(JSON.stringify([...pairs, item])) > 7200) break;
    pairs.push(item);
  }
  return pairs;
}

export async function readGoogle(
  input: unknown,
  today: string,
  n: 7 | 28,
  send: typeof fetch = fetch,
) {
  async function fetchJson(label: string, url: string, init: RequestInit) {
    const result = await send(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    if (!result.ok) throw new SyncFailure(`${label} HTTP ${result.status}`);
    return result.json();
  }
  const token = z
    .object({ access_token: z.string().min(1), token_type: z.literal('Bearer') })
    .parse(
      await fetchJson('Google token', oauth, {
        method: 'POST',
        body: new URLSearchParams({
          grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
          assertion: assertion(input),
        }),
      }),
    );
  const headers = {
    Authorization: `Bearer ${token.access_token}`,
    'Content-Type': 'application/json',
  };
  const info = z
    .object({
      siteUrl: z.literal(property),
      permissionLevel: z.enum(['siteOwner', 'siteFullUser', 'siteRestrictedUser']),
    })
    .parse(await fetchJson('Google site access', site, { method: 'GET', headers }));
  const start = shiftDate(today, -n);
  async function query(date?: string) {
    const aggregationType = date ? 'byPage' : 'byProperty';
    const body = {
      type: 'web',
      dataState: 'final',
      aggregationType,
      startDate: date ?? start,
      endDate: date ?? shiftDate(today, -1),
      dimensions: date ? ['query', 'page'] : ['date'],
      rowLimit: date ? 20 : n,
    };
    const result = response.parse(
      await fetchJson('Search Analytics', `${site}/searchAnalytics/query`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      }),
    );
    if (result.responseAggregationType !== aggregationType || result.rows.length > body.rowLimit)
      throw new SyncFailure('Unexpected Google aggregation');
    return result.rows;
  }
  const seen = new Set<string>();
  const days: DayInput[] = [];
  for (const { keys, clicks, impressions, position } of await query()) {
    const row = daily.parse({ date: keys[0], clicks, impressions, position });
    if (keys.length !== 1 || row.date < start || row.date >= today || seen.has(row.date))
      throw new SyncFailure('Invalid Google date');
    seen.add(row.date);
    days.push(row);
  }
  // A date absent from Google's response is not evidence of zero impressions.
  for (const day of days) day.pairs = samples(await query(day.date));
  return { permission: info.permissionLevel, days };
}

export async function sync(
  input: unknown,
  today: string,
  n: 7 | 28,
  save: AcquisitionStore['save'],
  send: typeof fetch = fetch,
) {
  const { permission, days } = await readGoogle(input, today, n, send);
  if (!days.length) throw new SyncFailure('No final dates returned. Stored data unchanged.');
  const changed = await save(days, null, today);
  return { property, permission, dates: days.map((d) => d.date), changed };
}
