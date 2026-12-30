import { createHash } from 'node:crypto';
import { HttpsError } from 'firebase-functions/v2/https';
import { getMemberships } from './membership.js';

export const inbox = {id:'uncategorized', label:'미분류', name:'미분류', checked:true, color:'#64748b', isField:false};
const check = (ok, message) => { if (!ok) throw new HttpsError('failed-precondition', message); };
const ordinary = c => c && !c.personal && c.status !== 'deleted' && ![inbox.id,'regular_cleaning'].includes(c.id);
export function moveFields(event, target) {
  const patch = {calId:target.id, team:target.label};
  if (event.source === 'ics_import') patch.source = 'archived_import';
  for (const [date, value] of Object.entries(event.exceptions || {})) {
    if (!value || value._deleted || (value.calId && value.calId !== event.calId)) continue;
    if (value.calId || value.team) {
      check(/^\d{4}-\d{2}-\d{2}$/.test(date), '반복 일정 날짜를 확인해주세요.');
      patch['exceptions.'+date] = {...value, calId:target.id, team:target.label};
    }
  }
  return patch;
}

export function transfer(db, companyId, input) {
  const root = db.doc('companies/'+companyId);
  const {team, destination, revision, confirmDelete} = input;
  const bulk = team === null;
  check(bulk || (typeof team === 'string' && team && team !== '사장'), '팀을 확인해주세요.');
  return db.runTransaction(async tx => {
    const config = root.collection('meta').doc('config');
    const teams = (await tx.get(config)).data()?.teams || [];
    const cals = (await tx.get(root.collection('cals'))).docs.map(d=>({...d.data(),id:d.id}));
    const sources = bulk ? [inbox] : cals.filter(c=>c.label===team || c.name===team);
    check(bulk || (teams.includes(team) && sources.every(ordinary)), '보호된 캘린더이거나 팀이 변경됐습니다.');
    const events = [];
    for (const cal of sources) {
      if (!bulk) {
        const sync = await tx.get(db.collection('gcalCalendars').doc(companyId+'__'+cal.id));
        check(!sync.data()?.enabled, '구글 실시간 동기화를 먼저 해제해주세요.');
      }
      const rows = await tx.get(root.collection('events').where('calId','==',cal.id));
      events.push(...rows.docs.filter(d=>d.data().status!=='deleted'));
    }
    const choices = cals.filter(c=>ordinary(c) && c.label && !sources.includes(c)).map(({id,label})=>({id,label}));
    const key = createHash('sha256').update(JSON.stringify([team,sources.map(c=>c.id),choices,events.map(d=>[d.id,d.updateTime])])).digest('hex');
    if (!revision) return {count:events.length, revision:key, choices};
    check(key===revision, '일정이 변경됐습니다. 다시 열어 확인해주세요.');
    const remove = destination==='delete';
    const target = destination===inbox.id && !bulk ? inbox : choices.find(c=>c.id===destination);
    check(remove ? !bulk && confirmDelete===true : !!target, '이동할 캘린더를 확인해주세요.');
    const staff = bulk ? [] : (await tx.get(root.collection('users'))).docs.filter(d=>getMemberships(d.data()).some(m=>m.team===team));
    const accounts = staff.length ? await tx.getAll(...staff.map(d=>db.collection('staffs').doc(d.id))) : [];
    for (const d of [...staff,...accounts.filter(d=>d.exists && d.data().companyId===companyId)]) {
      tx.update(d.ref,{memberships:getMemberships(d.data()).filter(m=>m.team!==team)});
    }
    if (target===inbox && !cals.some(c=>c.id===inbox.id)) tx.create(root.collection('cals').doc(inbox.id),inbox);
    for (const d of events) {
      check(d.data().source!=='regular','정기청소 배정을 먼저 확인해주세요.');
      if (remove) tx.delete(d.ref);
      else tx.update(d.ref,moveFields(d.data(),target));
    }
    if (!bulk) {
      for (const c of sources) tx.delete(root.collection('cals').doc(c.id));
      tx.update(config,{teams:teams.filter(t=>t!==team)});
    }
    return {count:events.length};
  });
}