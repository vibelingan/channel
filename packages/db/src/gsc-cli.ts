import { readFile } from 'node:fs/promises';
import cloudbase from '@cloudbase/node-sdk';
import { pacificDate, property } from '@vibelingan-channel/shared/acquisition';
import { acquisitionStore } from './acquisition.ts';
import { SyncFailure, readGoogle, sync } from './gsc.ts';

function required(key: string) {
  const value = process.env[key]?.trim();
  if (!value) throw new SyncFailure(`Missing ${key}`);
  return value;
}
async function run() {
  const mode = process.argv[2];
  if (process.argv.length !== 3 || !['--check', '--sync', '--backfill'].includes(mode ?? ''))
    throw new SyncFailure('Choose --check, --sync or --backfill.');
  const credentials: unknown = JSON.parse(
    await readFile(required('GSC_SERVICE_ACCOUNT_FILE'), 'utf8'),
  );
  const today = pacificDate();
  if (mode === '--check') {
    const result = await readGoogle(credentials, today, 7);
    return {
      property,
      permission: result.permission,
      dates: result.days.map((d) => d.date),
      written: false,
    };
  }
  const env = required('TCB_ENV');
  if (env !== required('GSC_TARGET_ENV')) throw new SyncFailure('Wrong target environment.');
  const db = cloudbase
    .init({
      env,
      secretId: required('TENCENTCLOUD_SECRETID'),
      secretKey: required('TENCENTCLOUD_SECRETKEY'),
      sessionToken: required('TENCENTCLOUD_SESSIONTOKEN'),
    })
    .database();
  return sync(credentials, today, mode === '--backfill' ? 28 : 7, acquisitionStore(db).save);
}
run()
  .then((result) => console.log(JSON.stringify(result)))
  .catch((error: unknown) => {
    // Provider responses and SDK errors may contain tokens, raw queries or credentials.
    console.error(
      error instanceof SyncFailure
        ? error.message
        : 'Search job failed. Check credentials, network, data format and storage.',
    );
    process.exitCode = 1;
  });
