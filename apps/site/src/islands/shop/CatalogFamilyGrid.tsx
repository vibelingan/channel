import { useSyncExternalStore } from 'react';
import { catalogCardImageSizes } from '../../catalog/presentation/responsive-images.ts';
import type { CatalogContent, CatalogFamilyContent } from '../../i18n/catalog.ts';
import { isPlainProductClick, productBrowserPath } from '../../lib/seo/product-identity.ts';
import { CatalogPagination, type NativePageNavigation } from './CatalogPagination.tsx';
import { effectiveCatalogPriceSummary } from './EffectiveCatalogPricingBlock.tsx';
import { ProductMedia } from './ProductMedia.tsx';
import { effectiveCatalogMoq } from './catalog-pricing.ts';
import type { Product } from './catalog-types.ts';
import { CATALOG_PAGE_SIZE, type NumberedCatalogState } from './numbered-catalog-state.ts';

interface Props {
  content: CatalogContent;
  family: CatalogFamilyContent;
  state: NumberedCatalogState;
  selectedCategories: readonly string[];
  searchInput: string;
  onCategoriesChange: (categories: string[]) => void;
  onSearchInputChange: (search: string) => void;
  onRetry: () => void;
  onPageChange: (page: number) => void;
  onOpenProduct?: (productId: string) => void;
  filtersDisabled?: boolean;
  cardImageApiOrigin?: string;
  pageHref?: (page: number) => string;
  nativePagination?: NativePageNavigation;
}

const SKELETON_KEYS = ['family-1', 'family-2', 'family-3', 'family-4'] as const;
const subscribeToHydration = () => () => undefined;

export function hasUsableCatalogSlug(product: Product): product is Product & { slug: string } {
  return Boolean(product.slug?.trim());
}

/**
 * One catalog card. Activating it expands the detail band lower on the same page,
 * keyed by product id. That works for every published product, including legacy rows
 * that predate slugs. The href also supports opening the standard page in a new tab.
 *
 * The card owns its own border and fills its grid track as a flex column, so the grid
 * never has to paint separators behind it. Every region has a fixed place: square
 * media, a two-line title, then the meta row and action pinned to the bottom. Cards
 * therefore line up whatever the length of a product name.
 */
function CatalogProductCard({
  product,
  content,
  onOpenProduct,
  cardImageApiOrigin,
}: {
  product: Product;
  content: CatalogContent;
  onOpenProduct?: (productId: string) => void;
  cardImageApiOrigin?: string;
}) {
  const { list, detail } = content;
  const moq = effectiveCatalogMoq(product);
  const identifier = product.skuCode ?? product.modName ?? product.productCode;
  return (
    <a
      href={productBrowserPath(product)}
      data-product-card={product._id}
      onClick={(event) => {
        if (onOpenProduct && isPlainProductClick(event)) {
          event.preventDefault();
          onOpenProduct(product._id);
        }
      }}
      className="group flex h-full min-w-0 flex-col border border-slate-200 bg-white p-4 text-left transition hover:border-brand-300 focus-visible:outline-2 focus-visible:outline-inset focus-visible:outline-brand-700"
    >
      <div className="aspect-square shrink-0 overflow-hidden bg-surface-alt">
        <ProductMedia
          imagePresentation={product.imagePresentation}
          sizes={catalogCardImageSizes}
          sources={product.images ?? []}
          preferSiteImage={Boolean(cardImageApiOrigin)}
          siteImageApiOrigin={cardImageApiOrigin}
          alt={product.name}
          imageClassName="p-4 transition duration-300 group-hover:scale-[1.025] motion-reduce:transition-none motion-reduce:group-hover:scale-100"
        />
      </div>
      {/* Reserve the identifier line whether or not this product has one, so titles
          start at the same y across the row. */}
      <p className="mt-4 min-h-4 text-xs font-semibold uppercase text-brand-600">{identifier}</p>
      <h3 className="mt-1 line-clamp-2 font-display text-lg font-semibold text-ink group-hover:text-brand-700">
        {product.name}
      </h3>
      {/* A-1: no description on catalog cards — identity, image, price and MOQ only.
          Detail pages own the full copy, so list grids never surface boilerplate. */}
      <div className="mt-auto flex items-end justify-between gap-3 pt-4 text-sm">
        {moq !== undefined && (
          <span className="text-ink-muted">
            {list.moqLabel} {moq}
          </span>
        )}
        <span className="ml-auto text-right font-semibold text-brand-700" data-product-card-price>
          {catalogProductPrice(product, detail.inquiryCta)}
        </span>
      </div>
      {/* The action affordance stays the quietest line in the card: identity reads
          strongest, then price, then this. */}
      <span className="mt-3 block text-xs font-medium text-brand-700" data-product-card-action>
        {list.viewDetail}
      </span>
    </a>
  );
}

export function catalogProductPrice(product: Product, quoteLabel: string): string {
  return effectiveCatalogPriceSummary(product, quoteLabel);
}

