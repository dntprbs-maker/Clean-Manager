import assert from 'node:assert/strict';
import { getFirestore } from 'firebase-admin/firestore';

assert.match(process.env.FIRESTORE_EMULATOR_HOST || '', /^127\.0\.0\.1:\d+$/);
assert.equal(process.env.GCLOUD_PROJECT, 'demo-clean-manager');
const { dailyScheduleDigest } = await import('../index.js');
const db = getFirestore();
await db.doc('companies/private-company').set({ name: 'private-name' });
await db.doc('companies/private-company/events/sample').set({ start: '2026-12-30', title: 'private-event' });
const rows = [];
const info = console.info;
console.info = line => {
  if (typeof line === 'string' && line.includes('clean_manager_read_usage')) rows.push(JSON.parse(line));
};
try {
  for (const minute of ['00', '01']) {
    await dailyScheduleDigest.run({ scheduleTime: '2026-12-29T23:' + minute + ':00Z' });
    assert.equal(rows.length, minute === '00' ? 2 : 3);
  }
} finally {
  console.info = info;
}
assert.deepEqual(rows.filter(r => r.source === 'dispatchEventReminders').map(r => r.readCalls), [1, 1]);
assert.equal(rows.find(r => r.source === 'dailyScheduleDigest').readCalls, 4);
for (const row of rows) {
  assert.equal(row.status, 'ok');
  assert.equal(row.unmeasuredReadCalls, 0);
  assert.equal(row.documentReads, row.readCalls);
  assert.doesNotMatch(JSON.stringify(row), /private-/);
}
console.log('Scheduled usage verified');
