import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBlogArticleVersion } from '../blog/article-version.mjs';
import { fetchFully } from '../smoke-http.mjs';

function parseArticleContentVersion(source) {
  if (typeof source !== 'string') return null;
  const match = /\bARTICLE_CONTENT_VERSION\s*=\s*([1-9][0-9]*)\b/.exec(source);
  return match ? Number(match[1]) : 1;
}

export function readCommitArticleContentVersion(
  sha,
  git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }),
) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) return null;
  try {
    return parseArticleContentVersion(git(['show', `${sha}:packages/articles/src/article.ts`]));
  } catch {
    return null;
  }
}

export async function fetchCommitArticleContentVersion({
  repository,
  sha,
  token,
  request = fetchFully,
}) {
  if (!repository || !/^[a-f0-9]{40}$/.test(sha ?? '') || !token) return null;
  try {
    const response = await request(
      'GET',
      `https://api.github.com/repos/${repository}/contents/packages/articles/src/article.ts?ref=${sha}`,
      {
        headers: {
          accept: 'application/vnd.github.raw+json',
          authorization: `Bearer ${token}`,
          'user-agent': 'channel-release-compat',
          'x-github-api-version': '2022-11-28',
        },
        redirect: 'error',
      },
    );
    if (response.status !== 200) return null;
    return parseArticleContentVersion(response.body.toString('utf8'));
  } catch {
    return null;
  }
}

/**
 * Resolves safe static-site admin UI article version against live Blog pages and live admin API.
 *
 * - Never skips `checkBlogArticleVersion`: unreachable, non-200 or malformed responses fail closed.
 * - Full deploys (which update the admin function) require `allowSiteOnlyIsolation: false` and stop
 *   whenever live `/blog/` is below `required`.
 * - Site-only deliveries (local release or catalog refresh, which never deploy functions or
 *   `blog-pages`) verify BOTH live `/blog/` and live `admin`. If live `admin/health` predates
 *   `articleContentVersion`, the exact deployed `liveAdminReleaseId` commit is inspected via local
 *   Git or GitHub API; if its version still cannot be verified, or if live `admin` is newer than
 *   live `/blog/`, this check fails closed instead of guessing v1 and shipping an incompatible UI.
 */
export async function resolveBlogArticleCompatibility({
  siteOrigin,
  required,
  liveAdminVersion,
  liveAdminReleaseId = null,
  repository = 'vibelingan/channel',
  githubToken = null,
  allowSiteOnlyIsolation = false,
  checkLiveBlog = checkBlogArticleVersion,
  readCommitVersion = readCommitArticleContentVersion,
  fetchCommitVersion = fetchCommitArticleContentVersion,
}) {
  if (!Number.isSafeInteger(required) || required < 1)
    throw new TypeError('The required article content version must be a positive integer');
  if (
    liveAdminVersion !== undefined &&
    liveAdminVersion !== null &&
    (!Number.isSafeInteger(liveAdminVersion) || liveAdminVersion < 1)
  )
    throw new TypeError('The live admin article content version must be a positive integer');

  const blog = await checkLiveBlog({ siteOrigin, required });
  if (!Number.isSafeInteger(blog?.live) || blog.live < 1) {
    throw new Error(blog?.message || 'Live Blog article version could not be confirmed');
  }
  const liveBlog = blog.live;

  let liveAdmin = liveAdminVersion ?? null;
  if (liveAdmin === null && liveAdminReleaseId) {
    liveAdmin = readCommitVersion(liveAdminReleaseId);
    if (liveAdmin === null && githubToken) {
      liveAdmin = await fetchCommitVersion({
        repository,
        sha: liveAdminReleaseId,
        token: githubToken,
      });
    }
  }
  if (!Number.isSafeInteger(liveAdmin) || liveAdmin < 1) {
    throw new Error(
      `Live admin article content version could not be confirmed${liveAdminReleaseId ? ` for commit ${liveAdminReleaseId}` : ''}; refusing to guess v1 compatibility.`,
    );
  }
  if (liveAdmin > liveBlog) {
    throw new Error(
      `Live admin function expects article content version ${liveAdmin}, but live Blog pages only read version ${liveBlog}; update Blog pages before publishing static admin UI.`,
    );
  }
  const builtAdminUiVersion = Math.min(liveBlog, liveAdmin, required);

  if (builtAdminUiVersion < required && !allowSiteOnlyIsolation) {
    throw new Error(
      blog.ok
        ? `Live admin function reads article content version ${liveAdmin}; this commit writes version ${required}.`
        : blog.message,
    );
  }

  return Object.freeze({
    required,
    liveBlog,
    liveAdmin,
    builtAdminUiVersion,
    isolated: builtAdminUiVersion < required,
    blogCheckPassed: blog.ok,
    message: blog.message,
  });
}

