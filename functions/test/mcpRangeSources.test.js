import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDb } from './helpers/fakeFirestore.js';
import { rangeSources } from '../mcp/lib/rangeSources.js';

test('MCP reads only occurring series after bootstrap, including moved and overnight exceptions', async () => {
  const db = createFakeDb();
  const col = db.collection('companies/c/events');
  const head = db.doc('companies/c/meta/readRevision');
  const revision = n => head.set({ revision:n, journalVersion:1 });
  await revision(1);
  const series = { start:'2026-01-01', repeat:'daily', repeatUntil:'2026-01-31', title:'private' };
  await col.doc('ended').set(series);
  await col.doc('multi').set({...series, end:'2026-01-02'});
  await col.doc('open').set({...series, repeatUntil:''});
  await col.doc('legacy').set({start:series.start, repeat:'daily'});
  await col.doc('future').set({start:'2027-01-01', repeat:'weekly'});
  await col.doc('moved').set({...series, exceptions:{'2026-01-02':{start:'2026-02-02', memo:'private'}}});
  const ids = async day => (await rangeSources(db,'c',day,day)).docs.map(d=>d.id).sort();
  assert.deepEqual(await ids('2026-01-31'), ['ended','legacy','moved','multi','open']);
  assert.ok(!JSON.stringify(db._store.get('appAuthReadStreams/c/indexes/mcpRecurrenceV1')).includes('private'));
  const reads = [];
  const get = db.getAll;
  db.getAll = (...refs) => { reads.push(...refs.map(r=>r.id)); return get(...refs); };
  assert.deepEqual(await ids('2026-02-01'), ['legacy','multi','open']);
  assert.deepEqual(await ids('2026-02-02'), ['legacy','moved','open']);
  assert.ok(!reads.includes('ended') && !reads.includes('future'));
  await col.doc('open').update({repeatUntil:'2026-02-01'});
  await db.doc('appAuthReadStreams/c/changes/one').set({revision:2,collection:'events',id:'open'});
  await revision(2);
  assert.deepEqual(await ids('2026-02-03'), ['legacy']);
  assert.deepEqual(await ids('2026-01-31'), ['ended','legacy','moved','multi','open']);
  await col.doc('ended').update({repeatUntil:''});
  await revision(4); // missing journal row forces rebuild
  assert.deepEqual(await ids('2026-02-03'), ['ended','legacy']);
});
