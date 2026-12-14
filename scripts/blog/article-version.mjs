import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { fetchFully } from '../smoke-http.mjs';

// The Blog page service is deployed on its own (seo-blog-server-apis / -stage / -switch), not by
// the test deploy. It parses published articles strictly, so content written by a newer admin
// makes /blog/ unavailable until that service can read it. Its middleware reports the version.
export const ARTICLE_VERSION_HEADER = 'x-channel-blog-article-version';
const remedy =
  'Deploy the Blog page service from a commit containing this change first ' +
  '(workflows seo-blog-server-apis, seo-blog-server-stage, seo-blog-server-switch), then rerun this deploy.';

/** Decides from one completed response. The header was added with version 2; absent means 1. */
export function blogArticleVersionDecision({ url, status, header, required }) {
  if (!Number.isSafeInteger(required) || required < 1)
    throw new TypeError('The required article content version must be a positive integer');
  if (status !== 200)
    return {
      ok: false,
      retry: true,
      message: `${url} answered ${status}, not 200; the Blog page service version is unknown.`,
    };
  if (header !== null && !/^[1-9][0-9]{0,8}$/.test(header))
    return {
      ok: false,
      retry: false,
      message: `${url} reported an unreadable article content version "${header}".`,
    };
  const live = header === null ? 1 : Number(header);
  if (live < required)
    return {
      ok: false,
      retry: false,
      live,
      message: `The live Blog page service at ${url} reads article content version ${live}; this commit writes version ${required}. Articles saved by this deploy would make /blog/ unavailable. ${remedy}`,
    };
  return {
    ok: true,
    live,
    message: `The live Blog page service reads article content version ${live}; this commit needs ${required}.`,
  };
}

/** Never passes without a completed 200 response. Unfinished requests are retried, then fail. */
export async function checkBlogArticleVersion({
  siteOrigin,
  required,
  request = fetchFully,
  attempts = 3,
  pause = (ms) => delay(ms),
}) {
  const origin = new URL(siteOrigin);
  if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash)
    throw new Error('The site origin must be a bare https origin');
  const url = new URL('/blog/', origin).href;
  let last = '';
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let response;
    try {
      response = await request('GET', url, {
        timeoutMs: 15000,
        maxBytes: 2_000_000,
        redirect: 'manual',
      });
    } catch (error) {
      last = `${url} could not be read (${error instanceof Error ? error.message : String(error)}).`;
    }
    if (response) {
      const decision = blogArticleVersionDecision({
        url,
        status: response.status,
        header: response.headers.get(ARTICLE_VERSION_HEADER),
        required,
      });
      if (decision.ok || !decision.retry) return decision;
      last = decision.message;
    }
    if (attempt < attempts) await pause(5000);
  }
  return {
    ok: false,
    message: `${last} Gave up after ${attempts} attempts; nothing was deployed.`,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Loaded only here: the CLI runs under tsx, while the tests import this file with plain Node.
  const { ARTICLE_CONTENT_VERSION } = await import('../../packages/articles/src/article.ts');
  const result = await checkBlogArticleVersion({
    siteOrigin: process.env.SITE_URL ?? '',
    required: ARTICLE_CONTENT_VERSION,
  });
  if (!result.ok) {
    console.error(result.message);
    process.exit(1);
  }
  console.log(result.message);
}
