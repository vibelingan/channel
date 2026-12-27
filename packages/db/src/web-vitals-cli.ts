import cloudbase from '@cloudbase/node-sdk';
import { pruneWebVitals, readWebVitalsReport } from './web-vitals.ts';

async function main() {
  const [action, value, ...extra] = process.argv.slice(2);
  const prune = action === '--prune' && value === undefined;
  if (
    !prune &&
    !(action === '--days' && value && /^(?:[1-9]|1[0-9]|2[0-8])$/.test(value) && extra.length === 0)
  ) {
    throw new Error('Use --days 1..28 or --prune');
  }
  const env = process.env.TCB_ENV;
  if (!env) throw new Error('Set TCB_ENV to the approved CloudBase environment');
  const db = cloudbase.init({ env }).database();
  const result = prune
    ? { removed: await pruneWebVitals(db) }
    : await readWebVitalsReport(db, Number(value));
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}
main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : '';
  console.error(
    message.startsWith('Use --days') || message.startsWith('Set TCB_ENV')
      ? message
      : 'Web Vitals command failed. Check database access and daily record integrity.',
  );
  process.exitCode = 1;
});
