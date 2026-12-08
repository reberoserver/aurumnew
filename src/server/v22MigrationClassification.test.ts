import test from 'node:test';
import { runV22MigrationTests } from './v22MigrationTests.ts';

test('AURUM V22 Currency Classification, Purchase-Commission Conflict Detection & Historical Amount Protection', async (t) => {
  await runV22MigrationTests(async (id, _category, name, fn) => {
    await t.test(`${id}: ${name}`, async () => {
      await fn();
    });
  });
});
