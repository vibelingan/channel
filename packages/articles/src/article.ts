import { z } from 'zod';
import { ArticleDocumentSchema, readArticleInput } from './document.ts';
import { ArticleIntentSchema } from './intents.ts';

export const ArticleContentSchema = z
  .object({
    title: z.string().trim().max(200),
    slug: z.string().trim().max(120),
    excerpt: z.string().trim().max(500).default(''),
    authorName: z.string().trim().max(120).default(''),
    seoTitle: z.string().trim().max(200).default(''),
    seoDescription: z.string().trim().max(320).default(''),
    // Optional with no default only so content stored before categories were required still
    // parses and hashes identically. Writers must supply one (see draft-service and release-store).
    intent: ArticleIntentSchema.optional(),
    body: ArticleDocumentSchema,
  })
  .strict();
export type ArticleContent = z.infer<typeof ArticleContentSchema>;
/**
 * Readers parse published content strictly and re-hash it, so a reader on a lower number cannot
 * read content that uses newer fields. Raise this whenever ArticleContentSchema gains a field.
 * The Blog page service reports the number it reads; a test deploy checks it first.
 */
export const ARTICLE_CONTENT_VERSION = 2;
export function parseArticleContent(input: unknown): ArticleContent {
  return readArticleInput(ArticleContentSchema, input);
}
