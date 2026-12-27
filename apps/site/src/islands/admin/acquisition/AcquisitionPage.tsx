import { useMutation, useQuery } from '@tanstack/react-query';
import { overview, parseDates, property, shiftDate } from '@vibelingan-channel/shared/acquisition';
import { useState } from 'react';
import { z } from 'zod';
import { AdminApiError, call } from '../api.ts';
import { AcquisitionReport } from './AcquisitionReport.tsx';

const control =
  'min-h-11 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm disabled:opacity-50';
const importResult = z.object({ changed: z.number().int().nonnegative() });
function ManualImport({ onSaved }: { onSaved: (end: string) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const save = useMutation({
    mutationFn: async (input: File) => {
      if (input.size > 65536) throw new Error('Select a Dates.csv or JSON file up to 64 KB.');
      const raw = await input.text();
      let days: ReturnType<typeof parseDates>;
      try {
        days = parseDates(raw);
      } catch {
        throw new Error(
          'Check the Dates.csv columns, date gaps, duplicates and metrics. Use up to 90 days.',
        );
      }
      const end = days.at(-1)?.date;
      if (!end) throw new Error('No report dates found.');
      const result = importResult.parse(
        await call('acquisition', { operation: 'import', property, type: 'web', days }),
      );
      return { ...result, end };
    },
    onSuccess: (result) => onSaved(result.end),
    retry: false,
  });
  return (
    <details className="rounded-lg border border-slate-200 p-4 text-sm">
      <summary className="cursor-pointer font-medium">Import Search Console data</summary>
      <form
        method="post"
        className="mt-3 space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (file && confirmed && !save.isPending) save.mutate(file);
        }}
      >
        <p>
          Select the unfiltered Web search chart for {property} in Search Console. Upload Dates.csv
          or the admin JSON export. Include complete dates within the last 90 days. This replaces
          earlier manual values for the same dates. API figures take priority.
        </p>
        <input
          type="file"
          aria-label="Daily report file"
          className="block max-w-full"
          accept=".csv,.json"
          disabled={save.isPending}
          onChange={(event) => {
            save.reset();
            setFile(event.target.files?.[0] ?? null);
            setConfirmed(false);
          }}
        />
        <label className="flex items-start gap-2">
          <input
            type="checkbox"
            disabled={save.isPending}
            checked={confirmed}
            onChange={(e) => setConfirmed(e.target.checked)}
          />
          I checked the property, search type and dates. No filters or preliminary figures are
          included.
        </label>
        <button type="submit" className={control} disabled={!file || !confirmed || save.isPending}>
          {save.isPending ? 'Importing…' : 'Import daily totals'}
        </button>
        {save.isError && (
          <p role="alert" className="text-rose-800">
            {save.error instanceof AdminApiError || save.error.constructor === Error
              ? save.error.message
              : 'Could not confirm the import. Refresh before retrying.'}
          </p>
        )}
        {save.data && (
          <output className="text-green-800">
            Updated {save.data.changed} days. Unchanged and API dates were kept.
          </output>
        )}
      </form>
    </details>
  );
}

export default function AcquisitionPage() {
  const [end, setEnd] = useState('');
  const [length, setLength] = useState<7 | 28>(7);
  const report = useQuery({
    queryKey: ['acquisition', end, length],
    queryFn: async ({ signal }) =>
      overview.parse(
        await call('acquisition', { operation: 'read', length, ...(end ? { end } : {}) }, signal),
      ),
    retry: false,
    gcTime: 0,
  });
  const data = report.data;
  return (
    <div className="min-w-0 space-y-5 p-4 sm:p-6">
      <header className="flex flex-wrap items-end gap-3">
        <h1 className="mr-auto text-xl font-semibold text-slate-900">Acquisition</h1>
        <label className="grid gap-1 text-xs text-slate-600">
          Period
          <select
            className={control}
            value={length}
            onChange={(e) => setLength(e.target.value === '28' ? 28 : 7)}
          >
            <option value={7}>7 days</option>
            <option value={28}>28 days</option>
          </select>
        </label>
        <label className="grid gap-1 text-xs text-slate-600">
          Ending on (Pacific)
          <input
            className={control}
            type="date"
            min={data ? shiftDate(data.today, -90) : undefined}
            max={data ? shiftDate(data.today, -1) : undefined}
            value={end || data?.current.end || ''}
            onChange={(e) => setEnd(e.target.value)}
          />
        </label>
        <button
          type="button"
          className={control}
          disabled={report.isFetching}
          onClick={() => {
            if (end) setEnd('');
            else void report.refetch();
          }}
        >
          Latest report
        </button>
      </header>
      <ManualImport
        onSaved={(savedEnd) => {
          // Changing dates already triggers one read. Refresh explicitly only for the same key.
          if (savedEnd === end) void report.refetch();
          else setEnd(savedEnd);
        }}
      />
      {report.isError ? (
        <p className="text-rose-800" role="alert">
          Could not load this report. Check your access and date range.{' '}
          <button className={control} type="button" onClick={() => void report.refetch()}>
            Retry
          </button>
        </p>
      ) : report.isFetching || !data ? (
        <output>Loading acquisition data…</output>
      ) : (
        <AcquisitionReport data={data} />
      )}
    </div>
  );
}