/** Verifies an unpacked archived renderer supports the live admin article protocol. */
export function assertRendererArticleCompatibility({ rendererRoot, rendererSha, compat }) {
  if (!compat) return;
  const articlePath = join(rendererRoot, 'packages/articles/src/article.ts');
  const rendererVersion = existsSync(articlePath)
    ? parseArticleContentVersion(readFileSync(articlePath, 'utf8'))
    : 1;
  if (!Number.isSafeInteger(rendererVersion) || rendererVersion < 1) {
    throw new Error(
      `Archived renderer ${rendererSha} article protocol version could not be determined.`,
    );
  }
  const minimumRequired = Math.max(compat.liveAdmin ?? 1, compat.builtAdminUiVersion ?? 1);
  if (rendererVersion < minimumRequired) {
    throw new Error(
      `Archived renderer ${rendererSha} only supports article content version ${rendererVersion}, which is incompatible with live admin version ${compat.liveAdmin}; restore a version-${minimumRequired}+ renderer instead.`,
    );
  }
}

/**
 * Verifies an accepted restoration artifact's ACTIVE `/admin/` JS dependency graph matches the
 * live admin protocol, ignoring historical `_astro/` bundles retained for cache stability.
 */
export function assertRestoredArtifactArticleCompatibility({ artifact, compat }) {
  if (!compat || !artifact?.directory || !Array.isArray(artifact.staticManifest?.entries)) return;
  const liveAdmin = compat.liveAdmin ?? 1;
  const entriesByPath = new Map(
    artifact.staticManifest.entries.map((entry) => [entry.path, entry]),
  );
  const readEntry = (path) => {
    const entry = entriesByPath.get(path);
    if (!entry) return null;
    const filePath = join(artifact.directory, entry.objectPath ?? entry.path);
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : null;
  };

  // Discover active JS bundles reachable from admin HTML pages (`admin/index.html`, `admin/*/index.html`).
  const adminHtmlPaths = artifact.staticManifest.entries
    .map((entry) => entry.path)
    .filter((path) => /^admin(?:\/[^/]+)*\/index\.html$/.test(path));
  const queue = [];
  const visited = new Set();
  const enqueueAstroAsset = (raw) => {
    const normalized = raw.replace(/^\/+/, '');
    if (!normalized.startsWith('_astro/') || !/\.m?js$/.test(normalized)) return;
    if (!visited.has(normalized) && entriesByPath.has(normalized)) {
      visited.add(normalized);
      queue.push(normalized);
    }
  };

  for (const htmlPath of adminHtmlPaths) {
    const html = readEntry(htmlPath);
    if (!html) continue;
    for (const match of html.matchAll(/(?:\/_astro\/[A-Za-z0-9_.-]+\.m?js)/g)) {
      enqueueAstroAsset(match[0]);
    }
  }

  let hasAdminArticleBundle = false;
  let hasV2Marker = false;
  while (queue.length) {
    const jsPath = queue.shift();
    const text = readEntry(jsPath);
    if (!text) continue;
    for (const match of text.matchAll(/(?:\.\/|\/_astro\/)([A-Za-z0-9_.-]+\.m?js)/g)) {
      enqueueAstroAsset(`_astro/${match[1]}`);
    }
    if (
      text.includes('article-versions') ||
      text.includes('articleRelease') ||
      text.includes('saveDraft') ||
      text.includes('includeIntent') ||
      text.includes('Choose a category before saving') ||
      text.includes('/api/admin')
    ) {
      hasAdminArticleBundle = true;
    }
    if (text.includes('includeIntent') || text.includes('Choose a category before saving')) {
      hasV2Marker = true;
    }
  }

  const releaseId = artifact.envelope?.releaseId ?? 'unknown';
  if (liveAdmin >= 2 && hasAdminArticleBundle && !hasV2Marker) {
    throw new Error(
      `Restored accepted artifact ${releaseId} was built for article content version 1 and is incompatible with live admin version ${liveAdmin}; restore a version-${liveAdmin}+ build instead.`,
    );
  }
  if (liveAdmin === 1 && hasV2Marker) {
    throw new Error(
      `Restored accepted artifact ${releaseId} was built for article content version 2 and is incompatible with live admin version 1.`,
    );
  }
}

/** Verifies an isolated v1 site build does not emit v2 category-request markers in static bundles. */
export function assertIsolatedV1SiteBuild(files, compat) {
  if (!compat?.isolated || compat.builtAdminUiVersion !== 1) return;
  for (const [path, bytes] of files) {
    if (!/\.(?:html|js|mjs)$/.test(path)) continue;
    const text = bytes.toString('utf8');
    if (text.includes('includeIntent') || text.includes('Choose a category before saving')) {
      throw new Error(
        `Isolated v1 static build leaked v2 article-intent admin marker in ${path}; refusing to publish`,
      );
    }
  }
}
