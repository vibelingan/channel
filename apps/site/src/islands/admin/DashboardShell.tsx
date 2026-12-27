import { useQuery } from '@tanstack/react-query';
import { getCollection } from '@vibelingan-channel/shared';
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Select } from '../../components/form/Select.tsx';
import { type SessionUser, canManageUsers, getUser } from '../../lib/session.ts';
import { CollectionView, type ProductClassificationReview } from './CollectionView.tsx';
import { AlibabaCatalogSyncPage } from './alibaba-catalog-sync/AlibabaCatalogSyncPage.tsx';
import { articleLocationPath, readArticleLocation } from './articles/draft-location.ts';
import { CatalogImportPage } from './catalog-import/CatalogImportPage.tsx';
import {
  fetchInquiryCapabilities,
  isLocalInquiryWorkspace,
  listInquiries,
} from './inquiries/inquiry-api.ts';
import { DASHBOARD_SECTIONS, type DashboardSection } from './sections.ts';

const blogWorkspace = import.meta.env.PUBLIC_BLOG_WORKSPACE === '1';

const AcquisitionPage = lazy(() => import('./acquisition/AcquisitionPage.tsx'));
// The independently shipped performance report owns its component and API.
// A build without it must never expose an empty destination.
const vitals = import.meta.glob<{ VitalsPage: React.ComponentType }>('./vitals/VitalsPage.tsx');
const loadVitals = vitals['./vitals/VitalsPage.tsx'];
const VitalsPage = loadVitals
  ? lazy(() => loadVitals().then((module) => ({ default: module.VitalsPage })))
  : null;

const ArticlesPage = lazy(() =>
  import('./articles/ArticlesPage.tsx').then((module) => ({ default: module.ArticlesPage })),
);

const ProductInquiriesPage = lazy(() =>
  import('./inquiries/ProductInquiriesPage.tsx').then((module) => ({
    default: module.ProductInquiriesPage,
  })),
);
function InquiryCount() {
  const count = useQuery({
    queryKey: ['product-inquiries', 'count'],
    queryFn: ({ signal }) => listInquiries(1, 'new', signal),
    gcTime: 0,
  });
  return count.data?.newCount ? (
    <span
      className="ml-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-900"
      aria-label={`${count.data.newCount} unprocessed inquiries`}
    >
      {count.data.newCount}
    </span>
  ) : null;
}

