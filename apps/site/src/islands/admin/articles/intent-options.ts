import { ArticleIntentSchema, articleIntentLabels } from '@vibelingan-channel/articles';

/** Exactly the seven categories; "No category yet" exists only as a list filter. */
export const intentOptions = ArticleIntentSchema.options.map((value) => ({
  value,
  label: articleIntentLabels[value],
}));
