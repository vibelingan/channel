import { z } from 'zod';
export const draftInput = z
  .object({
    idempotencyKey: z
      .string()
      .regex(/^[A-Za-z0-9:_-]{1,128}$/)
      .describe('同一篇生成结果的稳定编号，重试不能更换。'),
    externalTaskId: z.string().min(1).max(200),
    title: z.string().min(1).max(200),
    intent: z
      .enum([
        'oem-development',
        'private-label',
        'costs-quotes',
        'quality',
        'supply-chain',
        'wholesale',
        'specs-certifications',
      ])
      .describe(
        '买家主要想解决的问题。按顺序对应 OEM 一站式开发、贴牌与定制、成本与报价、验厂与品质、供应链观点、批发与选品、规格与认证。无法判断时省略，重试沿用原稿。',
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
