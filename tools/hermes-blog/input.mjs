import { z } from 'zod';
/** The website's seven article categories, in the order the admin shows them. */
export const categoryNames = {
  'oem-development': 'OEM／一站式开发',
  'private-label': '贴牌与定制',
  'costs-quotes': '成本与报价',
  quality: '验厂与品质',
  'supply-chain': '供应链观点',
  wholesale: '批发与选品',
  'specs-certifications': '规格与认证',
};
export const articleCategory = z.enum(Object.keys(categoryNames));
export const categoryChoices = Object.entries(categoryNames)
  .map(([id, name]) => `${id}（${name}）`)
  .join('、');
export const draftInput = z
  .object({
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9:_-]{1,128}$/)
      .describe('同一篇生成结果的稳定编号，重试不能更换。'),
    externalTaskId: z.string().min(1).max(200),
    title: z.string().min(1).max(200),
    intent: articleCategory
      .describe(
        `文章分类，七选一：${categoryChoices}。新文章必须选一个；只有原样重试此前未带分类保存的同一篇时才省略。`,
      )
      .optional(),
    slug: z.string().max(120).optional(),
    excerpt: z.string().max(500).optional(),
    authorName: z.string().max(120).optional(),
    seoTitle: z.string().max(200).optional(),
    seoDescription: z.string().max(320).optional(),
    format: z.enum(['markdown', 'article-json-v1']),
    body: z.union([
      z.string().max(131072),
      z.object({ schemaVersion: z.literal(1), document: z.record(z.unknown()) }).strict(),
    ]),
  })
  .strict();
