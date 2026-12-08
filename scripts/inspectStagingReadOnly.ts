import dotenv from 'dotenv';
import fs from 'node:fs';
import path from 'node:path';
import { runLiveMysqlReadOnlyStagingInspection } from '../src/server/stagingInspector.ts';

const envPath = path.resolve(process.cwd(), '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

async function main() {
  const report = await runLiveMysqlReadOnlyStagingInspection(process.env, process.cwd());
  console.log(JSON.stringify(report, null, 2));
}

main().catch((err) => {
  console.error('[AURUM-STAGING-INSPECT-ERROR]', err?.message || String(err));
  process.exit(1);
});
