import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { authHost, browserOrigin, firestoreHost, functionsOrigin } from './emulatorConfig.mjs';

const project = 'demo-clean-manager';
const require = createRequire(new URL('../functions/package.json', import.meta.url));
const { initializeApp } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const db = getFirestore(initializeApp({ projectId: project }, 'sharing-regression'));
const password = 'local-test-only';

async function call(name, data, token) {
  const response = await fetch(`${functionsOrigin}/${project}/asia-northeast3/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ data }),
  });
  return { status: response.status, body: await response.json() };
}

async function login(identifier) {
  const auth = await call('appAuth', { identifier, password });
  assert.equal(auth.status, 200, JSON.stringify(auth.body.error));
  const exchange = await fetch(`http://${authHost}/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=local-test`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: auth.body.result.token, returnSecureToken: true }),
  });
  assert.equal(exchange.status, 200);
  return (await exchange.json()).idToken;
}

const home = 'sharing_guest_company';
const host = 'sharing_host_company';
const phone = '01000009876';
const independentPhone = '01000009877';
const guest = { name: '시험 직원', phone, pw: password, companyId: home };
await Promise.all([
  db.doc(`companies/${host}`).set({ name: '공유 회사' }),
  db.doc(`companies/${home}`).set({ name: '수신 회사' }),
  db.doc('admins/sharing_owner').set({ id: 'sharingowner', name: '시험 관리자', pw: password, companyId: host }),
  db.doc('staffs/sharing_guest').set(guest),
  db.doc('staffs/sharing_independent').set({ name: '무소속 시험 회원', phone: independentPhone, pw: password }),
  db.doc(`companies/${home}/users/sharing_guest`).set(guest),
  db.doc(`companies/${host}/events/one`).set({ title: '공유 일정', start: '2026-11-10', calId: 'hidden', finance: { amount: 1 } }),
  db.doc(`companies/${host}/events/two`).set({ title: '비공개 일정', start: '2026-11-10', calId: 'hidden' }),
  db.doc(`companies/${host}/cals/hidden`).set({ label: '비공개 캘린더' }),
]);
const [owner, member] = await Promise.all([login('sharingowner'), login(phone)]);
const independent = await login(independentPhone);
const share = (data, token) => call('appSharedSchedule', data, token);

const secret='QA_PRIVATE_SETTLEMENT';
const base={companyId:host,eventId:'one'};
const memo=(token,args={})=>call('eventSettlementMemo',{...base,...args},token);
assert.equal((await memo(owner,{text:secret,revision:0})).status,200);
assert.equal((await memo(owner)).body.result.text,secret);
assert.equal((await memo(owner,{companyId:home})).status,403);
for(const target of [phone,independentPhone]){
  assert.equal((await share({action:'invite',eventId:'one',phone:target},owner)).status,200);
}
for(const token of [member,independent]){
  const received=await share({action:'received'},token);
  assert.equal(received.status,200);
  assert.equal(received.body.result.events[0].title,'공유 일정');
  assert.ok(!JSON.stringify(received.body).includes(secret));
  assert.ok(!('finance' in received.body.result.events[0]));
  assert.equal((await memo(token)).status,403);
  assert.equal((await memo(token,{text:'denied',revision:1})).status,403);
  const raw=await fetch(`http://${firestoreHost}/v1/projects/${project}/databases/(default)/documents/companies/${host}/events/one/private/settlement`,{headers:{Authorization:`Bearer ${token}`}});
  assert.equal(raw.status,403);
}
assert.equal((await memo(owner)).body.result.text,secret);
console.log('PASS shared event visible, memo absent, cross-company and direct access denied');
await db.terminate();
