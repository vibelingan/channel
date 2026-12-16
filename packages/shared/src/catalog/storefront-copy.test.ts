import assert from 'node:assert/strict';
import test from 'node:test';
import { publicItem } from './public-projection.ts';
import { resolvePublicVersion } from './public-version.ts';

const intro = [
  'Experienced Headphones Manufacturer',
  'Channel Technology Ltd is engaged in the research, development, production, and sale of wired and wireless headsets.',
  'Established in 2004, we export 60,000 to 100,000 pieces per month to the US and Europe.',
] as const;
const name = 'Hot Selling H-20  Wired Headphones';
const spec = 'Cable length: 1.2 m';
const descriptionText = [...intro, spec].join('\n');
const header = {
  _id: 'example',
  name,
  descriptionText,
  schemaVersion: 'catalog-product-detail-v1',
  images: [],
  facts: [],
  offers: [],
};
const notes = [intro[0], intro.slice(1).join(' '), spec];
const publication = {
  revision: 'r1',
  state: 'approved',
  header,
  variantCount: 0,
  content: {
    schemaVersion: 'catalog-content-v1',
    specifications: [],
    packaging: [{ name: 'Box', value: '1 cable' }],
    notes,
  },
  noteBlocks: notes.map((text) => ({ kind: 'paragraph', text })),
};
const linked = {
  _id: header._id,
  alibabaPrimarySourceKey: 'source',
  detailSourceOwner: 'alibaba:source',
  detailSourceCandidate: header,
  catalogDetailPublication: publication,
};
function read(product: unknown) {
  const view = resolvePublicVersion(product, { detailEnabled: true });
  assert.equal(view.kind, 'approved');
  return view.publication;
}

test('legacy linked copy is consistent on the card, text and structured detail without changing stored data', () => {
  const before = structuredClone(linked);
  const view = read(linked);
  assert.equal(view.header.name, 'H-20 Wired Headphones');
  assert.equal(view.header.descriptionText, spec);
  assert.deepEqual(view.content?.notes, [spec]);
  assert.deepEqual(view.noteBlocks, [{ kind: 'paragraph', text: spec }]);
  assert.deepEqual(view.content?.packaging, publication.content.packaging);
  const card = publicItem('products', linked, { enableCatalogDetail: true }).doc;
  assert.equal(card.name, view.header.name);
  assert.equal(card.description, spec);
  assert.equal('detailSourceCandidate' in card, false);
  assert.deepEqual(linked, before);
  assert.deepEqual(read({ ...linked, catalogDetailPublication: view }), view);
});

