import { z } from 'zod';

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
// An explicit clear must override the legacy lookup even after a reload.
export const ArticleClassificationSchema = ArticleIntentSchema.or(z.literal('unclassified'));
export type ArticleClassification = z.infer<typeof ArticleClassificationSchema>;

export const articleIntentLabels: Record<ArticleClassification, string> = {
  'oem-development': 'OEM Development',
  'private-label': 'Private Label & Customization',
  'costs-quotes': 'Costs & Quotes',
  quality: 'Supplier Quality & Audits',
  'supply-chain': 'Supply Chain Strategy',
  wholesale: 'Wholesale & Product Selection',
  'specs-certifications': 'Specifications & Certification',
  unclassified: 'Unclassified',
};

// Reviewed public URLs only. Never infer from keywords or rewrite previously published content.
export const legacyArticleIntents = new Map<string, ArticleIntent>([
  ['prototype-to-mass-production-oem-odm', 'oem-development'],
  ['oem-project-brief-acceptance-40249243887', 'oem-development'],
  ['private-label-odm-customization', 'private-label'],
  ['private-label-to-real-brand-guide', 'private-label'],
  ['cost-to-prototype-tool-and-land-a-product-from-china', 'costs-quotes'],
  ['verify-chinese-supplier-quality-before-deposit', 'quality'],
  ['verify-hk-supplier-before-deposit', 'quality'],
  ['oem-headphone-sample-inspection-wecom-20261027', 'quality'],
  ['component-shortage-one-stop-vs-multiple-suppliers', 'supply-chain'],
  ['wholesale-electronics-product-selection', 'wholesale'],
  ['spec-sheet-and-certifications', 'specs-certifications'],
]);

export function articleClassification(content: {
  slug: string;
  intent?: ArticleClassification | undefined;
}): ArticleClassification {
  return content.intent ?? legacyArticleIntents.get(content.slug) ?? 'unclassified';
}
