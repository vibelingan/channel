import { execFileSync } from 'node:child_process';
import { checkBlogArticleVersion } from '../blog/article-version.mjs';

export function readCommitArticleContentVersion(
  sha,
  git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 1024 * 1024 }),
) {
  if (!/^[a-f0-9]{40}$/.test(sha ?? '')) return null;
  try {
    const source = git(['show', `${sha}:packages/articles/src/article.ts`]);
    const match = /\bARTICLE_CONTENT_VERSION\s*=\s*([1-9][0-9]*)\b/.exec(source);
    return match ? Number(match[1]) : 1;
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
 *   `blog-pages`) isolate the static `/admin/` UI to `Math.min(liveBlog, liveAdmin, required)`
 *   so an older live `admin` or `blog-pages` service is never sent unsupported v2 fields, while
 *   never downgrading an already-v2 live `admin` whose health endpoint predates `articleContentVersion`.
 */
export async function resolveBlogArticleCompatibility({
  siteOrigin,
  required,
  liveAdminVersion,
  liveAdminReleaseId = null,
  allowSiteOnlyIsolation = false,
  checkLiveBlog = checkBlogArticleVersion,
  readCommitVersion = readCommitArticleContentVersion,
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
  const inferredAdmin =
    liveAdminVersion ?? (liveAdminReleaseId ? readCommitVersion(liveAdminReleaseId) : null) ?? 1;
  const liveAdmin = Number.isSafeInteger(inferredAdmin) && inferredAdmin >= 1 ? inferredAdmin : 1;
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
