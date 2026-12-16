import type { CatalogDetailPublication } from './public-version.ts';

export const STOREFRONT_COPY_VERSION = '2026-12-17.2';
const manufacturer = 'Experienced Headphones Manufacturer';
const company =
  'Channel Technology Ltd is engaged in the research, development, production, and sale of ';
const history =
  'Established in 2004, we export 60,000 to 100,000 pieces per month to the US and Europe.';
const introductions = ['wired and wireless headsets.', 'Consumer Electronics'].map((business) => [
  manufacturer,
  company + business,
  history,
]);
const factory = [
  'Company Introduction',
  '4,000m2 Factory',
  'Our 4,000m2 factory employs more than 4 R&D team members and engineers, who enable us to offer comprehensive OEM and ODM services.',
  'We also accept large and small orders and offer a free return service to protect the interests of our customers.',
];
const boxes = [
  'Select your favorite Retail Boxes',
  'Over 50 READY-TO-GO Packaging Designs for your selections to help saving your workloads.',
];
const promotion = [
  'Over 20 patented private models',
  'The faith of R&D that we have more than 20 patented private models that also practically provide a one-stop solution from sketch ideas to end products',
  'Participate the Trade Shows',
  'Except Online promotions, Channel is also active in participating different trade shows over the world.',
  'High Reputation from Clients',
  'Channel always focuses on customer experience. Please contact us for any inquiry!',
];
const services = [
  'Headphones Headsets',
  'Headphones Earphones',
  'Clock & Watch',
  'Kids Headphone Earphone',
  'Wired Headphone Earphone',
].map((category) => [
  `Hot Sale ${category}`,
  '♥ Our services',
  '1. Sample can be provided.',
  '2. Small volume orders accepted.',
  '3. OEM and ODM are welcome.',
]);
const templates = [
  ...introductions,
  ...services,
  ['Welcome to contact us for a bigger discount for delivery.'],
  [
    'Please feel free to contact us for any inquiry!',
    'Welcome to visit our website: https://channeltec.en.alibaba.com to find more products.',
  ],
  [...factory, ...boxes, ...promotion],
  [...factory, ...promotion],
  ['Related Products', 'Why Choose Us', 'FAQ'],
  ['Related Products', 'WHY US', 'FAQ'],
];

// Limit the correction to this supplier's known sentence. No substitutions
// in arbitrary identifiers, product facts or compatibility claims.
function fixSpelling(text: string) {
  return text.replace(
    /(connections to Phones, Tablets, TV and PC which (?:BT )?(?:is )?)avaliable\b/g,
    '$1available',
  );
}

const joinedWords = new Map([
  ['WiredHeadset', 'Wired Headset'],
  ['AudioHeadset', 'Audio Headset'],
  ['ReductionSubwoofer', 'Reduction Subwoofer'],
  ['EarphonesSupport', 'Earphones Support'],
]);

// Match whole lines only. Never cut everything after a heading or guess facts.
function cleanDescription(text: string) {
  const lines = text.split(/\r?\n/);
  const removed = new Set<number>();
  for (let i = 0; i < lines.length; ) {
    const match = templates.find((t) =>
      t.every(
        (line, j) =>
          lines[i + j] === line ||
          (line === '♥ Our services' && lines[i + j] === '&hearts; Our services'),
      ),
    );
    if (!match) {
      i++;
      continue;
    }
    if (match[0] === factory[0] && lines[i - 1] === 'Related Products') removed.add(i - 1);
    for (let j = 0; j < match.length; j++) removed.add(i++);
  }
  if (!removed.size) {
    const description = fixSpelling(text);
    return description === text ? undefined : { description, keep: () => true };
  }
  const kept = lines.filter((_, i) => !removed.has(i));
  if (kept[0] === 'Product Description') {
    removed.add(lines.indexOf('Product Description'));
    kept.shift();
  }
  if (kept.at(-1) === 'Product Description') {
    removed.add(lines.lastIndexOf('Product Description'));
    kept.pop();
  }
  const description = kept.join('\n').trim();
  if (description && !/[\p{L}\p{N}]/u.test(description)) return;
  // The importer may join several adjacent lines into one paragraph.
  // Match only complete removed lines. A number inside one is not a note.
  const compact = (s: string) =>
    s.replaceAll('&hearts;', '♥').replaceAll(' — ', ' ').replace(/\s/g, '');
  const discarded = lines.map((line, i) => (removed.has(i) ? compact(line) : null));
  const retained = compact(description);
  function keep(note: string) {
    const target = compact(note);
    if (!target || retained.includes(target)) return true;
    for (const start of removed) {
      let offset = 0;
      for (let j = start; j < discarded.length; j++) {
        const part = discarded[j];
        if (!part || !target.startsWith(part, offset)) break;
        offset += part.length;
        if (offset === target.length) return false;
      }
    }
    return true;
  }
  return { description: fixSpelling(description), keep };
}

