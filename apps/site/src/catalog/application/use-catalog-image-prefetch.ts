import type { CatalogImagePresentation } from '@vibelingan-channel/shared/catalog-image-presentation';
import { useEffect } from 'react';
import { apiMediaUrl } from '../../lib/api-url.ts';
import {
  catalogGalleryImageSizes,
  imageCandidateAttributes,
  responsiveImageAttributes,
  responsiveImageCandidates,
  siteCatalogImagePath,
} from '../presentation/responsive-images.ts';
import { createImagePrefetchQueue } from './catalog-image-prefetch.ts';

export function galleryPrefetchImages(
  sources: readonly string[],
  firstPhoto: string,
  presentation?: CatalogImagePresentation,
  apiOrigin?: string,
) {
  const unique = [...new Set(sources.map(apiMediaUrl))];
  if (!apiOrigin) {
    // Catalog expansion already uses the API host for both the preview and the click.
    return unique.slice(0, 9).map((src) => ({
      src,
      ...responsiveImageAttributes(src, presentation, catalogGalleryImageSizes),
    }));
  }

  // A configuration switch on the storefront opens its first photo at the site origin.
  // Speculate at most one queue batch. An unbounded original waits for a real selection.
  const images = [];
  for (const source of unique) {
    if (source === firstPhoto) continue;
    const src = siteCatalogImagePath(source, apiOrigin);
    const candidates = responsiveImageCandidates(source, presentation);
    if (!src || !candidates?.length) continue;
    const attrs = imageCandidateAttributes(
      candidates,
      catalogGalleryImageSizes,
      (url) => siteCatalogImagePath(url, apiOrigin) ?? url,
    );
    images.push({ src, ...attrs });
    if (images.length === 2) break;
  }
  return images;
}

export function canPrefetchGallery(connection: unknown, apiOrigin?: string) {
  if (!connection || typeof connection !== 'object') return true;
  const type = Reflect.get(connection, 'effectiveType');
  return (
    Reflect.get(connection, 'saveData') !== true &&
    type !== 'slow-2g' &&
    type !== '2g' &&
    !(apiOrigin && type === '3g')
  );
}

/** Wait for the visible hero, then idle-prefetch a bounded set of SKU photos. */
export function useCatalogImagePrefetch(
  sources: readonly string[],
  firstPhoto: string | undefined,
  presentation?: CatalogImagePresentation,
  apiOrigin?: string,
) {
  const key =
    firstPhoto && sources.length
      ? JSON.stringify(galleryPrefetchImages(sources, firstPhoto, presentation, apiOrigin))
      : undefined;
  useEffect(() => {
    if (!key) return;
    // Decode only this hook's own stable key, never an external response.
    const images: { src: string; srcSet?: string; sizes?: string }[] = JSON.parse(key);
    if (!images.length) return;
    const descriptors = new Map(images.map((image) => [image.src, image]));
    const queue = createImagePrefetchQueue(
      (source) =>
        new Promise<void>((resolve) => {
          const image = new Image();
          image.fetchPriority = 'low';
          image.referrerPolicy = 'no-referrer';
          image.onload = image.onerror = () => resolve();
          const descriptor = descriptors.get(source);
          if (descriptor?.srcSet) {
            image.sizes = descriptor.sizes ?? catalogGalleryImageSizes;
            image.srcset = descriptor.srcSet;
          }
          // Match the displayed image so a click can reuse the ongoing download.
          image.src = source;
        }),
    );
    const start = () => {
      if (canPrefetchGallery(Reflect.get(navigator, 'connection'), apiOrigin))
        queue.enqueue(images.map((image) => image.src));
    };
    const idle =
      typeof window.requestIdleCallback === 'function'
        ? window.requestIdleCallback(start, { timeout: 1500 })
        : undefined;
    const timer = idle === undefined ? window.setTimeout(start, 500) : undefined;
    return () => {
      if (idle !== undefined) window.cancelIdleCallback(idle);
      if (timer !== undefined) window.clearTimeout(timer);
      queue.stop();
    };
  }, [key, apiOrigin]);
}
