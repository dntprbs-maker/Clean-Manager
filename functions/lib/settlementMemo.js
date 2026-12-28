import { HttpsError } from 'firebase-functions/v2/https';

export async function settlementMemo(db, companyId, {eventId, text, revision}) {
  if (typeof eventId !== 'string' || !eventId || eventId.includes('/') || eventId.length > 500 ||
      (text !== undefined && (typeof text !== 'string' || text.length > 1000))) {
    throw new HttpsError('invalid-argument','일정과 메모 길이를 확인하세요.');
  }
  const event = db.collection('companies').doc(companyId).collection('events').doc(eventId);
  const memo = event.collection('private').doc('settlement');
  return db.runTransaction(async tx => {
    const parent = await tx.get(event);
    if (!parent.exists || parent.data().status === 'deleted') throw new HttpsError('not-found','일정을 찾을 수 없습니다.');
    const old = (await tx.get(memo)).data() || {text:'', revision:0};
    if (text === undefined) return {text:old.text, revision:old.revision};
    if (revision !== old.revision) throw new HttpsError('aborted','메모가 변경되었습니다. 다시 열어 확인하세요.');
    const next = {text, revision:revision+1};
    tx.set(memo,next);
    return next;
  });
}
