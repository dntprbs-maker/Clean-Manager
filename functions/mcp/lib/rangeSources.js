import { expandRecurring } from '../../lib/appRecurrence.js';
import { getSourceIds } from '../../lib/appReadChanges.js';

const frequencies = ['daily', 'weekly', 'monthly', 'yearly'];
const fields = [
  'start', 'end', 'repeat', 'repeatUntil', 'repeatInterval', 'repeatWeekdays',
  'repeatMonthlyType', 'repeatMonthlyDay', 'repeatMonthlyWeekday', 'repeatMonthlyOrdinal',
  'repeatYearlyType', 'repeatYearlyMonth', 'repeatYearlyDay', 'repeatYearlyWeekday', 'repeatYearlyOrdinal',
];
const pick = (row, keys) => Object.fromEntries(keys.filter(k => row?.[k] !== undefined).map(k => [k, row[k]]));

// Keep only timing information. Empty and missing repeatUntil both mean open-ended.
function apply(rules, doc) {
  const row = doc.data();
  rules.delete(doc.id);
  if (!frequencies.includes(row?.repeat) || row.status === 'deleted') return;
  const exceptions = Object.fromEntries(Object.entries(row.exceptions || {})
    .map(([date, ex]) => [date, pick(ex, ['start', 'end', '_deleted'])]));
  rules.set(doc.id, { id: doc.id, ...pick(row, fields), exceptions });
}

// Fence before reading sources. Delayed trigger deliveries are replayed next time.
// Server-only, rebuildable index; never use it to return an event or its permissions.
async function timingRules(db, company, col, knownHead) {
  const stream = db.doc('appAuthReadStreams/' + company);
  const cache = stream.collection('indexes').doc('mcpRecurrenceV1');
  const [head, saved] = await Promise.all([
    knownHead ?? db.doc('companies/' + company + '/meta/readRevision').get(), cache.get(),
  ]);
  const { revision, journalVersion } = head.data() || {};
  const usable = journalVersion === 1 && Number.isSafeInteger(revision);
  const prior = saved.data();
  const since = prior?.revision;
  if (usable && since === revision) return prior.rules;
  let rules;
  if (usable && Number.isSafeInteger(since) && since < revision && revision - since <= 100) {
    const changes = await stream.collection('changes').where('revision', '>', since)
      .where('revision', '<=', revision).get();
    const rows = changes.docs.map(d => d.data()).sort((a,b) => a.revision - b.revision);
    if (rows.length === revision - since && rows.every((r,i) => r.revision === since + i + 1)) {
      rules = new Map(prior.rules.map(r => [r.id, r]));
      const ids = [...new Set(rows.filter(r => r.collection === 'events').map(r => r.id))];
      ids.forEach(id => rules.delete(id));
      for (const doc of (await getSourceIds(db, company, 'events', ids)).docs) apply(rules, doc);
    }
  }
  if (!rules) {
    rules = new Map();
    const sources = await col.where('repeat', 'in', frequencies).get();
    sources.docs.forEach(doc => apply(rules, doc));
  }
  const result = [...rules.values()];
  if (usable && Buffer.byteLength(JSON.stringify(result)) < 700000) {
    await db.runTransaction(async tx => {
      const current = (await tx.get(cache)).data();
      if (!current || current.revision < revision) tx.set(cache, { revision, rules: result });
    });
  }
  return result;
}

export async function rangeSources(db, company, start, end, knownHead) {
  const col = db.collection('companies/' + company + '/events');
  const [starts, overlaps, rules] = await Promise.all([
    col.where('start', '>=', start).where('start', '<=', end).get(),
    col.where('end', '>=', start).where('start', '<', start).get(),
    timingRules(db, company, col, knownHead),
  ]);
  const byId = new Map([...starts.docs, ...overlaps.docs].map(d => [d.id, d]));
  const ids = new Set(expandRecurring(rules, { start, end }).map(e => e.id));
  const missing = [...ids].filter(id => !byId.has(id));
  const extra = await getSourceIds(db, company, 'events', missing);
  return { docs: [...byId.values(), ...extra.docs] };
}