export function DashboardShell({
  onLogout,
  verifiedUser,
}: { onLogout: () => void; verifiedUser?: Pick<SessionUser, 'id' | 'role'> }) {
  const role = verifiedUser?.role ?? getUser()?.role ?? '';
  const localInquiries = isLocalInquiryWorkspace();
  const capabilities = useQuery({
    queryKey: ['inquiry-capabilities', verifiedUser?.id ?? getUser()?.id],
    queryFn: ({ signal }) => fetchInquiryCapabilities(signal),
    enabled: role === 'admin' && !localInquiries && !blogWorkspace,
    retry: false,
    gcTime: 0,
  });
  const cloudInquiries = capabilities.data?.enabled === true && role === 'admin';

  // Show only sections the role may use, and that map to a real collection.
  const sections = useMemo<DashboardSection[]>(
    () =>
      blogWorkspace
        ? DASHBOARD_SECTIONS.filter((s) => s.custom === 'articles' && role === 'admin')
        : localInquiries
          ? role === 'admin'
            ? [
                {
                  label: 'Product Inquiries',
                  collection: 'catalogQuoteRequests',
                  adminOnly: true,
                  custom: 'product-inquiries',
                },
              ]
            : []
          : [
              ...DASHBOARD_SECTIONS.filter(
                (s) =>
                  (s.custom === 'articles' || getCollection(s.collection)) &&
                  (!s.adminOnly || canManageUsers(role)),
              ),
              ...(VitalsPage && role === 'admin'
                ? [
                    {
                      label: 'Web Vitals',
                      collection: 'webVitals',
                      adminOnly: true,
                      custom: 'vitals' as const,
                    },
                  ]
                : []),
              ...(cloudInquiries
                ? [
                    {
                      label: 'Product Inquiries',
                      collection: 'catalogQuoteRequests',
                      adminOnly: true,
                      custom: 'product-inquiries' as const,
                    },
                  ]
                : []),
            ],
    [role, localInquiries, cloudInquiries],
  );

  const [active, setActive] = useState(() => {
    const target =
      typeof window === 'undefined'
        ? null
        : new URLSearchParams(window.location.search).get('section');
    const selected = sections.find(
      (s) => (s.custom === 'acquisition' || s.custom === 'vitals') && s.custom === target,
    );
    return selected?.collection ?? sections[0]?.collection ?? '';
  });
  const [initialArticleId, setInitialArticleId] = useState<string | null>(null);
  useEffect(() => {
    // Report deep links already selected their section before the first list could mount.
    const section = new URLSearchParams(window.location.search).get('section');
    if (section === 'acquisition' || section === 'vitals') return;
    const articleId = readArticleLocation(window.location.search);
    const articles = sections.find((section) => section.custom === 'articles');
    if (articleId && articles) {
      setInitialArticleId(articleId);
      setActive(articles.collection);
    }
  }, [sections]);
  const leaveGuard = useRef<(() => boolean) | null>(null);
  const onGuardChange = useCallback((guard: (() => boolean) | null) => {
    leaveGuard.current = guard;
  }, []);
  const canLeave = useCallback(() => leaveGuard.current?.() ?? true, []);
  const selectSection = (next: string) => {
    if (next === active || !canLeave()) return;
    const selected = sections.find((section) => section.collection === next);
    if (!selected) return;
    setInitialArticleId(null);
    const url = new URL(window.location.href);
    url.searchParams.delete('section');
    url.searchParams.delete('article');
    if (selected.custom === 'acquisition' || selected.custom === 'vitals')
      url.searchParams.set('section', selected.custom);
    window.history.replaceState(
      window.history.state,
      '',
      selected.custom === 'articles'
        ? articleLocationPath(null)
        : `${url.pathname}${url.search}${url.hash}`,
    );
    setActive(next);
  };

  const [productOpenId, setProductOpenId] = useState<string | null>(null);
  const [productSelection, setProductSelection] = useState<Record<string, boolean>>({});
  const [productReview, setProductReview] = useState<ProductClassificationReview | null>(null);
  const section = sections.find((s) => s.collection === active);
  const collection = section ? getCollection(section.collection) : undefined;

  return (
    <div className="flex min-h-screen min-w-0 max-w-full flex-col overflow-x-hidden xl:flex-row">
      <aside className="flex w-full min-w-0 shrink-0 flex-col border-b border-slate-200 bg-white xl:w-60 xl:border-b-0 xl:border-r">
        <div className="border-b border-slate-200 px-5 py-4">
          <p className="text-sm font-semibold text-slate-900">Channel Admin</p>
          <p className="mt-0.5 text-xs capitalize text-slate-500">{role || 'member'}</p>
          {localInquiries && (
            <p className="mt-2 text-xs text-amber-800">Local sample workspace · inquiries only</p>
          )}
        </div>
        <nav className="hidden p-3 xl:block xl:flex-1 xl:space-y-1">
          {sections.map((s) => (
            <button
              type="button"
              key={s.collection}
              onClick={() => selectSection(s.collection)}
              className={`min-h-11 w-full rounded-lg px-3 py-2 text-left text-sm transition ${
                s.collection === active
                  ? 'bg-slate-900 text-white'
                  : 'text-slate-700 hover:bg-slate-100'
              }`}
            >
              {s.label}
              {s.custom === 'product-inquiries' && <InquiryCount />}
            </button>
          ))}
        </nav>
        <div className="min-w-0 p-3 xl:hidden">
          <span className="mb-1 block text-xs font-semibold text-slate-600">Section</span>
          <Select
            ariaLabel="Section"
            value={active}
            placeholder=""
            options={sections.map((item) => ({ value: item.collection, label: item.label }))}
            className="w-full"
            onChange={(value) => {
              if (sections.some((item) => item.collection === value)) selectSection(value);
            }}
          />
        </div>
        <div className="flex gap-2 border-t border-slate-200 p-3 xl:block">
          <a
            href="/"
            onClick={(event) => {
              if (!canLeave()) event.preventDefault();
            }}
            className="min-h-11 flex-1 rounded-lg px-3 py-2 text-center text-sm text-slate-600 hover:bg-slate-100 xl:block xl:text-left"
          >
            ← Back to site
          </a>
          <button
            type="button"
            onClick={() => {
              if (canLeave()) onLogout();
            }}
            className="min-h-11 flex-1 rounded-lg px-3 py-2 text-center text-sm text-slate-600 hover:bg-slate-100 xl:mt-1 xl:w-full xl:text-left"
          >
            Sign out
          </button>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-auto">
        {section?.custom === 'acquisition' ? (
          <Suspense fallback={<p className="p-6">Loading acquisition…</p>}>
            <AcquisitionPage />
          </Suspense>
        ) : section?.custom === 'vitals' && VitalsPage ? (
          <Suspense fallback={<p className="p-6">Loading Web Vitals…</p>}>
            <VitalsPage />
          </Suspense>
        ) : section?.custom === 'articles' ? (
          <Suspense fallback={<p className="p-6">Loading articles…</p>}>
            <ArticlesPage
              key={initialArticleId ?? 'list'}
              initialArticleId={initialArticleId}
              onGuardChange={onGuardChange}
              canLeave={canLeave}
            />
          </Suspense>
        ) : section?.custom === 'product-inquiries' ? (
          <div className="p-4 sm:p-6">
            <Suspense fallback={<p>Loading inquiries…</p>}>
              <ProductInquiriesPage />
            </Suspense>
          </div>
        ) : section?.custom === 'alibaba-sync' ? (
          <div className="p-6">
            <AlibabaCatalogSyncPage
              onViewProducts={() => setActive('products')}
              onOpenProduct={(id) => {
                setProductOpenId(id);
                setActive('products');
              }}
            />
          </div>
        ) : section?.custom === 'catalog-import' ? (
          <div className="p-6">
            <CatalogImportPage />
          </div>
        ) : section && collection ? (
          <CollectionView
            key={collection.name}
            collection={collection}
            section={section}
            role={role}
            productSelection={productSelection}
            onProductSelectionChange={setProductSelection}
            initialProductId={productOpenId}
            onInitialProductOpened={() => setProductOpenId(null)}
            productReview={productReview}
            onProductReviewChange={setProductReview}
          />
        ) : (
          <p className="p-8 text-slate-500">No collections available.</p>
        )}
      </main>
    </div>
  );
}
