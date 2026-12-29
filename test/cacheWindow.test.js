import test from 'node:test';
import assert from 'node:assert/strict';
import { insideWindow } from '../src/lib/cacheWindow.js';
test('Korean midnight, month end, full and pinned requests',()=>{
  const now=Date.parse('2026-03-30T15:00:00Z');
  const key=(from,to,full=false,pin='')=>JSON.stringify(['calendar-v2','u','c','scope',full,[{from,to}],pin]);
  assert.ok(insideWindow(key('2026-02-28','2026-06-30'),now,1));
  assert.ok(!insideWindow(key('2026-02-27','2026-06-30'),now,1));
  assert.ok(insideWindow(key('2025-12-31','2026-06-30'),now,3));
  assert.ok(!insideWindow(key('2026-03-31','2026-07-01'),now));
  assert.ok(!insideWindow(key('2026-03-31','2026-04-01',true),now));
  assert.ok(!insideWindow(key('2026-03-31','2026-04-01',false,'p'),now));
});
