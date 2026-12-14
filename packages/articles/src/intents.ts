import { z } from 'zod';

/** The seven categories are fixed here. Nothing else is stored, selected or sent. */
export const ArticleIntentSchema = z.enum([
  'oem-development',
  'private-label',
  'costs-quotes',
  'quality',
  'supply-chain',
  'wholesale',
  'specs-certifications',
]);
export type ArticleIntent = z.infer<typeof ArticleIntentSchema>;

export const articleIntentLabels: Record<ArticleIntent, string> = {
  'oem-development': 'OEM Development',
  'private-label': 'Private Label & Customization',
  'costs-quotes': 'Costs & Quotes',
  quality: 'Supplier Quality & Audits',
  'supply-chain': 'Supply Chain Strategy',
  wholesale: 'Wholesale & Product Selection',
  'specs-certifications': 'Specifications & Certification',
};

/** Admin list filter and label for content stored before categories were required. Never stored. */
export const NO_ARTICLE_INTENT_LABEL = 'No category yet';

// Reviewed public URLs only. Never infer from keywords or rewrite previously published content.
// Every article published before categories were required has an entry here.
export const legacyArticleIntents: ReadonlyMap<string, ArticleIntent> = new Map<
  string,
  ArticleIntent
>([
  ['prototype-to-mass-production-oem-odm', 'oem-development'],
  ['oem-project-brief-acceptance-40249243887', 'oem-development'],
  ['private-label-odm-customization', 'private-label'],
  ['private-label-to-real-brand-guide', 'private-label'],
  ['cost-to-prototype-tool-and-land-a-product-from-china', 'costs-quotes'],
  ['verify-chinese-supplier-quality-before-deposit', 'quality'],
  ['verify-hk-supplier-before-deposit', 'quality'],
  ['oem-headphone-sample-inspection-wecom-20261027', 'quality'],
  ['component-shortage-one-stop-vs-multiple-suppliers', 'supply-chain'],
  ['one-month-from-invisible-to-google-one', 'supply-chain'],
  ['wholesale-electronics-product-selection', 'wholesale'],
  ['spec-sheet-and-certifications', 'specs-certifications'],
]);

/** The stored category, else the reviewed slug default. Undefined only for old unpublished drafts. */
export function effectiveArticleIntent(content: {
  slug: string;
  intent?: ArticleIntent | undefined;
}): ArticleIntent | undefined {
  return content.intent ?? legacyArticleIntents.get(content.slug);
}
