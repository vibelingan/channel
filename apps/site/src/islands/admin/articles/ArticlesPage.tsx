import {
  type ArticleClassification,
  ArticleClassificationSchema,
  articleIntentLabels,
} from '@vibelingan-channel/articles';
import { useState } from 'react';
import { Select } from '../../../components/form/Select.tsx';
import { ArticleForm } from './ArticleForm.tsx';
import { articleLocationPath } from './draft-location.ts';
import { intentOptions } from './intent-options.ts';
import { useArticleDraft, useArticleList } from './useArticleDrafts.ts';

export function ArticlesPage({
  onGuardChange,
  canLeave,
  initialArticleId = null,
}: {
  initialArticleId?: string | null;
  onGuardChange: (guard: (() => boolean) | null) => void;
  canLeave: () => boolean;
}) {
  const [selected, setSelected] = useState<string | 'new' | null>(initialArticleId);
  const [query, setQuery] = useState('');
  const [intent, setIntent] = useState<ArticleClassification>();
  const list = useArticleList(query, intent);
  const detail = useArticleDraft(selected === 'new' ? null : selected);
  const choose = (id: string | 'new' | null) => {
    if (!canLeave()) return false;
    window.history.replaceState(
      window.history.state,
      '',
      articleLocationPath(id === 'new' ? null : id),
    );
    setSelected(id);
    return true;
  };
  const back = () => {
    if (choose(null)) void list.refetch();
  };
  if (selected === 'new')
    return (
      <ArticleForm
        key="new"
        initial={null}
        initialIntent={intent}
        onBack={back}
        onGuardChange={onGuardChange}
      />
    );
  if (selected) {
    if (detail.data)
      return (
        <ArticleForm
          key={selected}
          initial={detail.data}
          onBack={back}
          onGuardChange={onGuardChange}
        />
      );
    return (
      <div className="p-6">
        <button type="button" onClick={back}>
          ← Articles
        </button>
        {detail.isError ? (
          <p role="alert">
            {detail.error.message}
            <button type="button" className="ml-3 underline" onClick={() => void detail.refetch()}>
              Try again
            </button>
          </p>
        ) : (
          <output>Opening article…</output>
        )}
      </div>
    );
  }
  const rows = list.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <div className="p-4 sm:p-6">
      <div className="mb-5 flex flex-wrap justify-between gap-3">
        <div>
          <h1 className="text-xl font-semibold text-slate-900">Articles</h1>
          <p className="mt-1 text-sm text-slate-500">
            Filter drafts and published articles by the buyer’s main question.
          </p>
        </div>
        <button
          type="button"
          onClick={() => choose('new')}
          className="min-h-11 rounded-lg bg-slate-900 px-4 text-sm font-semibold text-white"
        >
          New article
        </button>
      </div>
      <div className="mb-5 grid gap-3 sm:grid-cols-[minmax(0,22rem)_minmax(0,17rem)]">
        <label className="block text-sm text-slate-700">
          Search titles
          <input
            aria-label="Search titles"
            maxLength={100}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="mt-1 block min-h-11 w-full rounded-lg border border-slate-300 px-3 py-2"
          />
        </label>
        <Select
          label="Filter by buyer intent"
          placeholder="All intents"
          scrollActiveOptionIntoView
          options={intentOptions}
          value={intent ?? ''}
          onChange={(value) =>
            setIntent(value ? ArticleClassificationSchema.parse(value) : undefined)
          }
        />
      </div>
      {list.isPending && <output>Loading articles…</output>}
      {list.isError && (
        <p role="alert" className="text-sm text-red-700">
          Could not load articles.{' '}
          <button type="button" className="underline" onClick={() => void list.refetch()}>
            Try again
          </button>
        </p>
      )}
      <div className="overflow-x-auto rounded-lg border border-slate-200 bg-white">
        <table className="w-full text-left text-sm">
          <thead className="border-b bg-slate-50 text-slate-600 max-md:sr-only">
            <tr>
              <th className="p-3">Title</th>
              <th className="p-3">Buyer intent</th>
              <th className="p-3">Status</th>
              <th className="p-3">Updated</th>
              <th className="p-3">
                <span className="sr-only">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr
                key={row.id}
                data-article-id={row.id}
                className="border-b border-slate-100 last:border-0 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto] max-md:p-3"
              >
                <td className="max-w-xs break-words max-md:font-semibold md:p-3">
                  {row.title || 'Untitled article'}
                </td>
                <td className="text-slate-600 max-md:mt-1 md:p-3">
                  {articleIntentLabels[row.intent ?? 'unclassified']}
                </td>
                <td className="text-slate-600 max-md:mt-2 md:p-3">
                  {!row.published
                    ? 'Draft'
                    : row.published.revision === row.revision
                      ? 'Published'
                      : 'Unpublished changes'}
                </td>
                <td className="whitespace-nowrap text-slate-500 max-md:text-xs md:p-3">
                  {new Date(row.updatedAt).toLocaleDateString()}
                </td>
                <td className="max-md:col-start-2 max-md:row-span-4 max-md:row-start-1 md:p-3">
                  <button
                    type="button"
                    className="min-h-10 px-2 font-semibold text-slate-700 underline"
                    onClick={() => choose(row.id)}
                  >
                    Edit
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {!rows.length && !list.isPending && !list.isError && (
          <p className="p-5 text-sm text-slate-500">
            {query || intent ? 'No matching articles.' : 'No articles yet.'}
          </p>
        )}
      </div>
      {list.hasNextPage && (
        <button
          type="button"
          disabled={list.isFetchingNextPage}
          className="mt-4 min-h-11 rounded-lg border px-4 text-sm"
          onClick={() => void list.fetchNextPage()}
        >
          Load more
        </button>
      )}
    </div>
  );
}
