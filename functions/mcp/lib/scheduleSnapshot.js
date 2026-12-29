import { rangeSources } from './rangeSources.js';
import { getSourceIds } from '../../lib/appReadChanges.js';
import { expandRecurring } from '../../lib/appRecurrence.js';

// Private per-instance sources only. Projection and agent scopes run on every request.
const stores = new WeakMap();
export function invalidateSchedule(db, company) {
  stores.get(db)?.delete(company);
}

function offset(day, months) {
  const [y,m,d] = day.split('-').map(Number);
  const last = new Date(Date.UTC(y,m+months,0)).getUTCDate();
  return new Date(Date.UTC(y,m-1+months,Math.min(last,d))).toISOString().slice(0,10);
}

async function advance(db, company, prior, revision, start, end) {
  if (!prior || revision < prior.revision || revision-prior.revision > 200) return;
  if (revision === prior.revision) return prior;
  const snap = await db.doc('appAuthReadStreams/'+company).collection('changes')
    .where('revision','>',prior.revision).where('revision','<=',revision).get();
  const changes = snap.docs.map(d=>d.data()).sort((a,b)=>a.revision-b.revision);
  if (changes.length !== revision-prior.revision ||
      changes.some((r,i)=>r.revision!==prior.revision+i+1 ||
        !['events','reports','cals'].includes(r.collection) || !r.id)) return;
  const docs = new Map(prior.docs);
  const teams = new Map(prior.teams);
  const ids = new Set();
  for (const row of changes) {
    if (row.collection==='events') { ids.add(row.id); docs.delete(row.id); }
    if (row.collection==='cals') teams.delete(row.id);
  }
  for (const doc of (await getSourceIds(db,company,'events',[...ids])).docs) {
    const e = doc.data();
    if (e.status==='deleted') continue;
    if ((e.start<=end && (e.end||e.start)>=start) ||
        expandRecurring([{...e,id:doc.id}],{start,end}).some(x=>x.start<=end && (x.end||x.start)>=start))
      docs.set(doc.id,doc);
  }
  return { docs, teams, revision };
}

export async function scheduleSnapshot(db, company, start, end, now=Date.now()) {
  if (!stores.has(db)) stores.set(db,new Map());
  const companies=stores.get(db);
  if (!companies.has(company)) companies.set(company,new Map());
  const cache=companies.get(company);
  const today=new Date(now+9*3600000).toISOString().slice(0,10);
  const min=offset(today,process.env.MCP_PAST_MONTHS==='1'?-1:-3);
  const max=offset(today,3);
  for (const [key,v] of cache)
    if (v.start<min || v.end>max || v.expires<=now) cache.delete(key);
  const head=await db.doc('companies/'+company+'/meta/readRevision').get();
  const {revision,journalVersion}=head.data()||{};
  const keep=journalVersion===1 && Number.isSafeInteger(revision) &&
    start>=min && end<=max && start<=end;
  const key=JSON.stringify([start,end]);
  const prior=keep ? cache.get(key) : undefined;
  let state=await advance(db,company,prior,revision,start,end);
  if (!state) {
    const snap=await rangeSources(db,company,start,end,head);
    state={docs:new Map(snap.docs.filter(d=>d.data().status!=='deleted').map(d=>[d.id,d])),
      teams:new Map(),revision};
  }
  if (state!==prior) {
    const rows=[...state.docs.values()].map(d=>({...d.data(),id:d.id}));
    const needed=new Set(expandRecurring(rows,{start,end}).map(e=>e.calId)
      .filter(id=>typeof id==='string' && id && !id.includes('/')));
    for (const id of state.teams.keys()) if (!needed.has(id)) state.teams.delete(id);
    const missing=[...needed].filter(id=>!state.teams.has(id));
    for (const doc of (await getSourceIds(db,company,'cals',missing)).docs)
      state.teams.set(doc.id,doc.data().label||doc.data().name||'');
    if (keep && state.docs.size<=500 && !(cache.get(key)?.revision>revision)) {
      cache.set(key,{...state,start,end,expires:prior?.expires??now+3600000});
      while (cache.size>24) cache.delete(cache.keys().next().value);
    }
  }
  return {docs:[...state.docs.values()],teams:Object.fromEntries(state.teams)};
}
