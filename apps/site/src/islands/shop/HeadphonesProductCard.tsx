/**
 * Presentational Headphones catalog card (MIU 10).
 *
 * Plain activation opens the existing in-page detail section. Native modified
 * clicks open the standard product URL. Media flows through ProductMedia's ordered
 * source/fallback contract — lazy and low-priority so a page of cards does
 * not stampede the gated image function.
 *
 * Hierarchy is calibrated and browser-asserted: product identity strongest,
 * unit price display 14px/600 (`text-sm font-semibold`), the view-details
 * action 12px/500 (`text-xs font-medium`).
 */
import type { HeadphonesContent } from '../../i18n/headphones.ts';
import { isPlainProductClick, productBrowserPath } from '../../lib/seo/product-identity.ts';
import { effectiveCatalogPriceSummary } from './EffectiveCatalogPricingBlock.tsx';
import { ProductMedia } from './ProductMedia.tsx';
import { effectiveCatalogMoq } from './catalog-pricing.ts';
import type { Product } from './catalog-types.ts';

export interface HeadphonesProductCardProps {
  product: Product;
  list: HeadphonesContent['list'];
  imageUnavailableLabel: string;
  onOpen: (productId: string) => void;
}

export function HeadphonesProductCard({
  product,
  list,
  imageUnavailableLabel,
  onOpen,
}: HeadphonesProductCardProps) {
  const moq = effectiveCatalogMoq(product);
  return (
    <a
      href={productBrowserPath(product)}
      data-product-card={product._id}
      onClick={(event) => {
        if (isPlainProductClick(event)) {
          event.preventDefault();
          onOpen(product._id);
        }
      }}
      className="group relative flex flex-col overflow-hidden rounded-[var(--radius-card)] border border-slate-200 bg-white text-left shadow-sm transition hover:-translate-y-1 hover:border-brand-200 hover:shadow-[var(--shadow-card)] motion-reduce:transition-none motion-reduce:hover:translate-y-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-600 focus-visible:ring-offset-2"
    >
      <div className="relative aspect-square overflow-hidden bg-white">
        <ProductMedia
          imagePresentation={product.imagePresentation}
          sizes="(min-width: 1280px) 280px, (min-width: 1024px) calc(33vw - 52px), (min-width: 640px) calc(50vw - 56px), calc(100vw - 80px)"
          sources={product.images ?? []}
          alt={product.name}
          unavailableLabel={imageUnavailableLabel}
          loading="lazy"
          fetchPriority="low"
          imageClassName="p-6 transition duration-300 group-hover:scale-105 motion-reduce:transition-none motion-reduce:group-hover:scale-100"
        />
      </div>

      <div className="flex flex-1 flex-col border-t border-slate-100 p-4">
        <h4 className="font-display text-base font-semibold text-ink group-hover:text-brand-700">
          {product.name}
        </h4>
        {product.modName && (
          <p className="mt-1 text-xs font-medium uppercase tracking-wide text-ink-muted">
            {product.modName}
          </p>
        )}
        {/* A-1: list cards carry identity, image, price and MOQ only. The description
            (which may hold Alibaba boilerplate or promo wording) lives on the detail
            page, so no marketing copy leaks into catalog lists. */}

        <div className="mt-auto pt-4">
          <div className="flex items-center justify-between text-xs text-ink-muted">
            {moq !== undefined && (
              <span>
                {list.moqLabel}: <strong>{moq}</strong>
              </span>
            )}
            <span data-product-card-price className="text-sm font-semibold text-brand-700">
              {effectiveCatalogPriceSummary(product, 'Request a quote')}
            </span>
          </div>
          <div
            data-product-card-action
            className="mt-3 flex items-center gap-1.5 text-xs font-medium text-brand-600 transition group-hover:text-brand-700"
          >
            {list.viewDetail}
            <svg
              className="h-3.5 w-3.5"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              aria-hidden="true"
            >
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </div>
        </div>
      </div>
    </a>
  );
}
