import { ArticleIntentSchema, articleIntentLabels } from '@vibelingan-channel/articles';

export const intentOptions = [...ArticleIntentSchema.options, 'unclassified' as const].map(
  (value) => ({ value, label: articleIntentLabels[value] }),
);
