import { useState } from 'react';

export default function WorkAccess({ users, value, onChange }) {
  const [query, setQuery] = useState('');
  const access = value || { mode: 'inherit', workers: [], people: [] };
  const toggle = (key, id) => {
    const list = access[key];
    onChange({ ...access, ...(key==="workers" ? {people:access.people.filter(x=>x!==id)} : {}), [key]: list.includes(id) ? list.filter(x => x !== id) : [...list, id] });
  };
  return <details className="my-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-sm">
    <summary className="cursor-pointer py-3 font-semibold">참여자·공개 설정 (선택)
      {(access.workers.length>0 || access.people.length>0 || access.mode!=="inherit") && <span className="block text-xs font-normal text-slate-600">{access.workers.length ? '참여 '+access.workers.length+'명' : '참여자 미지정'} · {access.mode==='workers'?'참여자만':access.mode==='custom'?'직접 지정':'캘린더 기본'}{access.mode!=='workers' && access.people.length>0 && ' + '+access.people.length+'명'}</span>}
    </summary>
    <p className="mb-2 text-xs">참여자는 이 일정을 보고 ‘내 작업’에서 확인할 수 있습니다. 참여자를 정하면 작업 알림도 참여자에게만 갑니다.</p>
    <select aria-label="일정 공개 범위" className="w-full rounded-lg border bg-white p-2" value={access.mode}
      onChange={e=>onChange({...access,mode:e.target.value})}>
      <option value="inherit">기본 공개 + 선택한 직원</option>
      <option value="workers">작업 참여자만</option>
      <option value="custom">선택한 직원만</option>
    </select>
    <p className="my-2 text-xs text-slate-600">사장님은 항상 볼 수 있습니다. ‘열람만’은 이 일정만 보여줍니다.{access.mode!=='inherit' && ' 외부 구독과 별도 초대에서는 숨겨집니다.'}</p>
    <input className="w-full rounded-lg border p-2" placeholder="직원 이름 검색" value={query} onChange={e=>setQuery(e.target.value)}/>
    <div className="max-h-48 overflow-y-auto pb-2">
      {users.filter(u=>u.status!=='deleted' && (u.name||u.id).includes(query.trim())).map(u=>
        <div key={u.id} className="flex items-center gap-2 border-b py-2">
          <span className="min-w-0 flex-1 break-words">{u.name||u.id}<small className="block text-slate-500">{u.team}</small></span>
          <label className="flex items-center gap-1 py-1"><input type="checkbox" checked={access.workers.includes(u.id)} onChange={()=>toggle('workers',u.id)}/>참여</label>
          {access.mode!=='workers' && <label className="flex items-center gap-1 py-1"><input type="checkbox" disabled={access.workers.includes(u.id)} checked={access.people.includes(u.id) && !access.workers.includes(u.id)} onChange={()=>toggle('people',u.id)}/>열람만</label>}
        </div>)}
      {!users.length && <p>등록된 직원이 없습니다.</p>}
    </div>
    <button type="button" className="py-2 text-blue-700" onClick={()=>onChange({mode:'inherit',workers:[],people:[]})}>기본 설정으로 되돌리기</button>
  </details>;
}
