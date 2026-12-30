import { createHash } from 'node:crypto';

// Private, server-only journal. Store identifiers, never credentials or copies
// of unrestricted business records. Head + receipt + sequence are atomic.
export async function recordAppReadChange(db, event, collection) {
  const { companyId, id } = event.params;
  const head = db.doc(`companies/${companyId}/meta/readRevision`);
  const stream = db.doc(`appAuthReadStreams/${companyId}`);
  const receipt = stream.collection('changes').doc(createHash('sha256').update(event.id).digest('hex'));
  return db.runTransaction(async tx => {
    const previous = await tx.get(receipt);
    if (previous.exists) return;
    const state = await tx.get(head);
    const revision = (state.data()?.revision || 0) + 1;
    if (!Number.isSafeInteger(revision)) throw Error('read revision exhausted');
    const eventIds = collection === 'reports'
      ? [...new Set([event.data?.before.data()?.eventId, event.data?.after.data()?.eventId].filter(v => typeof v === 'string' && v && !v.includes('/')))]
      : collection === 'events' ? [id] : [];
    tx.create(receipt, { revision, collection, id, eventIds });
    tx.set(head, { revision, journalVersion: 1 }, { merge: true });
  });
}

// A gap, old client, changed permission scope or long absence requires a safe
// range snapshot. Ordinary edits only load their changed document identifiers.
export async function readAppChanges(db, companyId, input, prepared) {
  const since = input.knownRevision;
  if (input.deltaVersion !== 1 || input.scopeKey !== prepared.scopeKey
      || !Number.isSafeInteger(since) || since < 0 || !Number.isSafeInteger(prepared.revision)
      || since > prepared.revision || prepared.revision - since > 200) return null;
  const events = new Set(input.refreshEventIds || []), reports = new Set(input.refreshReportIds || []), sources = new Set(events);
  if (reports.size) {
    const current = await getSourceIds(db,companyId,'reports',[...reports]);
    for (const d of current.docs) if (typeof d.data().eventId === 'string') sources.add(d.data().eventId);
  }
  if (since === prepared.revision) return events.size || reports.size
    ? {eventIds:[...events],reportIds:[...reports],sourceIds:[...sources]} : null;
  const snap = await db.doc(`appAuthReadStreams/${companyId}`).collection('changes')
    .where('revision', '>', since).where('revision', '<=', prepared.revision).orderBy('revision').limit(201).get();
  let expected = since;
  for (const d of snap.docs) {
    const row = d.data();
    if (row.revision !== ++expected || !['events', 'reports'].includes(row.collection)) return null;
    if (row.collection === 'events') events.add(row.id);
    else reports.add(row.id);
    for (const id of row.eventIds || []) sources.add(id);
  }
  if (expected !== prepared.revision) return null;
  return { eventIds: [...events], reportIds: [...reports], sourceIds: [...sources] };
}

export async function getSourceIds(db, companyId, kind, ids) {
  const unique = [...new Set(ids)];
  const docs = [];
  for (let i = 0; i < unique.length; i += 100) {
    docs.push(...await db.getAll(...unique.slice(i, i + 100).map(id => db.doc(`companies/${companyId}/${kind}/${id}`))));
  }
  return { docs: docs.filter(d => d.exists) };
}

// Same replacement contract as the browser. Keep occurrence and report identities distinct.
function mergeProjection(previous, incoming) {
  if (incoming.notModified) return { ...previous, serverAt: incoming.serverAt };
  if (!incoming.delta) return incoming;
  if (!previous) throw Error('Delta has no complete local snapshot');
  const merge = (old, rows, remove, identity = row => row.id) => {
    const map = new Map(old.filter(row => !remove(row)).map(row => [identity(row), row]));
    rows.forEach(row => map.set(identity(row), row));
    return [...map.values()];
  };
  const { replaceEventIds, replaceReportEventIds, replaceReportIds } = incoming.delta;
  const result = { ...previous, ...incoming,
    events: merge(previous.events || [], incoming.events || [], row => replaceEventIds.includes(row.id)),
    instances: merge(previous.instances || [], incoming.instances || [], row => replaceEventIds.includes(row.id), row => `${row.id}:${row._origDate || row.start}`),
    reports: merge(previous.reports || [], incoming.reports || [], row => replaceReportEventIds.includes(row.eventId) || replaceReportIds.includes(row.id)),
  };
  delete result.delta;
  if (incoming.sharedWidget?.replaceEventIds) {
    const shared = incoming.sharedWidget;
    if (!previous.sharedWidget) throw Error('Widget delta has no complete local snapshot');
    result.sharedWidget = { ...shared,
      events: [...previous.sharedWidget.events.filter(row => !shared.replaceEventIds.includes(row.id)), ...shared.events],
      calendars: merge(previous.sharedWidget.calendars, shared.calendars, () => false),
    };
    delete result.sharedWidget.replaceEventIds;
  }
  return result;
}

// Per running function instance. Never key by the caller's supplied scopeKey.
const views = new WeakMap();
export async function cachedAppRead(db, company, prepared, request, uid, load, observe=()=>{}) {
  const {scopeKey,revision}=prepared;
  const data=request||{};
  const key=JSON.stringify([company,uid,scopeKey,data.deltaVersion===1]);
  if(!views.has(db)) views.set(db,new Map());
  const store=views.get(db);
  const now=Date.now();
  for(const [k,v] of store) if(v.until<=now) store.delete(k);
  if(data.refreshEventIds?.length || data.refreshReportIds?.length || !Number.isSafeInteger(revision)) {
    observe("bypass");
    store.delete(key);
    return load(await readAppChanges(db,company,data,prepared),{});
  }
  const old=store.get(key);
  const fresh=old?.view.revision===revision;
  const timestamp=new Date(now).toISOString();
  const clientDelta=await readAppChanges(db,company,data,prepared);
  if(fresh && !clientDelta) {
    observe("hit");
    const view=old.view;
    return {...view,serverAt:timestamp,...(view.sharedWidget?
      {sharedWidget:{...view.sharedWidget,serverAt:timestamp}}:{})};
  }
  const sameBase=old && data.knownRevision===old.view.revision && clientDelta;
  const change=sameBase || (old && !clientDelta ? await readAppChanges(db,company,
    {deltaVersion:1,knownRevision:old.view.revision,scopeKey},prepared) : null);
  // A client with a different baseline must receive its own exact delta.
  if(clientDelta && !sameBase) {
    observe("client-delta");
    return load(clientDelta,fresh?{...old.meta}:{});
  }
  observe(change?"delta":"snapshot");
  const meta=change?{...old.meta}:{};
  const incoming=await load(change,meta);
  const view=change?mergeProjection(old.view,incoming):incoming;
  const bytes=Buffer.byteLength(JSON.stringify([view,meta]));
  if(bytes<=4_000_000 && !(store.get(key)?.view.revision>revision)) {
    store.delete(key);
    store.set(key,{view,meta,bytes,until:old?.until??now+300000});
    let size=0;
    for(const row of store.values()) size+=row.bytes;
    while(size>16_000_000 || store.size>64) {
      const first=store.keys().next().value;
      size-=store.get(first).bytes;
      store.delete(first);
    }
  }
  return sameBase?incoming:view;
}
