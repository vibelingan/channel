import {
  type WebVitalsSample,
  versionSchema,
  webVitalsSchema,
} from '@vibelingan-channel/shared/web-vitals';
import type { HttpResponse } from './http-adapter.ts';

type Write = (sample: WebVitalsSample) => Promise<number>;
export function configureWebVitals(env: NodeJS.ProcessEnv, save: Write) {
  const origin = env.WEB_VITALS_ORIGIN;
  const versions = env.WEB_VITALS_VERSIONS?.split(',');
  if (
    env.WEB_VITALS_ENABLED !== '1' ||
    env.WEB_VITALS_RETENTION_READY !== '1' ||
    !origin ||
    !origin.startsWith('https://') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin ||
    !versions ||
    versions.length > 4 ||
    !versions.every((v) => versionSchema.safeParse(v).success)
  )
    return;
  // Cheap instance cap before the shared, transactional admission limit.
  let minute = -1;
  let attempts = 0;
  return {
    origin,
    versions,
    write: (sample: WebVitalsSample) => {
      const current = Math.floor(Date.now() / 60_000);
      if (minute !== current) {
        minute = current;
        attempts = 0;
      }
      return ++attempts > 60 ? Promise.resolve(60) : save(sample);
    },
  };
}
export type WebVitalsConfig = ReturnType<typeof configureWebVitals>;

export async function handleWebVitals(
  event: Record<string, unknown>,
  method: string,
  path: string,
  config: WebVitalsConfig,
): Promise<HttpResponse> {
  const headers: Record<string, string> = {
    'Cache-Control': 'no-store',
    'Access-Control-Expose-Headers': 'Retry-After',
  };
  const reply = (statusCode: number, code?: string): HttpResponse => ({
    statusCode,
    headers,
    body: code ? JSON.stringify({ ok: false, code }) : '',
    isBase64Encoded: false,
  });
  if (!config) return reply(404);
  if (method !== 'POST') return reply(405);
  const incoming = Object.entries(event.headers ?? {});
  const header = (name: string) => incoming.find(([key]) => key.toLowerCase() === name)?.[1];
  const site = header('sec-fetch-site');
  if (
    header('origin') !== config.origin ||
    (site !== undefined && site !== 'same-origin') ||
    header('authorization') ||
    header('cookie') ||
    header('dnt') === '1' ||
    header('sec-gpc') === '1'
  )
    return reply(403);
  if (
    /[?#]/.test(path) ||
    event.rawQueryString ||
    Object.keys(event.queryStringParameters ?? {}).length
  )
    return reply(400);
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(String(header('content-type'))))
    return reply(415);
  if (typeof event.body !== 'string') return reply(400);
  const encoded = event.isBase64Encoded === true;
  if (Buffer.byteLength(event.body) > (encoded ? 684 : 512)) return reply(413);
  let input: unknown;
  try {
    const bytes = Buffer.from(event.body, encoded ? 'base64' : 'utf8');
    if (bytes.length > 512) return reply(413);
    if (encoded && bytes.toString('base64') !== event.body) return reply(400);
    input = JSON.parse(bytes.toString());
  } catch {
    return reply(400);
  }
  const result = webVitalsSchema.safeParse(input);
  if (!result.success || !config.versions.includes(result.data.version)) return reply(400);
  try {
    const wait = await config.write(result.data);
    if (wait > 0) {
      headers['Retry-After'] = String(wait);
      headers['Content-Type'] = 'application/json';
      return reply(429, 'RATE_LIMITED');
    }
    return reply(204);
  } catch {
    return reply(503);
  }
}
