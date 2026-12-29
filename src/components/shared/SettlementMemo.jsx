import {useEffect, useState} from 'react';
import {httpsCallable} from 'firebase/functions';
import {functions} from '../../firebase';

export const saveMemo = (companyId,eventId,text,revision) =>
  httpsCallable(functions,'eventSettlementMemo')({companyId,eventId,text,revision});

export function SettlementMemo({companyId,eventId,draft,onDraft}) {
  const [expanded,setExpanded]=useState(false);
  const [data,setData]=useState(null);
  const [failed,setFailed]=useState(false);
  const editing=!!onDraft;
  const visible=editing || expanded;
  useEffect(()=>{
    if(!visible || !eventId || draft) return;
    let active=true;
    setFailed(false);
    setData(null);
    httpsCallable(functions,'eventSettlementMemo')({companyId,eventId})
      .then(({data})=>{if(active)setData(data);})
      .catch(()=>{if(active)setFailed(true);});
    return ()=>{active=false;};
  },[visible,eventId,companyId,draft]);
  const memo=draft || (eventId ? data : {text:'',revision:0});
  const label='정산 비공개 메모';
  return <section className="rounded-xl bg-blue-50 p-3 text-sm text-slate-800">
    {editing ? <strong>{label}</strong> :
      <button type="button" className="w-full text-left font-bold" aria-expanded={expanded}
        onClick={()=>setExpanded(!expanded)}>{label} {expanded?'접기':'보기'}</button>}
    {visible && <div className="mt-2">
      <p className="text-xs text-slate-600 mb-2">대표·관리자만 볼 수 있습니다. 일반 일정과 공유 화면에는 표시되지 않습니다.</p>
      {failed ? '메모를 불러오지 못했습니다. 다시 열어 주세요.' : !memo ? '불러오는 중…' :
        editing ? <>
          <textarea aria-label={label} rows={3} maxLength={1000} value={memo.text}
            className="block w-full resize-y rounded-lg border border-blue-200 bg-white p-2"
            placeholder="견적 조건, 입금 비고 등"
            onChange={e=>onDraft({...memo,text:e.target.value})}/>
          <p className="mt-1 text-xs text-slate-600">{memo.revision && !memo.text?'저장하면 기존 메모가 지워집니다.':'일정을 저장할 때 함께 반영됩니다.'} {memo.text.length}/1000</p>
        </> : <p className="whitespace-pre-wrap break-all">{memo.text||'등록된 메모가 없습니다.'}</p>}
    </div>}
  </section>;
}
