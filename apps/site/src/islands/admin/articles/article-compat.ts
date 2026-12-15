import type { ArticleContent, ArticleIntent } from '@vibelingan-channel/articles';

declare const __ARTICLE_INTENT_UI_ENABLED__: boolean | undefined;

/**
 * Build-time gate for the static `/admin/` articles UI.
 *
 * - Default (unset or `'2'`): full PR #94 buyer-intent category UI (v2).
 * - `'1'`: strict v1 wire-compatible mode used ONLY by site-only deliveries when
 *   live `blog-pages` or live `admin` still runs article content version 1.
 *   `astro.config.ts` defines `__ARTICLE_INTENT_UI_ENABLED__` as a compile-time
 *   boolean literal so Rollup dead-code-eliminates all v2-only markers from v1 builds.
 */
export const ARTICLE_INTENT_UI_ENABLED =
  typeof __ARTICLE_INTENT_UI_ENABLED__ === 'boolean' ? __ARTICLE_INTENT_UI_ENABLED__ : true;

export function buildV1ArticleListPayload(query: string, cursor: string | null) {
  return {
    operation: 'list' as const,
    query,
    limit: 20,
    ...(cursor ? { cursor } : {}),
  };
}

export function buildV2ArticleListPayload(
  query: string,
  cursor: string | null,
  filter?: ArticleIntent | 'none',
) {
  return {
    operation: 'list' as const,
    includeIntent: true,
    query,
    limit: 20,
    ...(filter === 'none' ? { uncategorized: true } : filter ? { intent: filter } : {}),
    ...(cursor ? { cursor } : {}),
  };
}

export function buildV1ArticleWriteContent(content: ArticleContent): ArticleContent {
  const { intent: _omitted, ...v1Content } = content;
  return v1Content;
}

export function buildV2ArticleWriteContent(
  content: ArticleContent,
  shownIntent: ArticleIntent | undefined,
): ArticleContent {
  return { ...content, ...(shownIntent ? { intent: shownIntent } : {}) };
}