export const storefrontBrand =
  /\b(?:i[ _-]?Phones?|i[ _-]?Pads?|i[ _-]?Pods?|AirPods?|Apple|Samsung|Sony|JBL|Beats|Bose|Huawei|Xiaomi)\b/i;
const offer = /^(?:(?:hot[ -](?:selling|sales?)|best[ -](?:selling|seller)|new arrival) +)+/i;
function cleanName(original: string) {
  if (storefrontBrand.test(original)) return original;
  const normalized = original.replace(/[ \t]+/g, ' ');
  const title = normalized.replace(offer, '');
  if (
    !title ||
    /^(?:for|with|of|and|to|products?)(?: |$)|^(?:[^\p{L}\p{N}])|\b(?:for|with|to|and|of)$/iu.test(
      title,
    )
  )
    return original;
  if (title !== normalized && /^\S+ for /i.test(title)) return original;
  if (
    title !== normalized &&
    !/\b(?:headphones?|headsets?|earphones?|earbuds?|speakers?|clocks?|watches|watch|toys?)\b/i.test(
      title,
    )
  )
    return original;
  const spaced = title
    .split(' ')
    .map((word) => joinedWords.get(word) ?? word)
    .join(' ');
  return spaced.length <= 1000 ? spaced : title;
}

function field(obj: unknown, key: string): unknown {
  return obj && typeof obj === 'object' ? Reflect.get(obj, key) : undefined;
}

// Only approved text can leave this boundary. The candidate is used for
// equality checks on older approvals, never as the source of a public value.
export function storefrontCopy(product: object, publication: CatalogDetailPublication) {
  const key = field(product, 'alibabaPrimarySourceKey');
  if (typeof key !== 'string' || !key.trim()) return publication;
  const receipt = field(product, 'catalogDetailApprovalReceipt');
  if (receipt !== undefined && field(receipt, 'revision') !== publication.revision)
    return publication;
  const parts = field(receipt, 'supplierParts');
  if (parts !== undefined && (!parts || typeof parts !== 'object' || Array.isArray(parts)))
    return publication;
  const source = field(product, 'detailSourceCandidate');
  const { header, content, noteBlocks } = publication;
  const matches =
    field(product, 'detailSourceOwner') === `alibaba:${key}` && field(source, '_id') === header._id;
  function supplier(part: 'name' | 'description', property: 'name' | 'descriptionText') {
    const flag = field(parts, part);
    return flag === undefined
      ? matches && field(source, property) === header[property]
      : flag === true;
  }
  const name = supplier('name', 'name') ? cleanName(header.name) : header.name;
  const edit =
    header.descriptionText && supplier('description', 'descriptionText')
      ? cleanDescription(header.descriptionText)
      : undefined;
  // Do not leave a product without any detail. A product that has only
  // boilerplate plus approved specs can display the specs alone.
  if (!edit || (!edit.description && !header.facts.length && !content?.specifications.length))
    return name === header.name ? publication : { ...publication, header: { ...header, name } };
  const { descriptionText: _original, ...base } = header;
  return {
    ...publication,
    header: { ...base, name, ...(edit.description ? { descriptionText: edit.description } : {}) },
    ...(content
      ? {
          content: {
            ...content,
            notes: content.notes.filter(edit.keep).map(fixSpelling),
            specifications: content.specifications.map((item) =>
              item.name === 'Function' ? { ...item, value: fixSpelling(item.value) } : item,
            ),
          },
        }
      : {}),
    ...(noteBlocks
      ? {
          noteBlocks: noteBlocks
            .filter((block) => edit.keep(block.text))
            .map((block) => ({ ...block, text: fixSpelling(block.text) })),
        }
      : {}),
  };
}
