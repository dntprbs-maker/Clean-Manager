import { useState } from 'react';
import { httpsCallable } from 'firebase/functions';
import { functions } from '../../firebase';

const url='https://clean-manager-60bc9.web.app/mcp';
const actions=[['create','등록'],['update','수정'],['delete','삭제']];
function Permissions({value,onChange,busy}) {
  return <fieldset disabled={busy} className="space-y-1">
    <legend className="text-xs font-semibold">일정 권한 · 조회 기본</legend>
    <div className="flex flex-wrap gap-3">{actions.map(([id,name])=>
      <label key={id} className="flex items-center gap-1 py-2">
        <input type="checkbox" checked={value.includes(id)}
          onChange={e=>onChange(e.target.checked?[...value,id]:value.filter(p=>p!==id))}/>{name}
      </label>)}</div>
    {value.includes('update')&&<p className="text-xs">수정에는 사진 추가·교체·제거가 포함됩니다.</p>}
    {value.includes('delete')&&<p className="text-xs text-red-700">AI가 반복 일정 전체도 삭제할 수 있습니다. 삭제 전 원본은 별도로 보관됩니다.</p>}
  </fieldset>;
}
export function OwnerAI() {
  const [links,setLinks]=useState(null);
  const [label,setLabel]=useState('');
  const [issued,setIssued]=useState(null);
  const [permissions,setPermissions]=useState([]);
  const [editing,setEditing]=useState(null);
  const [busy,setBusy]=useState(false);
  const [message,setMessage]=useState('');
  async function run(action,id) {
    if(busy) return;
    const selected=action==='aiCreate'?permissions:action==='aiPermissions'?editing.permissions:undefined;
    if(selected?.includes('delete') && !window.confirm('이 AI에 일정 삭제까지 허용할까요?'))return;
    setBusy(true);
    setMessage('');
    try {
      const {data}=await httpsCallable(functions,'appAccount')({action,id:id||null,label,...(selected?{permissions:selected}:{})});
      if(action==='aiPermissions'){
        setLinks(old=>old.map(l=>l.id===id?{...l,permissions:data.permissions}:l));
        setEditing(null);
        setMessage('권한을 저장했습니다. 기존 키로 다음 요청부터 적용됩니다.');
      }
      if(action==='aiList') setLinks(data.links);
      if(action==='aiCreate'){
        setIssued(data);
        setLinks(old=>[...old,{id:data.id,label:data.label,permissions:data.permissions}]);
        setLabel('');setPermissions([]);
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
      if(links){setIssued(null);setLinks(null);setEditing(null);setPermissions([]);setLabel('');setMessage('');}
      else run('aiList');
    }}>AI 일정 연결 {links?'접기':'관리'}</button>
    {links && <div className="mt-2 space-y-2">
      <p className="text-xs">이 회사의 전체 일정과 연락처·메모·사진을 조회할 수 있습니다. 필요한 권한만 추가로 선택하세요.</p>
      <input aria-label="MCP 주소" readOnly value={url} className="w-full select-text border p-1"/>
      <button className={btn} onClick={()=>copy(url)}>MCP 주소 복사</button>
      {issued ? <>
        <p>접속키는 지금만 표시됩니다. AI 연결 설정에만 입력해 주세요.</p>
        <input aria-label="일회 표시 접속키" className="w-full select-text border p-1" readOnly type="password" value={issued.key}/>
        <button className={btn} onClick={()=>copy(issued.key)}>접속키 복사</button>
        <button className={btn} onClick={()=>{setIssued(null);setMessage('');}}>표시 종료</button>
      </> : <>
        {!editing && <>
        <input className="w-full border rounded p-2" placeholder="AI 이름" aria-label="AI 이름" disabled={busy} maxLength={40} value={label} onChange={e=>setLabel(e.target.value)}/>
        <Permissions value={permissions} onChange={setPermissions} busy={busy}/>
        <button className={btn} disabled={!label.trim()||busy} onClick={()=>run('aiCreate')}>접속키 발급</button>
        </>}
        <p className="text-xs">여기서 발급한 연결 {links.length}개</p>
        {links.map(l=><div key={l.id} className="border-t py-2 space-y-1">
          <strong className="break-all">{l.label}</strong>
          {editing?.id===l.id ? <>
            <Permissions value={editing.permissions} busy={busy} onChange={v=>setEditing({...editing,permissions:v})}/>
            <button className={btn} disabled={busy} onClick={()=>run('aiPermissions',l.id)}>권한 저장</button>
            <button className={btn} disabled={busy} onClick={()=>setEditing(null)}>취소</button>
          </> : <>
          <p className="text-xs">{['조회',...actions.filter(([id])=>l.permissions?.includes(id)).map(([,name])=>name)].join(' · ')}</p>
          <button className={btn} disabled={busy||!!editing} onClick={()=>{setMessage('');setEditing({...l,permissions:l.permissions||[]});}}>권한 변경</button>
          <button className={btn+' shrink-0 text-red-600'} disabled={busy||!!editing} onClick={()=>{
            if(window.confirm(l.label+'의 일정 접근을 차단할까요? 기존 일정은 유지됩니다.'))run('aiRevoke',l.id);
          }}>해제</button></>}
        </div>)}
      </>}
    </div>}
    {message&&<p role="status">{message}</p>}
  </section>;
}
