import { useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../../firebase';

const url='https://clean-manager-60bc9.web.app/mcp';
export function OwnerAI() {
  const [links,setLinks]=useState(null);
  const [label,setLabel]=useState('');
  const [issued,setIssued]=useState(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function run(action,id) {
    if(busy) return;
    setBusy(true);
    setMessage('');
    try {
      const {data}=await httpsCallable(functions,'appAccount')({action,id:id||null,label});
      if(action==='aiList') setLinks(data.links);
      if(action==='aiCreate'){
        setIssued(data);
        setLinks(old=>[...old,{id:data.id,label:data.label}]);
        setLabel('');
      }
      if(action==='aiRevoke'){
        setLinks(old=>old.filter(l=>l.id!==id));
        setMessage('연결을 해제했습니다.');
      }
    } catch(e) {
      setMessage(e.code==='functions/invalid-argument'?'다른 AI 이름을 입력해 주세요.':'처리 결과를 확인할 수 없습니다. 연결 목록을 다시 확인해 주세요.');
    } finally { setBusy(false); }
  }
  async function copy(text){
    try { await navigator.clipboard.writeText(text); setMessage('복사했습니다.'); }
    catch { setMessage('입력란을 길게 눌러 복사해 주세요.'); }
  }
  const btn='rounded border px-2 py-1 disabled:opacity-50';
  return <section className="px-5 py-3 text-sm text-gray-800">
    <button disabled={busy} className="w-full text-left font-semibold" onClick={()=>{
      if(links){setIssued(null);setLinks(null);setMessage('');}
      else run('aiList');
    }}>AI 일정 연결 {links?'접기':'관리'}</button>
    {links && <div className="mt-2 space-y-2">
      <p className="text-xs">이 회사의 전체 일정과 연락처·메모·사진을 조회할 수 있습니다. 등록·수정·삭제는 허용되지 않습니다.</p>
      <input aria-label="MCP 주소" readOnly value={url} className="w-full select-text border p-1"/>
      <button className={btn} onClick={()=>copy(url)}>MCP 주소 복사</button>
      {issued ? <>
        <p>접속키는 지금만 표시됩니다. AI 연결 설정에만 입력해 주세요.</p>
        <input aria-label="일회 표시 접속키" className="w-full select-text border p-1" readOnly type="password" value={issued.key}/>
        <button className={btn} onClick={()=>copy(issued.key)}>접속키 복사</button>
        <button className={btn} onClick={()=>{setIssued(null);setMessage('');}}>표시 종료</button>
      </> : <>
        <input className="w-full border rounded p-2" placeholder="AI 이름" aria-label="AI 이름" maxLength={40} value={label} onChange={e=>setLabel(e.target.value)}/>
        <button className={btn} disabled={!label.trim()||busy} onClick={()=>run('aiCreate')}>조회 전용 키 발급</button>
        <p className="text-xs">여기서 발급한 연결 {links.length}개</p>
        {links.map(l=><div key={l.id} className="flex items-center justify-between gap-2">
          <span className="break-all">{l.label}</span>
          <button className={btn+' shrink-0 text-red-600'} disabled={busy} onClick={()=>{
            if(window.confirm(l.label+'의 일정 접근을 차단할까요? 기존 일정은 유지됩니다.'))run('aiRevoke',l.id);
          }}>해제</button>
        </div>)}
      </>}
    </div>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
