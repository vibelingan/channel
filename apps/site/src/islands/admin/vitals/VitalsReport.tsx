import { z } from 'zod';
const count = z.number().int().nonnegative();
const metric = z.object({ n: count, p75: z.number().finite().nonnegative().nullable() }).strict();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const reportSchema = z
  .object({
    from: day,
    through: day,
    rows: z.array(
      z
        .object({
          device: z.enum(['mobile', 'desktop']),
          template: z.string().max(40),
          version: z.string().regex(/^[a-f0-9]{8,40}$/),
          samples: count,
          noInteraction: count,
          inpUnavailable: count,
          lcpMs: metric,
          inpMs: metric,
          cls: metric,
        })
        .strict(),
    ),
  })
  .strict();

function Reading({
  stat,
  unit,
}: { stat: z.infer<typeof metric>; unit: 'seconds' | 'milliseconds' | 'score' }) {
  const value = stat.p75;
  const formatted =
    value === null || !stat.n
      ? 'No data'
      : unit === 'seconds'
        ? `${(value / 1000).toFixed(2)} s`
        : unit === 'milliseconds'
          ? `${value} ms`
          : value.toFixed(3);
  return (
    <>
      <div>{formatted}</div>
      <div className="text-xs text-slate-500">n = {stat.n}</div>
    </>
  );
}

export function VitalsReport({ report }: { report: z.infer<typeof reportSchema> }) {
  const rows = [...report.rows].sort(
    (a, b) =>
      a.template.localeCompare(b.template) ||
      a.device.localeCompare(b.device) ||
      a.version.localeCompare(b.version),
  );
  return (
    <>
      <p className="text-sm text-slate-600">
        {report.from} to {report.through} UTC, last day incomplete.
      </p>
      {rows.length === 0 ? (
        <p className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
          No measurements for this period. Check whether collection is enabled and visitors have
          opted in.
        </p>
      ) : (
        <>
          <ul className="space-y-3 md:hidden">
            {rows.map((row) => (
              <li
                key={[row.template, row.device, row.version].join(':')}
                className="rounded-lg border border-slate-200 text-sm"
              >
                <div className="flex flex-wrap justify-between gap-2 rounded-t-lg bg-slate-50 px-3 py-2">
                  <strong className="capitalize">
                    {row.template} · {row.device}
                  </strong>
                  <span>
                    {row.samples} page {row.samples === 1 ? 'view' : 'views'}
                  </span>
                </div>
                <dl className="grid grid-cols-3 px-3 pt-3 tabular-nums">
                  <div>
                    <dt className="font-medium text-slate-600">LCP</dt>
                    <dd>
                      <Reading stat={row.lcpMs} unit="seconds" />
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-600">INP</dt>
                    <dd>
                      <Reading stat={row.inpMs} unit="milliseconds" />
                    </dd>
                  </div>
                  <div>
                    <dt className="font-medium text-slate-600">CLS</dt>
                    <dd>
                      <Reading stat={row.cls} unit="score" />
                    </dd>
                  </div>
                </dl>
                <p className="px-3 py-2 text-xs text-slate-500">
                  Version <code>{row.version.slice(0, 10)}</code>
                </p>
              </li>
            ))}
          </ul>
          <div className="hidden overflow-x-auto rounded-lg border border-slate-200 md:block">
            <table className="w-full text-left text-sm tabular-nums [&_td]:p-3 [&_th]:p-3 [&_th]:font-medium [&_tr]:border-b [&_tr]:border-slate-100">
              <caption className="sr-only">
                75th percentile by page type, device and website version
              </caption>
              <thead className="whitespace-nowrap bg-slate-50 text-slate-600">
                <tr>
                  {['Page type', 'Device', 'Version', 'Page views', 'LCP', 'INP', 'CLS'].map(
                    (label, i) => (
                      <th key={label} scope="col" className={i > 2 ? 'text-right' : ''}>
                        {label}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={[row.template, row.device, row.version].join(':')}>
                    <th scope="row" className="capitalize">
                      {row.template}
                    </th>
                    <td className="capitalize">{row.device}</td>
                    <td>
                      <code title={row.version}>{row.version.slice(0, 10)}</code>
                    </td>
                    <td className="text-right">{row.samples}</td>
                    <td className="text-right">
                      <Reading stat={row.lcpMs} unit="seconds" />
                    </td>
                    <td className="text-right">
                      <Reading stat={row.inpMs} unit="milliseconds" />
                    </td>
                    <td className="text-right">
                      <Reading stat={row.cls} unit="score" />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-sm text-slate-600">
            LCP measures how long the main content takes to appear. INP measures response to
            interactions. CLS measures unexpected movement on the page. Lower values are better.
          </p>
          <p className="text-sm text-slate-600">
            Each value is the 75th percentile of its own samples (n). A page view without a measured
            interaction adds no INP sample. Small samples may vary widely.
          </p>
        </>
      )}
    </>
  );
}
