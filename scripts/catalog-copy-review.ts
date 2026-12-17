/**
 * Private, offline before/after evidence. Read a protected NDJSON projection of
 * published products. Never serialize candidates, receipts, IDs of suppliers,
 * unpublished drafts or admin fields to the review file.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { resolvePublicVersion } from '../packages/shared/src/catalog/public-version.ts';
import {
  STOREFRONT_COPY_VERSION,
  storefrontBrand,
} from '../packages/shared/src/catalog/storefront-copy.ts';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw Error('Expected private NDJSON input and new JSON output paths');
const seen = new Set<string>();
const records = readFileSync(input, 'utf8')
  .trim()
  .split(/\r?\n/)
  .map((line) => {
    const product = JSON.parse(line);
    const view = resolvePublicVersion(product, { detailEnabled: true });
    if (
      product.published !== true ||
      (Object.hasOwn(product, 'archived') && product.archived !== false) ||
      view.kind !== 'approved' ||
      seen.has(product._id)
    )
      throw Error('Expected unique, published, approved products');
    seen.add(product._id);
    const original = product.catalogDetailPublication;
    const current = view.publication;
    const before = {
      name: original.header.name,
      description: original.header.descriptionText ?? null,
      notes: original.content?.notes ?? [],
    };
    const after = {
      name: current.header.name,
      description: current.header.descriptionText ?? null,
      notes: current.content?.notes ?? [],
    };
    const review: string[] = [];
    if (!product.alibabaPrimarySourceKey) review.push('无阿里来源，保留原文');
    if (storefrontBrand.test([before.name, before.description, ...before.notes].join(' ')))
      review.push('核对品牌、兼容性和搜索摘要');
    if (!after.description) review.push('检查现有规格是否足够');
    if (/^(?:Hot[ -](?:Sell|Sale)|Best[ -]Sell|New Arrival)/i.test(after.name))
      review.push('检查标题是否通顺');
    if (
      /Research & Development|Experienced Headphones Manufacturer|4,000m2 Factory/i.test(
        after.description ?? '',
      )
    )
      review.push('核对厂家介绍与具体服务范围');
    return {
      id: product._id,
      revision: current.revision,
      rule: STOREFRONT_COPY_VERSION,
      before,
      after,
      review,
    };
  });
writeFileSync(output, JSON.stringify(records, null, 2), { mode: 0o600, flag: 'wx' });
console.log({
  products: records.length,
  titles: records.filter((r) => r.before.name !== r.after.name).length,
  descriptions: records.filter((r) => r.before.description !== r.after.description).length,
  review: records.filter((r) => r.review.length).length,
});
