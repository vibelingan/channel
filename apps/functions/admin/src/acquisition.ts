import {
  ImportDenied,
  InvalidPeriod,
  countInquiries,
  report,
} from '@vibelingan-channel/db/acquisition';
import { err, ok } from '@vibelingan-channel/shared';
import { pacificDate, request, shiftDate } from '@vibelingan-channel/shared/acquisition';
import type { AdminConfig } from './handler.ts';

export async function acquisitionAction(data: unknown, actor: string, config: AdminConfig) {
  const parsed = request.safeParse(data);
  if (!parsed.success) return err('BAD_REQUEST', 'Check the reporting period and source file.');
  const store = config.acquisition;
  if (!store) return err('INTERNAL_ERROR', 'Search storage has not been configured.');
  const today = pacificDate();
  const cmd = parsed.data;
  try {
    if (cmd.operation === 'import') {
      const changed = await store.save(cmd.days, actor, today);
      return ok({ changed });
    }
    const days = (await store.read()).filter(
      (d) => d.date >= shiftDate(today, -90) && d.date < today,
    );
    const end = cmd.end ?? days.at(-1)?.date ?? shiftDate(today, -1);
    if (end >= today || end < shiftDate(today, -90)) throw new InvalidPeriod();
    const search = report(days, end, cmd.length);
    let inquiries = null;
    try {
      const records = await store.records(search.previous.start, config.enableInquiries === true);
      const count = (range: typeof search.current) =>
        countInquiries(records, range.start, range.end, config.salesCapture);
      inquiries = { current: count(search.current), previous: count(search.previous) };
    } catch {
      console.error('[acquisition] Inquiries unavailable. No partial counts returned.');
    }
    return ok({ ...search, today, inquiries });
  } catch (error) {
    if (error instanceof ImportDenied) return err('FORBIDDEN', 'Admin permission is required.');
    if (error instanceof InvalidPeriod)
      return err('BAD_REQUEST', 'Use the last 90 completed Pacific dates.');
    return err('INTERNAL_ERROR', 'Could not confirm search data. Refresh before retrying.');
  }
}