test('private edits are never shown and the published fields are handled independently', () => {
  const changed = (patch: object) =>
    read({ ...linked, detailSourceCandidate: { ...header, ...patch } });
  assert.equal(changed({ name: 'Private edit' }).header.name, name);
  assert.equal(changed({ name: 'Private edit' }).header.descriptionText, spec);
  assert.equal(changed({ descriptionText: 'Different' }).header.name, 'H-20 Wired Headphones');
  assert.deepEqual(changed({ descriptionText: 'Different' }).content, publication.content);
  for (const patch of [
    { alibabaPrimarySourceKey: null },
    { detailSourceOwner: 'manual' },
    { detailSourceCandidate: null },
    { detailSourceCandidate: { ...header, _id: 'other' } },
  ]) {
    assert.deepEqual(read({ ...linked, ...patch }), publication);
  }
});
test('new approvals use only their own field provenance across later syncs', () => {
  const fresh = { ...linked, detailSourceCandidate: undefined, detailSourceOwner: undefined };
  const receipt = (revision: string, owned: boolean) => ({
    ...fresh,
    catalogDetailApprovalReceipt: {
      revision,
      supplierParts: { name: owned, description: !owned, gallery: false, descriptionImages: false },
    },
  });
  assert.equal(read(receipt('r1', true)).header.name, 'H-20 Wired Headphones');
  assert.equal(read(receipt('r1', true)).header.descriptionText, descriptionText);
  assert.equal(read(receipt('r1', false)).header.name, name);
  assert.equal(read(receipt('r1', false)).header.descriptionText, spec);
  assert.deepEqual(read(receipt('r0', true)), publication);
  assert.equal(
    read({
      ...linked,
      ...{ catalogDetailApprovalReceipt: receipt('r1', false).catalogDetailApprovalReceipt },
    }).header.name,
    name,
  );
});
test('small variations, empty results, unknown facts, branded and broken titles are left alone', () => {
  const show = (title: string, description: string, extra: string[] = []) => {
    const revised = { ...header, name: title, descriptionText: description };
    return read({
      ...linked,
      detailSourceCandidate: revised,
      catalogDetailPublication: {
        ...publication,
        header: revised,
        content: { ...publication.content, notes: [...notes, ...extra] },
        noteBlocks: undefined,
      },
    });
  };
  for (const title of [
    'Hot Selling',
    'Hot Sale for Headphones',
    'Hot Selling H-20 with iPhone',
    'Hot Selling Fit',
    'Hot Selling New Headset for I Phone',
    'Hot Selling America for Gaming Headphones',
    'New Arrival USB Headset for',
  ]) {
    assert.equal(show(title, descriptionText).header.name, title);
  }
  const incomplete = intro.join('\n');
  for (const body of [
    incomplete,
    descriptionText.replace('2004', '2005'),
    `${spec}\nCompany Introduction\nCustom 30 mm driver`,
  ]) {
    assert.equal(show(name, body).header.descriptionText, body);
  }
  const extra = ['100', 'Wired', 'Factory', 'Channel Technology Ltd'];
  assert.deepEqual(show(name, descriptionText, extra).content?.notes, [spec, ...extra]);
  const second = descriptionText.replace('wired and wireless headsets.', 'Consumer Electronics');
  assert.equal(show(name, second).header.descriptionText, spec);
});

test('hide a template-only description when approved specifications remain, including structured notes', () => {
  const source = {
    ...header,
    descriptionText: intro.join('\n'),
    facts: [{ name: 'Material', value: 'ABS' }],
  };
  const approved = {
    ...publication,
    header: source,
    content: { ...publication.content, notes: notes.slice(0, 2) },
    noteBlocks: publication.noteBlocks.slice(0, 2),
  };
  const view = read({
    ...linked,
    detailSourceCandidate: source,
    catalogDetailPublication: approved,
  });
  assert.equal('descriptionText' in view.header, false);
  assert.deepEqual(view.header.facts, source.facts);
  assert.deepEqual(view.noteBlocks, []);
  assert.deepEqual(view.content?.notes, []);
});

test('literal spelling fixes stay consistent in structured and plain text without changing model tokens or manual copy', () => {
  const raw = 'BT connections to Phones, Tablets, TV and PC which BT is avaliable';
  const corrected = raw.replace('avaliable', 'available');
  const source = {
    ...header,
    name: 'P2961 WiredHeadset AudioHeadset X-WiredHeadset-9',
    descriptionText: raw,
  };
  const spec = { name: 'Function', value: raw };
  const approved = {
    ...publication,
    header: source,
    content: { ...publication.content, specifications: [spec], notes: [`Function — ${raw}`] },
    noteBlocks: [{ kind: 'paragraph', text: `Function — ${raw}` }],
  };
  const doc = { ...linked, detailSourceCandidate: source, catalogDetailPublication: approved };
  const v = read(doc);
  assert.equal(v.header.name, 'P2961 Wired Headset Audio Headset X-WiredHeadset-9');
  assert.equal(v.header.descriptionText, corrected);
  assert.deepEqual(v.content?.specifications, [{ ...spec, value: corrected }]);
  assert.equal(v.content?.notes[0], `Function — ${corrected}`);
  assert.equal(v.noteBlocks?.[0]?.text, v.content?.notes[0]);
  assert.deepEqual(
    read({
      ...doc,
      catalogDetailApprovalReceipt: {
        revision: 'r1',
        supplierParts: { name: false, description: false },
      },
    }),
    approved,
  );
  assert.equal(
    read({ ...doc, detailSourceCandidate: { ...source, descriptionText: 'another' } }).header
      .descriptionText,
    raw,
  );
});
