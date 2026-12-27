import { z } from 'zod';

export const templateSchema = z.enum([
  'home',
  'marketing',
  'product',
  'collection',
  'article',
  'blog',
  'video',
]);
export const deviceSchema = z.enum(['mobile', 'desktop']);
export const versionSchema = z.string().regex(/^[0-9a-f]{8,40}$/);
export const maxTimingMs = 600_000;
export const maxCls = 100;
const timing = z.number().int().min(0).max(maxTimingMs).nullable();

// Keep the actual metrics independent. A page without interaction is never a fast INP.
export const webVitalsSchema = z
  .object({
    consent: z.literal(true),
    template: templateSchema,
    device: deviceSchema,
    version: versionSchema,
    lcpMs: timing,
    cls: z.number().min(0).max(maxCls).nullable(),
    inpMs: timing,
    interaction: z.enum(['measured', 'none', 'unavailable']),
  })
  .strict()
  .refine((s) => (s.interaction === 'measured') === (s.inpMs !== null))
  .refine((s) => s.lcpMs !== null || s.cls !== null || s.inpMs !== null);
export type WebVitalsSample = z.infer<typeof webVitalsSchema>;
