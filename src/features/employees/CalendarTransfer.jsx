import { useState } from "react";
import { httpsCallable } from "firebase/functions";
import { functions } from "../../firebase";
import { useC } from "../../context/AppContext";

export default function CalendarTransfer({team, close}) {
  const {companyId, refreshCalendars} = useC();
  const bulk = team === null;
  const [plan,setPlan] = useState(null);
  const [destination,setDestination] = useState(bulk ? "" : "uncategorized");
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState("");
  const remove = destination === "delete";
  async function execute() {
    if (busy) return;
    if (plan && remove && !window.confirm(team+" 팀과 소속 일정 "+plan.count+"건을 모두 삭제합니다. 반복 일정은 전체 회차가 삭제되며 되돌릴 수 없습니다. 삭제하시겠습니까?")) return;
    setBusy(true);
    setError("");
    try {
      const {data} = await httpsCallable(functions,"manageCalendarEvents")({
        companyId, team, ...(plan ? {revision:plan.revision,destination,confirmDelete:remove} : {})
      });
      if (!plan) setPlan(data);
      else {
        close();
        void refreshCalendars();
        window.alert((bulk ? "" : "팀 삭제 완료 · ")+"일정 "+data.count+"건 "+(remove ? "삭제" : "이동")+" 완료");
      }
    } catch(e) {
      setError(e.code==="functions/failed-precondition" ? e.message : "처리 결과를 확인할 수 없습니다. 새로고침 후 다시 확인해주세요.");
      setPlan(null);
      setDestination(bulk ? "" : "uncategorized");
    } finally { setBusy(false); }
  }
  return <div className="fixed inset-0 z-[9999] bg-black/40 flex items-center justify-center p-4">
    <section role="dialog" aria-modal="true" aria-label="캘린더 일정 처리" className="bg-white rounded-2xl p-5 w-full max-w-sm max-h-[90vh] overflow-auto space-y-4 text-sm text-gray-800">
      <h3 className="font-bold text-lg break-words">{bulk ? "미분류 일정 일괄 이동" : team+" 팀 삭제"}</h3>
      {!bulk && <p>팀과 연결된 캘린더를 삭제하고 직원의 해당 팀 소속을 해제합니다. 직원 계정은 유지됩니다.</p>}
      {plan ? <>
        <p>전체 기간의 일정 <b>{plan.count}건</b>입니다. 반복 일정은 전체 회차를 포함해 한 건으로 셉니다.</p>
        {plan.count > 0 && <>
          <label className="block">일정 처리 방법
            <select className="block w-full border rounded-lg p-3 mt-2" disabled={busy} value={destination} onChange={e=>setDestination(e.target.value)}>
              {bulk ? <option value="">이동할 캘린더 선택</option> : <option value="uncategorized">미분류에 보관</option>}
              {plan.choices.map(c=><option key={c.id} value={c.id}>{c.label}으로 이동</option>)}
              {!bulk && <option value="delete">소속 일정 모두 삭제</option>}
            </select>
          </label>
          <p className={remove?"text-red-700":"text-gray-600"}>{remove?"삭제한 일정은 복구할 수 없습니다.":"내용과 날짜는 그대로 유지됩니다. 다른 팀으로 이동하면 해당 팀이 일정을 볼 수 있고 알림이 발송될 수 있습니다."}</p>
        </>}
      </> : <p>먼저 소속 일정 수를 확인해주세요. 이 단계에서는 변경되지 않습니다.</p>}
      {error && <p role="alert" className="text-red-700">{error}</p>}
      <div className="flex gap-3 justify-end">
        <button disabled={busy} className="p-3" onClick={close}>취소</button>
        <button disabled={busy || (plan && (!destination || (bulk && !plan.count)))} className={"p-3 rounded-xl text-white disabled:opacity-40 "+(remove?"bg-red-700":"bg-blue-700")} onClick={execute}>
          {busy?"처리 중…":!plan?"일정 수 확인":bulk?"전체 이동":remove?"팀과 일정 삭제":!plan.count?"팀 삭제":destination==="uncategorized"?"보관 후 팀 삭제":"이동 후 팀 삭제"}
        </button>
      </div>
    </section>
  </div>;
}