export function CatalogFamilyGrid({
  content,
  family,
  state,
  selectedCategories,
  searchInput,
  onCategoriesChange,
  onSearchInputChange,
  onRetry,
  onPageChange,
  onOpenProduct,
  pageHref,
  nativePagination,
  filtersDisabled = false,
  cardImageApiOrigin,
}: Props) {
  const { list } = content;
  // The prerendered inputs have no handlers until React attaches. Early edits
  // would change the browser field without running a search or filter.
  const hydrated = useSyncExternalStore(
    subscribeToHydration,
    () => true,
    () => false,
  );
  const filtersReady = hydrated && !filtersDisabled;
  // Public products without a legacy slug still have a stable product-ID link.
  const products = state.products;
  const loadingInitial = state.committed === null && (state.pending || state.error === null);
  const page = state.committed?.page ?? 1;
  const start = products.length ? (page - 1) * CATALOG_PAGE_SIZE + 1 : 0;
  const progress = `${start}\u2013${start ? start + products.length - 1 : 0} of ${state.total ?? 0} ${list.resultsLabel}`;
  const announcement = filtersReady
    ? loadingInitial || state.pending
      ? list.loadingLabel
      : (state.error ?? progress)
    : list.preparingSearchLabel;

  const toggleCategory = (category: string) => {
    onCategoriesChange(
      selectedCategories.includes(category)
        ? selectedCategories.filter((candidate) => candidate !== category)
        : [...selectedCategories, category],
    );
  };

  return (
    <div className="mt-10" aria-busy={state.pending || undefined}>
      <div
        className={`flex flex-col gap-5 border-y border-slate-200 py-5 sm:flex-row sm:items-end ${
          family.categories.length > 0 ? 'sm:justify-between' : 'sm:justify-end'
        }`}
      >
        {family.categories.length > 0 && (
          <fieldset>
            <legend className="text-sm font-semibold text-ink">{list.filterLabel}</legend>
            <div className="mt-2 flex flex-wrap gap-3">
              {family.categories.map((category) => (
                <label
                  key={category.key}
                  className="inline-flex min-h-11 items-center gap-2 text-sm text-ink-soft"
                >
                  <input
                    type="checkbox"
                    disabled={!filtersReady}
                    checked={selectedCategories.includes(category.key)}
                    onChange={() => toggleCategory(category.key)}
                    className="h-4 w-4 accent-brand-600"
                  />
                  {category.label}
                </label>
              ))}
            </div>
          </fieldset>
        )}
        <label className="block sm:ml-auto">
          <span className="text-sm font-semibold text-ink">{list.searchPlaceholder}</span>
          <input
            type="search"
            disabled={!filtersReady}
            value={searchInput}
            onChange={(event) => onSearchInputChange(event.currentTarget.value)}
            placeholder={filtersReady ? list.searchPlaceholder : list.preparingSearchLabel}
            className="mt-2 block min-h-11 w-full border border-slate-300 bg-white px-3 text-sm text-ink outline-none focus:border-brand-500 sm:w-72"
          />
          <noscript>{list.searchRequiresJavaScriptLabel}</noscript>
        </label>
      </div>

      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      {loadingInitial && (
        <div className="mt-8">
          <p className="sr-only" aria-live="polite">
            {list.loadingLabel}
          </p>
          <div aria-hidden="true" className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
            {SKELETON_KEYS.map((key) => (
              <div
                key={key}
                className="h-80 animate-pulse bg-slate-100 motion-reduce:animate-none"
              />
            ))}
          </div>
        </div>
      )}

      {state.error && (
        <div role="alert" className="mt-8 border border-red-200 bg-red-50 p-6 text-sm text-red-800">
          <p>{state.error}</p>
          <button
            type="button"
            onClick={onRetry}
            className="mt-4 min-h-11 border border-red-300 bg-white px-4 py-2 font-semibold hover:bg-red-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-red-700"
          >
            {list.retryLabel}
          </button>
        </div>
      )}

      {state.committed && (
        <p className="mt-6 text-sm text-ink-muted" data-result-progress>
          {progress}
        </p>
      )}

      {state.committed && products.length === 0 && (
        <p className="mt-8 border-y border-slate-200 bg-white px-5 py-10 text-center text-ink-muted">
          {list.emptyLabel}
        </p>
      )}

      {state.committed && products.length > 0 && (
        <>
          {/* Real gaps, not a painted container. A partly filled last row used to
              expose the container background as grey placeholder blocks. */}
          <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {products.map((product) => (
              <CatalogProductCard
                key={product._id}
                product={product}
                content={content}
                cardImageApiOrigin={cardImageApiOrigin}
                onOpenProduct={onOpenProduct}
              />
            ))}
          </div>
        </>
      )}

      {state.committed && state.total !== null && state.total > 0 && (
        <CatalogPagination
          page={page}
          total={state.total}
          pending={state.pending}
          onPageChange={onPageChange}
          pageHref={pageHref}
          nativeNavigation={nativePagination}
        />
      )}
    </div>
  );
}
