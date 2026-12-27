import type { Overview } from '@vibelingan-channel/shared/acquisition';
import * as React from 'react';

const format = (n: number | null) =>
  n === null ? '—' : n.toLocaleString('en-US', { maximumFractionDigits: 2 });
const groups = {
  improve_rank: 'Improve rank',
  review_result: 'Review snippet',
  small_sample: 'Small sample',
  already_clicked: 'Has clicks',
};

function Table({
  label,
  columns,
  children,
}: { label: string; columns: string[]; children: React.ReactNode }) {
  return (
    <div className="mt-3 overflow-x-auto rounded-lg border border-slate-200">
      <table
        aria-label={label}
        className="w-full text-right text-sm tabular-nums max-md:block max-md:[&_tbody]:block max-md:[&_tr]:grid max-md:[&_tr]:grid-cols-2 max-md:[&_th]:col-span-full max-md:[&_th]:bg-slate-50 max-md:[&_td]:text-left max-md:[&_td]:[overflow-wrap:anywhere] [&_td]:px-3 [&_td]:py-3 [&_th]:px-3 [&_th]:py-3 [&_th]:font-medium [&_tr]:border-b [&_tr]:border-slate-100 [&_tr:last-child]:border-0"
      >
        <thead className="max-md:sr-only whitespace-nowrap bg-slate-50 text-slate-600">
          <tr>
            {columns.map((name) => (
              <th key={name} scope="col" className="first:text-left">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}
function Value({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <td>
      <span aria-hidden="true" className="mb-1 block text-xs text-slate-600 md:hidden">
        {label}
      </span>
      {children}
    </td>
  );
}
function SummaryRow({ period }: { period: Overview['current'] }) {
  return (
    <tr>
      <th scope="row" className="whitespace-nowrap text-left">
        {period.start} – {period.end}
      </th>
      {period.missing.length ? (
        <td colSpan={4} className="col-span-full text-amber-800">
          Incomplete · {period.missing.length} missing days
        </td>
      ) : (
        <React.Fragment>
          <Value label="Impressions">{format(period.impressions)}</Value>
          <Value label="Clicks">{format(period.clicks)}</Value>
          <Value label="CTR">{period.ctr === null ? '—' : `${format(period.ctr)}%`}</Value>
          <Value label="Avg. position">{format(period.position)}</Value>
        </React.Fragment>
      )}
    </tr>
  );
}
const sources = [
  ['quote', 'Product quote'],
  ['customization', 'Product customization'],
  ['oem', 'OEM requests (including legacy records)'],
  ['assistant', 'Website assistant'],
  ['unknown', 'Unknown entry point'],
  ['total', 'Total included'],
] as const;
export function AcquisitionReport({ data }: { data: Overview }) {
  const { weekly, inquiries } = data;
  return (
    <div className="space-y-7 text-sm text-slate-800">
      <section>
        <h2 className="text-lg font-semibold">Google web search</h2>
        <p className="mt-1 text-slate-600">
          supplychainsai.com · Pacific dates · Latest report {data.latest ?? 'unavailable'} · Latest
          API date {data.latestApi ?? 'unavailable'}
        </p>
        <Table
          label="Property totals"
          columns={['Period', 'Impressions', 'Clicks', 'CTR', 'Avg. position']}
        >
          <SummaryRow period={data.current} />
          <SummaryRow period={data.previous} />
        </Table>
        <p className="mt-2 text-xs text-slate-600">
          CTR is clicks divided by impressions. Position is estimated from daily impressions. Totals
          are hidden for periods with missing dates.
        </p>
        {weekly.impressions !== null && (
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <span className="font-medium">7 days ending {weekly.end}</span>
            <span>{format(weekly.impressions)} / 200 impressions</span>
            <progress
              aria-label="Weekly impression target"
              className="h-2 min-w-28 flex-1 accent-slate-900"
              value={Math.min(weekly.impressions, 200)}
              max={200}
            />
          </div>
        )}
        <details className="mt-4">
          <summary className="cursor-pointer font-medium">Daily figures and missing dates</summary>
          {data.current.missing.length > 0 && (
            <p className="mt-2 text-amber-800">
              Missing in selection · {data.current.missing.join(', ')}
            </p>
          )}
          {data.previous.missing.length > 0 && (
            <p className="mt-2 text-amber-800">
              Missing in previous period · {data.previous.missing.join(', ')}
            </p>
          )}
          {data.dates.length > 0 && (
            <Table
              label="Daily search data"
              columns={['Date', 'Source', 'Impressions', 'Clicks', 'Position']}
            >
              {data.dates.map((day) => (
                <tr key={day.date}>
                  <th scope="row" className="text-left">
                    {day.date}
                  </th>
                  <Value label="Source">{day.source === 'api' ? 'API' : 'Manual'}</Value>
                  <Value label="Impressions">{format(day.impressions)}</Value>
                  <Value label="Clicks">{format(day.clicks)}</Value>
                  <Value label="Position">{format(day.position || null)}</Value>
                </tr>
              ))}
            </Table>
          )}
        </details>
      </section>
      <section>
        <h2 className="text-lg font-semibold">Saved inquiries</h2>
        <p className="mt-1 text-slate-600">
          Records with contact details, by submission route. Traffic source is unknown. Search
          queries are never linked to people.
        </p>
        {inquiries ? (
          <React.Fragment>
            <Table
              label="Saved inquiries"
              columns={['Entry point', 'Selected period', 'Previous period']}
            >
              {sources.map(([key, label]) => (
                <tr key={key}>
                  <th scope="row" className="text-left">
                    {label}
                  </th>
                  <Value label="Selected period">{format(inquiries.current[key])}</Value>
                  <Value label="Previous period">{format(inquiries.previous[key])}</Value>
                </tr>
              ))}
            </Table>
            {inquiries.current.quote === null && (
              <p className="mt-2 text-amber-800">
                Product inquiries are disabled and excluded from totals.
              </p>
            )}
          </React.Fragment>
        ) : (
          <p role="alert" className="mt-2 text-amber-800">
            Inquiries unavailable. No counts shown.
          </p>
        )}
      </section>
      <section>
        <h2 className="text-lg font-semibold">Search queries and pages</h2>
        <p className="mt-1 text-slate-600">
          Up to 50 pairs from {data.pairDays} API days. Google hides some queries. Samples include
          up to 20 pairs per day and do not add up to site totals.
        </p>
        {data.pairs.length ? (
          <React.Fragment>
            <Table
              label="Query and page samples"
              columns={['Query and page path', 'Impressions', 'Clicks', 'Position', 'Review']}
            >
              {data.pairs.map((p) => (
                <tr key={JSON.stringify([p.query, p.page])}>
                  <th scope="row" className="min-w-48 text-left [overflow-wrap:anywhere]">
                    {p.query}
                    <span className="mt-1 block font-normal text-slate-500">{p.page}</span>
                  </th>
                  <Value label="Impressions">{format(p.impressions)}</Value>
                  <Value label="Clicks">{format(p.clicks)}</Value>
                  <Value label="Position">{format(p.position)}</Value>
                  <Value label="Review">{groups[p.group]}</Value>
                </tr>
              ))}
            </Table>
            <p className="mt-2 text-xs text-slate-600">
              With no clicks, fewer than 5 impressions is a small sample. At 5 or more, review the
              snippet for positions 1–10 and ranking for lower results.
            </p>
          </React.Fragment>
        ) : (
          <p className="mt-3 text-slate-600">
            No query and page samples for these dates. Manual files contain site totals only.
          </p>
        )}
      </section>
    </div>
  );
}
