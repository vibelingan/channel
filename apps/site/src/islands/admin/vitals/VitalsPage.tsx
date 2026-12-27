import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { call } from '../api.ts';
import { VitalsReport, reportSchema } from './VitalsReport.tsx';

export function VitalsPage() {
  const [days, setDays] = useState(7);
  const query = useQuery({
    queryKey: ['admin', 'web-vitals', days],
    queryFn: async ({ signal }) =>
      reportSchema.parse(await call('webVitalsReport', { days }, signal)),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  return (
    <section aria-labelledby="vitals-heading" className="min-w-0 space-y-4 p-4 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 id="vitals-heading" className="text-xl font-semibold">
          Web Vitals
        </h1>
        <select
          aria-label="Reporting period"
          className="min-h-11 rounded-lg border border-slate-300 bg-white px-3 text-sm"
          value={days}
          onChange={(event) => setDays(Number(event.target.value))}
        >
          <option value={7}>Last 7 days</option>
          <option value={28}>Last 28 days</option>
        </select>
      </div>
      <p className="text-sm text-slate-600">
        Anonymous measurements from visitors who opted in on this website. Google Search Console
        uses a separate sample.
      </p>
      {query.isPending ? (
        <output>Loading measurements…</output>
      ) : query.isError ? (
        <div role="alert">
          Unable to load measurements.{' '}
          <button className="underline" type="button" onClick={() => void query.refetch()}>
            Try again
          </button>
        </div>
      ) : (
        <VitalsReport report={query.data} />
      )}
    </section>
  );
}
