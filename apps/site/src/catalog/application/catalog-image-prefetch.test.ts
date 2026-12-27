import assert from 'node:assert/strict';
import test from 'node:test';
import { catalogGalleryImageSizes } from '../presentation/responsive-images.ts';
import { createImagePrefetchQueue } from './catalog-image-prefetch.ts';
import { canPrefetchGallery, galleryPrefetchImages } from './use-catalog-image-prefetch.ts';

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
test('image queue deduplicates queued/in-flight/completed URLs and limits concurrency', async () => {
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const queue = createImagePrefetchQueue((source) => {
    started.push(source);
    return new Promise<void>((resolve) => finish.set(source, resolve));
  });
  queue.enqueue(['black', 'white', 'pink', 'white']);
  await tick();
  assert.deepEqual(started, ['black', 'white']);
  queue.enqueue(['black', 'pink']);
  finish.get('black')?.();
  await tick();
  assert.deepEqual(started, ['black', 'white', 'pink']);
  finish.get('white')?.();
  finish.get('pink')?.();
  await tick();
  queue.enqueue(['black', 'white', 'pink']);
  await tick();
  assert.equal(started.length, 3);
});
test('failed speculation drains the queue; navigation stops only queued work', async () => {
  const started: string[] = [];
  let finish: (() => void) | undefined;
  const queue = createImagePrefetchQueue(async (source) => {
    started.push(source);
    if (source === 'broken') throw new Error('network');
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
  }, 1);
  queue.enqueue(['broken', 'white', 'pink']);
  await tick();
  assert.deepEqual(started, ['broken', 'white']);
  queue.stop();
  finish?.();
  queue.enqueue(['new']);
  await tick();
  assert.deepEqual(started, ['broken', 'white']);
});
test('invalid concurrency cannot silently stall a queue', () => {
  for (const n of [0, -1, 1.5, Number.POSITIVE_INFINITY])
    assert.throws(() => createImagePrefetchQueue(async () => {}, n));
});

test('storefront warms only alternate sized photos at their click URL, within one batch', () => {
  const api = 'https://api.example.test';
  const first = `${api}/api/images/first`;
  const alternate = `${api}/api/images/alternate`;
  const other = `${api}/api/images/other`;
  const extra = `${api}/api/images/extra`;
  const foreign = 'https://other.example.test/api/images/foreign';
  const presentation = Object.fromEntries(
    [first, alternate, other, extra, foreign].map((url) => [
      url,
      [160, 640].map((width) => ({ url: `${url}?w=${width}`, width, height: width })),
    ]),
  );
  const sources = [
    first,
    foreign,
    `${api}/api/images/original`,
    alternate,
    alternate,
    other,
    extra,
  ];
  assert.deepEqual(
    galleryPrefetchImages(sources, first, presentation, api),
    ['alternate', 'other'].map((name) => ({
      src: `/api/images/${name}`,
      sizes: catalogGalleryImageSizes,
      srcSet: `/api/images/${name}?w=160 160w, /api/images/${name}?w=640 640w`,
    })),
  );
  assert.deepEqual(galleryPrefetchImages(sources, first, undefined, api), []);
  assert.deepEqual(galleryPrefetchImages([], first, presentation, api), []);
  assert.equal(galleryPrefetchImages([alternate], first, presentation)[0]?.src, alternate);
});

test('slow links and data saver skip idle photos, including 3G', () => {
  const api = 'https://api.example.test';
  for (const effectiveType of ['slow-2g', '2g', '3g']) {
    assert.equal(canPrefetchGallery({ effectiveType }, api), false);
  }
  assert.equal(canPrefetchGallery({ effectiveType: '4g', saveData: true }), false);
  assert.equal(canPrefetchGallery({ effectiveType: '4g' }, api), true);
  assert.equal(canPrefetchGallery(undefined, api), true);
  assert.equal(canPrefetchGallery({ effectiveType: '3g' }), true, 'preserve catalog expansion');
});
