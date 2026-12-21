import CalendarTransfer from "./CalendarTransfer";
import { functions } from "../../firebase";
import { httpsCallable } from "firebase/functions";
import { useState, useEffect, useRef } from "react";
import { X, Edit3, Trash2, Link2, MoreVertical, IdCard, User, Phone, Users } from "lucide-react";
import { collection, doc, setDoc, serverTimestamp } from "firebase/firestore";
import { db } from "../../firebase";
import { useC } from "../../context/AppContext";
import { onlyDigits, fmtPhone } from "../../lib/phone";
import { genFeedToken, feedUrl } from "../../lib/calendarFeed";
import { isSuperAdmin, isMemberOf, teamRole, getMemberships, teamsLabel } from "../../lib/membership";

// "미지정"은 알림 설정(MiscScreens.jsx의 UNASSIGNED_KEY, functions/lib/reservedTeamNames.js의
// UNASSIGNED_TEAM_KEY)에서 "담당팀 미배정 일정"을 가리키는 예약어로 쓰고 있어서, 실제 팀
// 이름으로 허용하면 그 둘이 구분이 안 돼 알림 필터가 뒤섞인다 — 팀 생성/이름변경(이 화면과
// MCP의 create_team/rename_team, functions/mcp/tools/teams.js) 양쪽 다 막아야 함. 여긴
// 클라이언트라 별도 빌드라서 functions/lib/reservedTeamNames.js의 RESERVED_TEAM_NAMES를
// 직접 import 못 해 복사해 쓴다 — 예약어를 바꿀 땐 두 파일 다 같이 고칠 것.
const RESERVED_TEAM_NAMES = ["미지정", "미분류"];

// ── 직원/팀 관리 화면 — 상단 탭으로 "직원"과 "팀"을 전환 ──────────────────────────
export function EmployeeListScreen() {
  const { users, teams, setCurrentScreen } = useC();
  const [tab, setTab] = useState("employees"); // "employees" | "teams"
  const teamCount = teams.filter(t => t !== "사장").length;

  return (
    <div className="flex-1 bg-gray-50 flex flex-col relative overflow-hidden">
      {/* 헤더 */}
      <div className="bg-white px-4 py-3 border-b border-gray-100 flex items-center justify-between z-10 shrink-0">
        <h2 className="text-xl font-bold text-gray-900">직원/팀 관리</h2>
        <button onClick={() => setCurrentScreen("calendar")} className="p-1.5 rounded-full hover:bg-gray-100">
          <X size={20} className="text-gray-500"/>
        </button>
      </div>

      {/* 탭 */}
      <div className="bg-white flex gap-2 px-4 py-2.5 border-b border-gray-100 shrink-0">
        <button onClick={() => setTab("employees")}
          className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-all border-2 ${
            tab==="employees"
              ? "bg-blue-100 text-blue-800 border-blue-600 shadow-sm"
              : "bg-gray-100 text-gray-400 border-transparent hover:bg-gray-200"
          }`}>
          직원 <span className="font-normal text-xs">{users.length}명</span>
        </button>
        <button onClick={() => setTab("teams")}
          className={`flex-1 py-2.5 rounded-xl text-sm font-bold transition-all border-2 ${
            tab==="teams"
              ? "bg-amber-100 text-amber-800 border-amber-600 shadow-sm"
              : "bg-gray-100 text-gray-400 border-transparent hover:bg-gray-200"
          }`}>
          팀 <span className="font-normal text-xs">{teamCount}개</span>
        </button>
      </div>

      {tab === "employees" ? <EmployeeTab/> : <TeamTab/>}
    </div>
  );
}

// ── 직원 탭 (팀 구분 없이 목록, 순서 변경 가능) ──────
function EmployeeTab() {
  const { users, setEmpModal, companyId } = useC();
  const [viewUser, setViewUser] = useState(null);
  const [reorderMode, setReorderMode] = useState(false);
  const [dragIdx, setDragIdx] = useState(null);
  const [overIdx, setOverIdx] = useState(null);
  const touchDragIdx = useRef(null);
  const itemRefs = useRef([]);

  // order 필드가 있으면 그 순서대로, 없으면 이름순.
  const hasOrder = users.some(u => u.order != null);
  const sorted = [...users].sort((a, b) => {
    if (hasOrder) return (a.order ?? 9999) - (b.order ?? 9999);
    return (a.name || "").localeCompare(b.name || "", "ko");
  });

  // 가장 긴 이름 길이에 맞춰 이름 배지 폭을 통일한다.
  const maxNameLen = users.reduce((m, u) => Math.max(m, (u.name || "").length), 0);
  const nameWidth = `${maxNameLen + 2.5}em`; // 좌우 패딩 여유 포함

  // 새 순서를 order 필드로 두 컬렉션에 저장.
  const persistOrder = (arr) => {
    arr.forEach((u, i) => {
      setDoc(doc(db, "companies", companyId, "users", u.id), { order: i }, { merge: true });
      setDoc(doc(db, "staffs", u.id), { order: i }, { merge: true });
    });
  };

  const move = (idx, dir) => {
    const target = idx + dir;
    if (target < 0 || target >= sorted.length) return;
    const arr = [...sorted];
    [arr[idx], arr[target]] = [arr[target], arr[idx]];
    persistOrder(arr);
  };

  // ── HTML5 드래그 (데스크톱) ──
  const onDragOver = (e, i) => { e.preventDefault(); setOverIdx(i); };
  const onDrop = (e, i) => {
    e.preventDefault();
    if (dragIdx === null || dragIdx === i) { setDragIdx(null); setOverIdx(null); return; }
    const arr = [...sorted];
    const [moved] = arr.splice(dragIdx, 1);
    arr.splice(i, 0, moved);
    persistOrder(arr);
    setDragIdx(null); setOverIdx(null);
  };

  // ── 터치 드래그 (모바일) ──
  const onTouchStart = (i) => { touchDragIdx.current = i; setDragIdx(i); };
  const onTouchMove = (e) => {
    if (touchDragIdx.current === null) return;
    const y = e.touches[0].clientY;
    const overI = itemRefs.current.findIndex(el => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return y >= r.top && y <= r.bottom;
    });
    if (overI >= 0) setOverIdx(overI);
  };
  const onTouchEnd = () => {
    const from = touchDragIdx.current, to = overIdx;
    if (from !== null && to !== null && from !== to) {
      const arr = [...sorted];
      const [moved] = arr.splice(from, 1);
      arr.splice(to, 0, moved);
      persistOrder(arr);
    }
    touchDragIdx.current = null; setDragIdx(null); setOverIdx(null);
  };

  return (
    <div className="flex-1 overflow-y-auto pb-24">
      {/* 상단 바: 순서 변경 토글 + 직원 추가 */}
      <div className="px-4 pt-4 flex items-center justify-between">
        <button onClick={() => setReorderMode(v => !v)}
          className={`text-xs font-bold px-3 py-1.5 rounded-lg border transition-colors ${
            reorderMode ? "bg-blue-600 text-white border-blue-600" : "bg-white text-gray-500 border-gray-200"
          }`}>
          {reorderMode ? "순서 변경 완료" : "≡ 순서 변경"}
        </button>
        <button onClick={() => setEmpModal({open:true, editId:null})}
          className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold hover:bg-blue-700 transition-colors shrink-0 ml-2">
          + 직원 추가
        </button>
      </div>

      {sorted.length === 0 ? (
        <p className="text-xs text-gray-400 py-8 text-center">등록된 직원이 없습니다.</p>
      ) : (
        <div className="bg-gray-50 px-4 py-2 space-y-1">
          {sorted.map((u, i) => (
            <div
              key={u.id}
              ref={el => itemRefs.current[i] = el}
              draggable={reorderMode}
              onDragStart={() => setDragIdx(i)}
              onDragOver={e => onDragOver(e, i)}
              onDrop={e => onDrop(e, i)}
              onDragEnd={() => { setDragIdx(null); setOverIdx(null); }}
              onClick={() => { if (!reorderMode) setViewUser(u); }}
              className={`w-full bg-white px-3 py-1 rounded-xl shadow-sm border flex items-center justify-between text-left transition-all cursor-pointer
                ${overIdx === i && dragIdx !== i ? "border-blue-400 bg-blue-50 scale-[1.02]" : "border-gray-100"}
                ${dragIdx === i ? "opacity-40" : "opacity-100"}
                ${reorderMode ? "" : "active:bg-gray-50"}`}
            >
              <div className="flex items-center gap-2 min-w-0">
                {reorderMode && (
                  <div
                    className="flex flex-col items-center cursor-grab active:cursor-grabbing px-1 select-none touch-none"
                    onTouchStart={() => onTouchStart(i)}
                    onTouchMove={onTouchMove}
                    onTouchEnd={onTouchEnd}
                  >
                    <button onClick={e => { e.stopPropagation(); move(i, -1); }} disabled={i === 0}
                      className="text-gray-300 hover:text-gray-600 disabled:opacity-20 text-[10px] leading-none">▲</button>
                    <span className="text-gray-300 text-sm leading-none select-none">≡</span>
                    <button onClick={e => { e.stopPropagation(); move(i, 1); }} disabled={i === sorted.length - 1}
                      className="text-gray-300 hover:text-gray-600 disabled:opacity-20 text-[10px] leading-none">▼</button>
                  </div>
                )}
                <span style={{ width: nameWidth }} className="font-bold text-blue-700 text-sm shrink-0 bg-blue-50 rounded-lg px-2.5 py-1 whitespace-nowrap text-center">{u.name}</span>
                <span className="text-sm font-medium text-green-700 shrink-0 bg-green-50 rounded-lg px-3 py-1 tabular-nums whitespace-nowrap">📞 {fmtPhone(u.phone)}</span>
              </div>
              {!reorderMode && (
                <span
                  role="button"
                  onClick={(e) => { e.stopPropagation(); setEmpModal({open:true, editId:u.id}); }}
                  className="shrink-0 text-xs font-medium text-blue-600 px-2.5 py-1 rounded-lg hover:bg-blue-50 active:bg-blue-100"
                >
                  수정
                </span>
              )}
            </div>
          ))}
        </div>
      )}

      {/* 직원 상세 보기 — 이름/전화번호/소속팀만 읽기 전용으로 표시 */}
      {viewUser && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-6" onClick={() => setViewUser(null)}>
          <div className="bg-white rounded-3xl p-5 w-full max-w-xs" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between mb-4">
              <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-blue-100 flex items-center justify-center shrink-0">
                  <IdCard size={18} className="text-blue-600"/>
                </div>
                <h3 className="font-bold text-gray-900 text-lg">직원 정보</h3>
              </div>
              <button onClick={() => setViewUser(null)} className="p-1 rounded-full hover:bg-gray-100">
                <X size={20} className="text-gray-500"/>
              </button>
            </div>
            <div className="space-y-2 text-sm">
              <div className="flex items-center gap-3 bg-blue-50 rounded-2xl px-3 py-3">
                <div className="w-9 h-9 rounded-full bg-blue-100 flex items-center justify-center shrink-0">
                  <User size={17} className="text-blue-600"/>
                </div>
                <span className="text-blue-600 font-medium w-16 shrink-0">이름</span>
                <span className="w-px self-stretch bg-gray-200 shrink-0"/>
                <span className="font-bold text-gray-900">{viewUser.name}</span>
              </div>
              <div className="flex items-center gap-3 bg-green-50 rounded-2xl px-3 py-3">
                <div className="w-9 h-9 rounded-full bg-green-100 flex items-center justify-center shrink-0">
                  <Phone size={17} className="text-green-600"/>
                </div>
                <span className="text-green-600 font-medium w-16 shrink-0">전화번호</span>
                <span className="w-px self-stretch bg-gray-200 shrink-0"/>
                <span className="font-bold text-gray-900">{fmtPhone(viewUser.phone)}</span>
              </div>
              <div className="flex items-center gap-3 bg-purple-50 rounded-2xl px-3 py-3">
                <div className="w-9 h-9 rounded-full bg-purple-100 flex items-center justify-center shrink-0">
                  <Users size={17} className="text-purple-600"/>
                </div>
                <span className="text-purple-600 font-medium w-16 shrink-0">소속팀</span>
                <span className="w-px self-stretch bg-gray-200 shrink-0"/>
                <span className="font-bold text-gray-900">{isSuperAdmin(viewUser) ? "최고관리자" : teamsLabel(viewUser)}</span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

// ── 직원 등록/수정 모달 — 이름/연락처 + 팀 배정(다중 선택, 선택 안 해도 됨).
// 팀 "소속"은 여기서 즉시 설정 가능하지만, 각 팀 안에서의 역할(팀장/팀원) 변경은
// 여전히 "팀" 탭에서 한다 — 그쪽이 팀 단위로 여러 명의 역할을 한눈에 보기 편해서
// 굳이 이 모달에 또 넣지 않음(중복 UI 방지). 데이터는 기존 memberships 배열
// 그대로 재사용 — 새 구조를 만들지 않음. ──
export function EmployeeFormModal() {
  const { empModal, setEmpModal, users, teams, companyId } = useC();
  const [form, setForm] = useState({ name: "", phone: "", pw: "" });
  const [selectedTeams, setSelectedTeams] = useState([]); // string[] — 팀 이름
  const [loading, setLoading] = useState(false);
  const visibleTeams = teams.filter(t => t !== "사장");

  useEffect(() => {
    if (empModal.open) {
      if (empModal.editId) {
        const u = users.find(x => x.id === empModal.editId);
        if (u) {
          setForm({ name: u.name || "", phone: fmtPhone(u.phone), pw: u.pw || "" });
          setSelectedTeams(getMemberships(u).map(m => m.team));
        }
      } else {
        setForm({ name: "", phone: "", pw: "" });
        setSelectedTeams([]);
      }
    }
  }, [empModal.open, empModal.editId, users]);

  if (!empModal.open) return null;

  const close = () => { if(!loading) setEmpModal({open:false, editId:null}); };

  const toggleTeam = (t) => setSelectedTeams(prev => prev.includes(t) ? prev.filter(x => x !== t) : [...prev, t]);

  const save = async () => {
    if (!form.name.trim() || !form.phone.trim()) return alert("이름과 연락처는 필수입니다.");
    setLoading(true);

    try {
      // 계속 선택돼 있는 팀은 기존 역할(팀장/팀원)을 그대로 유지하고, 새로 체크한 팀만
      // "팀원"으로 기본 배정 — 체크 해제한 팀은 자연히 목록에서 빠져 소속에서 제외된다.
      const existingMs = empModal.editId ? getMemberships(users.find(u => u.id === empModal.editId)) : [];
      const memberships = selectedTeams.map(team => existingMs.find(m => m.team === team) || { team, role: "팀원" });

      const baseData = {
        name: form.name,
        phone: onlyDigits(form.phone),
        memberships,
      };
      if (empModal.editId) {
        // 기존 유저 수정 (비밀번호도 함께 저장)
        const updateData = { ...baseData };
        await setDoc(doc(db, "companies", companyId, "users", empModal.editId), updateData, { merge: true });
        await setDoc(doc(db, "staffs", empModal.editId), { ...updateData, companyId }, { merge: true });
        if(form.pw) await httpsCallable(functions,"appAccount")({action:"setEmployeePassword",employeeId:empModal.editId,newPassword:form.pw});
      } else {
        // 새 유저 생성 (Firestore 직접 저장 - 이메일 인증 사용안함)
        const newDocRef = doc(collection(db, "staffs"));
        const uid = newDocRef.id;

        const userData = {
          ...baseData,
          pw: "", // 로그인 시 본인이 직접 설정하도록 비워둠
          createdAt: serverTimestamp()
        };

        await setDoc(doc(db, "companies", companyId, "users", uid), userData);
        await setDoc(doc(db, "staffs", uid), { ...userData, companyId });
      }
      close();
    } catch (e) {
      console.error(e);
      alert("저장 중 오류가 발생했습니다: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  const del = async () => {
    if (confirm("정말 이 직원을 삭제하시겠습니까?")) {
      setLoading(true);
      try {
        const deletedAt = new Date().toISOString();
        // 사장이 삭제한 직원 → deletedBy:"admin" (회사 복원 시 제외)
        await setDoc(doc(db, "companies", companyId, "users", empModal.editId), { status: "deleted", deletedAt, deletedBy: "admin" }, { merge: true });
        await setDoc(doc(db, "staffs", empModal.editId), { status: "deleted", deletedAt, deletedBy: "admin" }, { merge: true });
        close();
      } catch(e) {
        alert("삭제 실패");
      } finally {
        setLoading(false);
      }
    }
  };

  const resetPw = async () => {
    if (!confirm("비밀번호를 초기화하시겠습니까?\n직원이 다음 로그인 시 새 비밀번호를 설정하게 됩니다.")) return;
    setLoading(true);
    try {
      await httpsCallable(functions,"appAccount")({action:"setEmployeePassword",employeeId:empModal.editId,newPassword:""});
      setForm(f => ({...f, pw: ""}));
      alert("비밀번호가 초기화됐습니다.\n직원이 다음 로그인 시 새 비밀번호를 설정합니다.");
    } catch(e) {
      alert("초기화 실패: " + e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="absolute inset-0 z-[70] bg-black/40 flex items-center justify-center p-4">
      <div className="bg-white rounded-2xl w-full max-w-sm overflow-hidden shadow-2xl animate-in fade-in zoom-in-95 duration-200">
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
          <h2 className="text-lg font-bold text-gray-900">{empModal.editId ? "직원 수정" : "새 직원 등록"}</h2>
          <button onClick={close} className="p-1 -mr-1 rounded-full hover:bg-gray-100"><X size={20} className="text-gray-500"/></button>
        </div>
        <div className="p-5 space-y-4">
          <div>
            <label className="block text-xs font-semibold text-gray-500 mb-1">이름</label>
            <input value={form.name} onChange={e=>setForm({...form,name:e.target.value})} className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-gray-800" placeholder="홍길동" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-500 mb-1">연락처</label>
            <input value={form.phone}
              onChange={e => {
                // 숫자만 추출 후 하이픈 자동 삽입
                const digits = e.target.value.replace(/\D/g, "").slice(0, 11);
                const formatted = digits.length <= 3 ? digits
                  : digits.length <= 7 ? `${digits.slice(0,3)}-${digits.slice(3)}`
                  : `${digits.slice(0,3)}-${digits.slice(3,7)}-${digits.slice(7)}`;
                setForm({...form, phone: formatted});
              }}
              className="w-full border border-gray-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-gray-800" placeholder="010-0000-0000" />
          </div>
          <div>
            <label className="block text-xs font-semibold text-gray-500 mb-1">소속 팀 (선택사항, 여러 개 가능)</label>
            {visibleTeams.length === 0 ? (
              <p className="text-xs text-gray-400">등록된 팀이 없습니다. "팀" 탭에서 먼저 만들어주세요.</p>
            ) : (
              <div className="flex flex-wrap gap-1.5">
                {visibleTeams.map(t => {
                  const on = selectedTeams.includes(t);
                  return (
                    <button key={t} type="button" onClick={() => toggleTeam(t)}
                      className={`px-3 py-1.5 rounded-full text-xs font-bold border transition-colors ${
                        on ? "bg-blue-600 border-blue-600 text-white" : "bg-white border-gray-200 text-gray-500"
                      }`}>
                      {t}
                    </button>
                  );
                })}
              </div>
            )}
            <p className="text-[11px] text-gray-400 mt-1.5">
              {selectedTeams.length === 0
                ? "선택한 팀이 없으면 \"소속 없음\"으로 등록돼요."
                : "각 팀 안에서의 역할(팀장/팀원) 변경은 \"팀\" 탭에서 할 수 있어요."}
            </p>
          </div>
        </div>
        {empModal.editId && (
          <div className="px-5 pb-1">
            <label className="block text-xs font-semibold text-gray-500 mb-1">비밀번호</label>
            <div className="flex gap-2 items-center">
              <input
                value={form.pw || ""}
                onChange={e => setForm({...form, pw: e.target.value})}
                placeholder="(미설정)"
                className="flex-1 border border-gray-200 rounded-lg px-3 py-2 text-sm outline-none focus:border-gray-800 font-mono"
              />
              <button onClick={resetPw} disabled={loading}
                className="shrink-0 px-3 py-2 text-xs font-bold text-orange-500 bg-orange-50 rounded-lg hover:bg-orange-100 disabled:opacity-50 whitespace-nowrap">
                초기화
              </button>
            </div>
          </div>
        )}
        <div className="px-5 py-4 border-t border-gray-50 bg-gray-50 flex flex-col gap-2">
          <div className="flex gap-2">
            {empModal.editId && (
              <button onClick={del} disabled={loading} className="px-4 py-2 text-sm font-bold text-red-500 bg-red-50 rounded-lg hover:bg-red-100 disabled:opacity-50">삭제</button>
            )}
            <div className="flex-1"/>
            <button onClick={close} disabled={loading} className="px-4 py-2 text-sm font-bold text-gray-500 hover:bg-gray-200 rounded-lg disabled:opacity-50">취소</button>
            <button onClick={save} disabled={loading} className="px-5 py-2 text-sm font-bold text-white bg-gray-900 hover:bg-black rounded-lg flex items-center justify-center min-w-[80px]">
              {loading ? <div className="w-4 h-4 rounded-full border-2 border-white border-t-transparent animate-spin"/> : "저장"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ── 팀 탭 — 팀 CRUD + 팀별 배정된 직원(+역할) 관리 (직원 탭과 같은 화면 안, 모달 아님) ──────
function TeamTab() {
  const { teams, saveTeams, users, companyId, cals, updateCal, currentUser } = useC();
  const [transferTeam,setTransferTeam] = useState(undefined);
  const [subscribeIdx, setSubscribeIdx] = useState(null);
  const [copiedIdx, setCopiedIdx]       = useState(null);
  const [memberOpenIdx, setMemberOpenIdx] = useState(null); // 어느 팀의 "배정된 직원" 목록이 펼쳐져 있는지
  const [addMemberIdx, setAddMemberIdx]   = useState(null); // 어느 팀에 직원 추가 팝업이 열려있는지
  const [addMemberEmpIds, setAddMemberEmpIds] = useState([]); // 일괄 추가용 다중 선택
  const [addMemberRole, setAddMemberRole]   = useState("팀원"); // 이번에 추가하는 사람들에게 공통 적용
  const [removeMode, setRemoveMode]         = useState(false); // 일괄 제외(체크박스) 모드
  const [removeSelectedIds, setRemoveSelectedIds] = useState([]);
  const [bulkAssignIdx, setBulkAssignIdx]   = useState(null); // 어느 팀의 "직원 일괄 배정" 모달이 열려있는지
  const [bulkAssignIds, setBulkAssignIds]   = useState([]);   // 일괄 배정 모달에서 새로 체크한 직원 id

  // 구성원 시트를 닫을 때 안의 부분 상태(추가/제외 모드 등)도 같이 초기화
  const closeMemberSheet = () => {
    setMemberOpenIdx(null); setAddMemberIdx(null); setAddMemberEmpIds([]);
    setRemoveMode(false); setRemoveSelectedIds([]);
    setBulkAssignIdx(null); setBulkAssignIds([]);
  };

  // 탭 진입 시: isField 없는 기존 cal에 기본값 세팅 (청소 포함 → true, 그 외 → false)
  useEffect(() => {
    cals.forEach(cal => {
      if (cal.isField === undefined || cal.isField === null) {
        const isField = cal.label?.includes("청소");
        updateCal({ ...cal, isField: !!isField });
      }
    });
  }, []);

  // 팀 삭제/이름변경 시 소속 직원들의 멤버십 배열을 갱신 (toTeam이 null이면 그 팀 소속에서 제외)
  const reassignTeam = (fromTeam, toTeam) => {
    users.forEach(u => {
      const ms = getMemberships(u);
      if (!ms.some(m => m.team === fromTeam)) return;
      const newMs = toTeam
        ? ms.map(m => m.team === fromTeam ? { ...m, team: toTeam } : m)
        : ms.filter(m => m.team !== fromTeam);
      setDoc(doc(db, "companies", companyId, "users", u.id), { memberships: newMs }, { merge: true });
      setDoc(doc(db, "staffs", u.id), { memberships: newMs }, { merge: true });
    });
  };

  // ── 팀 배정(멤버십) CRUD ──
  const writeMemberships = (userId, newMs) => {
    setDoc(doc(db, "companies", companyId, "users", userId), { memberships: newMs }, { merge: true });
    setDoc(doc(db, "staffs", userId), { memberships: newMs }, { merge: true });
  };
  const addMember = (team, employeeId, role) => {
    const u = users.find(x => x.id === employeeId);
    if (!u) return;
    const ms = getMemberships(u);
    if (ms.some(m => m.team === team)) return; // 이미 소속
    writeMemberships(employeeId, [...ms, { team, role }]);
  };
  const removeMember = (team, employeeId) => {
    const u = users.find(x => x.id === employeeId);
    if (!u) return;
    writeMemberships(employeeId, getMemberships(u).filter(m => m.team !== team));
  };
  // 여러 명을 한 번에 추가/제외 — 기존 단건 함수를 그대로 반복 호출(각자 독립된
  // 유저 문서를 읽고 쓰므로 겹칠 일 없음, 새 쓰기 로직을 따로 만들지 않음)
  const addMembers = (team, employeeIds, role) => employeeIds.forEach(id => addMember(team, id, role));
  const removeMembers = (team, employeeIds) => employeeIds.forEach(id => removeMember(team, id));
  const changeMemberRole = (team, employeeId, newRole) => {
    const u = users.find(x => x.id === employeeId);
    if (!u) return;
    writeMemberships(employeeId, getMemberships(u).map(m => m.team === team ? { ...m, role: newRole } : m));
  };

  const [newTeam, setNewTeam]       = useState("");
  const [newTeamIsField, setNewTeamIsField] = useState(true);
  const [newTeamColor, setNewTeamColor] = useState("#f59e0b");
  const [addPopup, setAddPopup]     = useState(false);
  const TEAM_COLORS = ["#f59e0b","#ec4899","#06b6d4","#84cc16","#8b5cf6","#f97316","#ef4444","#1a56db","#16a34a","#0891b2"];
  const [editIdx, setEditIdx]       = useState(null);
  const [editName, setEditName]     = useState("");
  const [dragIdx, setDragIdx]   = useState(null);
  const [overIdx, setOverIdx]   = useState(null);
  const [reorderMode, setReorderMode] = useState(false);
  const [menuIdx, setMenuIdx]         = useState(null); // 어느 팀의 "⋮" 액션 메뉴가 열려있는지
  const longPressTimer = useRef(null);
  const touchDragIdx   = useRef(null);
  const touchStartY    = useRef(null);
  const itemRefs       = useRef([]);

  const visibleTeams = teams.filter(t => t !== "사장");

  // 가장 긴 팀명 길이에 맞춰 팀명 배지 폭을 통일한다(인원수 배지 열 정렬).
  const maxTeamLen = visibleTeams.reduce((m, t) => Math.max(m, (t || "").length), 0);
  const teamNameWidth = `${maxTeamLen + 2.5}em`;

  const handleAdd = () => {
    const name = newTeam.trim();
    if (!name) return;
    if (teams.includes(name)) { alert("이미 존재하는 팀입니다."); return; }
    if (RESERVED_TEAM_NAMES.includes(name)) { alert(`"${name}"은 예약된 이름이라 팀명으로 쓸 수 없습니다.`); return; }
    saveTeams([teams[0], name, ...teams.slice(1)]);
    // 캘린더(담당팀)는 현장팀 여부와 무관하게 항상 생성 — 그래야 나중에
    // 현장팀/업무팀 토글로 서로 전환할 수 있음. 같은 이름 캘린더가 있으면 재사용.
    const existing = cals.find(c => c.label === name || c.name === name);
    if (existing) {
      updateCal({ ...existing, color: newTeamColor, isField: newTeamIsField });
    } else {
      updateCal({ id: `cal_${Date.now()}`, label: name, name, color: newTeamColor, checked: true, isField: newTeamIsField });
    }
    setNewTeam("");
    setNewTeamIsField(true);
    setNewTeamColor("#f59e0b");
    setAddPopup(false);
  };

  const handleDelete = setTransferTeam;
  const handleRename = (oldName) => {
    const name = editName.trim();
    if (!name || name === oldName) { setEditIdx(null); return; }
    if (teams.includes(name)) { alert("이미 존재하는 팀입니다."); return; }
    if (RESERVED_TEAM_NAMES.includes(name)) { alert(`"${name}"은 예약된 이름이라 팀명으로 쓸 수 없습니다.`); return; }
    saveTeams(teams.map(t => t === oldName ? name : t));
    reassignTeam(oldName, name);
    // 캘린더는 팀 이름 문자열로 매칭되는 구조라, 이름만 바꾸고 캘린더는 안 건드리면
    // 예전 이름의 캘린더가 고아로 남아 계속 보임 — 매칭되는 캘린더도 같이 새 이름으로 갱신.
    cals.filter(c => c.label === oldName || c.name === oldName)
      .forEach(c => updateCal({ ...c, label: name, name }));
    setEditIdx(null);
  };

  const move = (team, dir) => {
    const vIdx = visibleTeams.indexOf(team);
    const targetVIdx = vIdx + dir;
    if (targetVIdx < 0 || targetVIdx >= visibleTeams.length) return;

    const targetTeam = visibleTeams[targetVIdx];
    const idx = teams.indexOf(team);
    const targetIdx = teams.indexOf(targetTeam);

    const newTeams = [...teams];
    [newTeams[idx], newTeams[targetIdx]] = [newTeams[targetIdx], newTeams[idx]];
    saveTeams(newTeams);
  };

  // ── 드래그앤드롭 (HTML5) ──
  const onDragStart = (e, i) => {
    setDragIdx(i);
    e.dataTransfer.effectAllowed = "move";
  };
  const onDragOver = (e, i) => {
    e.preventDefault();
    setOverIdx(i);
  };
  const onDrop = (e, i) => {
    e.preventDefault();
    if (dragIdx === null || dragIdx === i) { setDragIdx(null); setOverIdx(null); return; }
    // visibleTeams 인덱스 → teams 인덱스로 변환 후 swap
    const fromTeam = visibleTeams[dragIdx];
    const toTeam   = visibleTeams[i];
    const fromIdx  = teams.indexOf(fromTeam);
    const toIdx    = teams.indexOf(toTeam);
    const newTeams = [...teams];
    newTeams.splice(fromIdx, 1);
    newTeams.splice(toIdx, 0, fromTeam);
    saveTeams(newTeams);
    setDragIdx(null); setOverIdx(null);
  };
  const onDragEnd = () => { setDragIdx(null); setOverIdx(null); };

  // ── 터치 롱프레스 드래그 (모바일) ──

  const onTouchStart = (e, i) => {
    touchStartY.current = e.touches[0].clientY;
    longPressTimer.current = setTimeout(() => {
      touchDragIdx.current = i;
      // 진동 피드백 (지원하는 기기)
      if (navigator.vibrate) navigator.vibrate(40);
    }, 400); // 400ms 롱프레스
  };
  const onTouchMove = (e) => {
    if (touchDragIdx.current === null) { clearTimeout(longPressTimer.current); return; }
    // e.preventDefault() 는 React passive 이벤트에서 사용 불가 → 제거
    const y = e.touches[0].clientY;
    // 현재 Y 위치에 해당하는 아이템 인덱스 계산
    const idx = itemRefs.current.findIndex(el => {
      if (!el) return false;
      const rect = el.getBoundingClientRect();
      return y >= rect.top && y <= rect.bottom;
    });
    if (idx !== -1) setOverIdx(idx);
  };
  const onTouchEnd = () => {
    clearTimeout(longPressTimer.current);
    if (touchDragIdx.current !== null && overIdx !== null && touchDragIdx.current !== overIdx) {
      const fromTeam = visibleTeams[touchDragIdx.current];
      const toTeam   = visibleTeams[overIdx];
      const fromIdx  = teams.indexOf(fromTeam);
      const toIdx    = teams.indexOf(toTeam);
      const newTeams = [...teams];
      newTeams.splice(fromIdx, 1);
      newTeams.splice(toIdx, 0, fromTeam);
      saveTeams(newTeams);
    }
    touchDragIdx.current = null;
    setDragIdx(null); setOverIdx(null);
  };

  return (
    <div className="flex-1 overflow-y-auto relative">
      {transferTeam !== undefined && <CalendarTransfer team={transferTeam} close={()=>setTransferTeam(undefined)}/>}
      {isSuperAdmin(currentUser) && <button className="p-3 text-blue-700 font-bold" onClick={()=>setTransferTeam(null)}>미분류 일정 일괄 이동</button>}
      {/* 팀 추가 팝업 */}
      {addPopup && (
        <div className="absolute inset-0 z-10 flex items-center justify-center bg-black/30">
          <div className="bg-white rounded-2xl p-5 w-72 shadow-2xl flex flex-col gap-4">
            <h3 className="font-bold text-base text-gray-900">새 팀 추가</h3>
            <input
              autoFocus
              type="text"
              placeholder="팀 이름 (예: 특수청소팀)"
              value={newTeam}
              onChange={e => setNewTeam(e.target.value)}
              onKeyDown={e => e.key === "Enter" && handleAdd()}
              className="bg-gray-50 border border-gray-200 rounded-xl px-4 py-3 text-sm outline-none focus:border-blue-500"
            />
            <label className="flex items-center gap-2 cursor-pointer select-none">
              <button onClick={()=>setNewTeamIsField(v=>!v)}
                className={`relative w-9 h-5 rounded-full transition-colors ${newTeamIsField?"bg-blue-500":"bg-gray-200"}`}>
                <span className={`absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform ${newTeamIsField?"translate-x-4":"translate-x-0"}`}/>
              </button>
              <span className="text-xs text-gray-600">현장팀 <span className="text-gray-400">(일정 담당팀에 표시)</span></span>
            </label>
            {newTeamIsField && (
              <div className="flex flex-col gap-2">
                <span className="text-xs text-gray-500">팀 컬러</span>
                <div className="flex gap-2 flex-wrap">
                  {TEAM_COLORS.map(color => (
                    <button key={color} onClick={() => setNewTeamColor(color)}
                      className="w-7 h-7 rounded-full border-2 transition-transform"
                      style={{
                        background: color,
                        borderColor: newTeamColor === color ? "#1a1a1a" : "transparent",
                        transform: newTeamColor === color ? "scale(1.2)" : "scale(1)",
                      }}/>
                  ))}
                </div>
              </div>
            )}
            <div className="flex gap-2 mt-1">
              <button onClick={() => { setAddPopup(false); setNewTeam(""); }}
                className="flex-1 py-2.5 rounded-xl text-sm text-gray-500 bg-gray-100 font-bold">취소</button>
              <button onClick={handleAdd} disabled={!newTeam.trim()}
                className="flex-1 py-2.5 rounded-xl text-sm text-white font-bold transition-colors"
                style={{background: newTeam.trim() ? "linear-gradient(135deg,#1a56db,#2563eb)" : "#e5e7eb"}}>추가</button>
            </div>
          </div>
        </div>
      )}

      {/* 상단 바: 순서 변경 토글 + 팀 추가 */}
      <div className="px-4 pt-4 flex items-center justify-between">
        <button onClick={() => { setReorderMode(v => !v); setMenuIdx(null); }}
          className={`text-xs font-bold px-3 py-1.5 rounded-lg border transition-colors ${
            reorderMode ? "bg-blue-600 text-white border-blue-600" : "bg-white text-gray-500 border-gray-200"
          }`}>
          {reorderMode ? "순서 변경 완료" : "≡ 순서 변경"}
        </button>
        <button onClick={() => setAddPopup(true)}
          className="px-3 py-1.5 bg-blue-600 text-white rounded-lg text-xs font-bold hover:bg-blue-700 transition-colors shrink-0 ml-2">
          + 팀 추가
        </button>
      </div>

      {/* 팀 목록 — 기본은 이름+인원만, 나머지 기능은 ⋮ 메뉴 안에 */}
      <div className="p-4 flex flex-col gap-1.5">
        {visibleTeams.map((t, i) => {
          const members = users.filter(u => isMemberOf(u, t));
          const cal = cals.find(c => c.label === t || c.name === t);
          return (
          <div
            key={t}
            ref={el => itemRefs.current[i] = el}
            className={`bg-white rounded-xl shadow-sm border transition-all
              ${overIdx === i && dragIdx !== i ? "border-blue-400 bg-blue-50 scale-[1.02]" : "border-gray-100"}
              ${dragIdx === i ? "opacity-40" : "opacity-100"}
            `}
          >
            <div
              draggable={reorderMode}
              onDragStart={e => onDragStart(e, i)}
              onDragOver={e => onDragOver(e, i)}
              onDrop={e => onDrop(e, i)}
              onDragEnd={onDragEnd}
              className="flex items-center gap-2 px-3 py-1.5"
            >
            {reorderMode ? (
              <>
                {/* 드래그 핸들 (▲▼ 클릭 + 롱프레스 드래그) — 순서 변경 모드에서만 표시 */}
                <div
                  className="flex flex-col items-center cursor-grab active:cursor-grabbing px-1 select-none touch-none"
                  onTouchStart={e => onTouchStart(e, i)}
                  onTouchMove={onTouchMove}
                  onTouchEnd={onTouchEnd}
                >
                  <button
                    onClick={e => { e.stopPropagation(); move(t, -1); }}
                    disabled={i === 0}
                    className="text-gray-300 hover:text-gray-600 disabled:opacity-20 text-[10px] leading-none"
                  >▲</button>
                  <span className="text-gray-300 text-sm leading-none select-none">≡</span>
                  <button
                    onClick={e => { e.stopPropagation(); move(t, 1); }}
                    disabled={i === visibleTeams.length - 1}
                    className="text-gray-300 hover:text-gray-600 disabled:opacity-20 text-[10px] leading-none"
                  >▼</button>
                </div>
                <span className="flex-1 font-bold text-gray-800 text-sm">{t}</span>
                <span className="text-[11px] text-gray-400 bg-gray-100 px-1.5 py-0.5 rounded-full">{members.length}명</span>
              </>
            ) : (
              <>
                {/* 팀 컬러 표시 (변경은 ⋮ 메뉴에서) */}
                {cal && <span className="w-5 h-5 rounded-full shrink-0" style={{ background: cal.color }}/>}

                {/* 팀명 (탭하면 구성원 시트) */}
                {editIdx === i ? (
                  <input
                    autoFocus
                    value={editName}
                    onChange={e => setEditName(e.target.value)}
                    onKeyDown={e => { if(e.key==="Enter") handleRename(t); if(e.key==="Escape") setEditIdx(null); }}
                    className="flex-1 border-b-2 border-blue-500 outline-none text-sm font-bold text-gray-800 bg-transparent px-1"
                  />
                ) : (
                  <button onClick={() => setMemberOpenIdx(memberOpenIdx === i ? null : i)} className="flex-1 flex items-center gap-2 text-left min-w-0">
                    <span style={{ width: teamNameWidth }} className="font-bold text-amber-700 text-sm shrink-0 bg-amber-50 rounded-lg px-2.5 py-1 whitespace-nowrap text-left">{t}</span>
                    <span className="text-xs font-medium text-cyan-700 shrink-0 bg-cyan-50 rounded-lg px-2.5 py-1 whitespace-nowrap">👥 {members.length}명</span>
                    {cal && cal.isField !== false && (
                      <span className="text-[10px] text-blue-600 border border-blue-200 bg-blue-50 rounded-full px-1.5 py-0.5 shrink-0">현장팀</span>
                    )}
                    {!cal && (
                      <span className="text-[10px] font-bold text-red-500 border border-dashed border-red-300 bg-red-50 rounded-full px-1.5 py-0.5 shrink-0">캘린더 없음</span>
                    )}
                  </button>
                )}

                {editIdx === i ? (
                  <button onClick={() => handleRename(t)} className="text-xs text-blue-600 font-bold px-2 py-1 hover:bg-blue-50 rounded-lg">저장</button>
                ) : (
                  /* ⋮ 액션 메뉴 — 색상/현장팀 토글/구독링크/이름수정/삭제 */
                  <div className="relative">
                    <button onClick={() => setMenuIdx(menuIdx === i ? null : i)} className="text-gray-400 hover:text-gray-700 p-1.5 rounded-full hover:bg-gray-100">
                      <MoreVertical size={16}/>
                    </button>
                    {menuIdx === i && (
                      <>
                        {/* 바깥 클릭하면 닫히는 투명 배경 */}
                        <div className="fixed inset-0 z-10" onClick={() => setMenuIdx(null)}/>
                        <div className="absolute right-0 top-9 bg-white rounded-xl shadow-xl border border-gray-100 z-20 w-52 py-1 flex flex-col">
                        <div className="px-3 py-2 flex flex-col gap-1.5 border-b border-gray-50">
                          <span className="text-xs text-gray-400">색상</span>
                          <div className="flex flex-wrap gap-1.5">
                            {TEAM_COLORS.map(color => (
                              <button key={color}
                                onClick={() => cal && updateCal({...cal, color})}
                                disabled={!cal}
                                className="w-4 h-4 rounded-full border transition-transform shrink-0"
                                style={{
                                  background: color,
                                  borderColor: cal?.color === color ? "#1a1a1a" : "transparent",
                                  transform: cal?.color === color ? "scale(1.25)" : "scale(1)",
                                }}/>
                            ))}
                          </div>
                        </div>
                        {cal ? (
                          <button onClick={() => { updateCal({...cal, isField: !(cal.isField !== false)}); setMenuIdx(null); }}
                            className="px-3 py-2 text-left text-xs font-medium text-gray-700 hover:bg-gray-50">
                            {cal.isField !== false ? "업무팀으로 전환 (일정 미표시)" : "현장팀으로 전환 (일정 표시)"}
                          </button>
                        ) : (
                          <button onClick={() => { updateCal({ id: `cal_${Date.now()}`, label: t, name: t, color: "#9ca3af", checked: true, isField: true }); setMenuIdx(null); }}
                            className="px-3 py-2 text-left text-xs font-medium text-red-500 hover:bg-red-50">
                            현장팀 캘린더 만들기
                          </button>
                        )}
                        {cal && (
                          <button onClick={() => { setSubscribeIdx(i); setMenuIdx(null); }}
                            className="px-3 py-2 text-left text-xs font-medium text-gray-700 hover:bg-gray-50 flex items-center gap-1.5">
                            <Link2 size={13}/> 캘린더 구독 링크
                          </button>
                        )}
                        <button onClick={() => { setEditIdx(i); setEditName(t); setMenuIdx(null); }}
                          className="px-3 py-2 text-left text-xs font-medium text-gray-700 hover:bg-gray-50 flex items-center gap-1.5">
                          <Edit3 size={13}/> 이름 수정
                        </button>
                        {isSuperAdmin(currentUser) && <button onClick={() => { setMenuIdx(null); handleDelete(t); }}
                          className="px-3 py-2 text-left text-xs font-medium text-red-500 hover:bg-red-50 flex items-center gap-1.5">
                          <Trash2 size={13}/> 삭제
                        </button>}
                        </div>
                      </>
                    )}
                  </div>
                )}
              </>
            )}
            </div>
          </div>
        )})}
        {visibleTeams.length === 0 && (
          <div className="py-10 text-center text-gray-400 text-sm">등록된 팀이 없습니다.</div>
        )}
      </div>

      {/* 캘린더 구독 링크 모달 */}
      {subscribeIdx !== null && (() => {
        const t = visibleTeams[subscribeIdx];
        const cal = t && cals.find(c => c.label === t);
        if (!cal) return null;
        return (
          <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/30" onClick={() => setSubscribeIdx(null)}>
            <div className="bg-white rounded-2xl p-5 w-80 shadow-2xl flex flex-col gap-3" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between">
                <p className="text-sm font-bold text-gray-800">📡 {t} 캘린더 구독 링크</p>
                <button onClick={() => setSubscribeIdx(null)}><X size={18} className="text-gray-400"/></button>
              </div>
              <p className="text-[11px] text-gray-400 leading-relaxed">
                이 URL을 네이버/구글 캘린더의 "다른 캘린더 구독(URL로 추가)"에 등록하면 이 팀 일정이 자동으로 보여요.
              </p>
              {cal.feedToken ? (
                <>
                  <div className="flex gap-1">
                    <input readOnly value={feedUrl(companyId, cal.id, cal.feedToken)}
                      onFocus={e=>e.target.select()}
                      className="flex-1 min-w-0 text-[10px] bg-gray-50 border border-gray-200 rounded-lg px-2 py-1.5 outline-none text-gray-600"/>
                    <button
                      onClick={() => { navigator.clipboard.writeText(feedUrl(companyId, cal.id, cal.feedToken)); setCopiedIdx(subscribeIdx); setTimeout(()=>setCopiedIdx(null), 1500); }}
                      className="shrink-0 text-[11px] font-bold text-white bg-blue-600 hover:bg-blue-700 px-2.5 py-1.5 rounded-lg">
                      {copiedIdx === subscribeIdx ? "복사됨!" : "복사"}
                    </button>
                  </div>
                  <button
                    onClick={() => { if (window.confirm("재발급하면 기존 링크를 구독 중인 사람은 다시 구독해야 해요. 계속할까요?")) updateCal({...cal, feedToken: genFeedToken()}); }}
                    className="text-[11px] text-red-500 font-bold self-start hover:underline">
                    🔄 링크 재발급 (기존 링크 무효화)
                  </button>
                </>
              ) : (
                <button
                  onClick={() => updateCal({...cal, feedToken: genFeedToken()})}
                  className="text-xs font-bold text-white bg-blue-600 hover:bg-blue-700 px-3 py-2 rounded-lg self-start">
                  구독 링크 만들기
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* 구성원 바텀시트 — 개별 추가/제외뿐 아니라 여러 명을 한 번에 추가·제외할 수 있음 */}
      {memberOpenIdx !== null && (() => {
        const t = visibleTeams[memberOpenIdx];
        if (!t) return null;
        const byName = (a, b) => (a.name || "").localeCompare(b.name || "", "ko");
        const members = users.filter(u => isMemberOf(u, t)).sort(byName);
        const nonMembers = users.filter(u => !isMemberOf(u, t)).sort(byName);
        const toggleRemoveSelect = (id) => setRemoveSelectedIds(prev =>
          prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
        const toggleAddSelect = (id) => setAddMemberEmpIds(prev =>
          prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);

        return (
          <>
          <div className="fixed inset-0 z-30 flex items-center justify-center px-4 pb-32 bg-black/40" onClick={closeMemberSheet}>
            <div className="bg-white w-full max-w-sm rounded-2xl p-4 max-h-[65vh] overflow-y-auto flex flex-col gap-2 shadow-2xl" onClick={e => e.stopPropagation()}>
              <div className="flex items-center justify-between mb-1 gap-2">
                <h3 className="font-bold text-gray-900 text-sm flex-1 truncate">{t} <span className="text-gray-400 font-normal">{members.length}명</span></h3>
                {addMemberIdx !== memberOpenIdx && (
                  <button onClick={() => { setRemoveMode(v => !v); setRemoveSelectedIds([]); }}
                    disabled={members.length === 0}
                    className={`text-xs font-bold shrink-0 px-1 disabled:text-gray-300 ${removeMode ? "text-gray-500" : "text-red-500"}`}>
                    {removeMode ? "취소" : "선택 제외"}
                  </button>
                )}
                {!removeMode && addMemberIdx !== memberOpenIdx && (
                  <button onClick={() => { setAddMemberIdx(memberOpenIdx); setAddMemberRole("팀원"); setAddMemberEmpIds([]); }}
                    disabled={nonMembers.length === 0}
                    className="text-xs font-bold text-blue-600 disabled:text-gray-300 shrink-0 px-1">
                    + 직원 추가
                  </button>
                )}
                {!removeMode && addMemberIdx !== memberOpenIdx && (
                  <button onClick={() => { setBulkAssignIdx(memberOpenIdx); setBulkAssignIds([]); }}
                    disabled={users.length === 0}
                    className="text-xs font-bold text-amber-600 disabled:text-gray-300 shrink-0 px-1">
                    직원 일괄 배정
                  </button>
                )}
                <button onClick={closeMemberSheet} className="shrink-0"><X size={20} className="text-gray-400"/></button>
              </div>

              {members.length === 0 ? (
                <p className="text-xs text-gray-400 text-center py-4">배정된 직원이 없습니다.</p>
              ) : members.map(u => {
                const checked = removeSelectedIds.includes(u.id);
                return (
                  <div key={u.id}
                    onClick={removeMode ? () => toggleRemoveSelect(u.id) : undefined}
                    className={`flex items-center justify-between rounded-lg border px-3 py-2 transition-colors ${
                      removeMode ? "cursor-pointer" : ""
                    } ${checked ? "bg-red-50 border-red-200" : "bg-gray-50 border-gray-100"}`}>
                    <div className="flex items-center gap-2 min-w-0">
                      {removeMode && (
                        <div className={`w-4 h-4 rounded border-2 shrink-0 flex items-center justify-center ${
                          checked ? "bg-red-500 border-red-500" : "border-gray-300"
                        }`}>
                          {checked && <span className="text-white text-[9px]">✓</span>}
                        </div>
                      )}
                      <span className="text-sm font-medium text-gray-800 truncate">{u.name}</span>
                    </div>
                    {!removeMode && (
                      <div className="flex items-center gap-2 shrink-0">
                        <button onClick={() => changeMemberRole(t, u.id, teamRole(u, t) === "팀장" ? "팀원" : "팀장")}
                          className={`text-[11px] font-bold px-2 py-1 rounded-full border ${teamRole(u,t)==="팀장" ? "bg-blue-50 text-blue-600 border-blue-200" : "bg-white text-gray-500 border-gray-200"}`}>
                          {teamRole(u, t) || "팀원"}
                        </button>
                        <button onClick={() => removeMember(t, u.id)} className="text-gray-300 hover:text-red-500 p-1">
                          <X size={14}/>
                        </button>
                      </div>
                    )}
                  </div>
                );
              })}

              {/* 일괄 제외 실행 바 */}
              {removeMode && (
                <button onClick={() => { removeMembers(t, removeSelectedIds); setRemoveMode(false); setRemoveSelectedIds([]); }}
                  disabled={removeSelectedIds.length === 0}
                  className="mt-1 py-2.5 rounded-xl text-sm font-bold text-white disabled:opacity-40 disabled:bg-gray-300"
                  style={{background: removeSelectedIds.length ? "#ef4444" : undefined}}>
                  선택한 {removeSelectedIds.length}명 팀에서 제외
                </button>
              )}
            </div>
          </div>

          {/* 직원 일괄 추가 폼 — 여러 명 체크 후 한 번에, 역할은 이번에 추가하는 사람 전체에 공통 적용 */}
          {addMemberIdx === memberOpenIdx && (
            <div className="fixed inset-0 z-40 flex items-center justify-center px-4 pb-32"
              onClick={() => { setAddMemberIdx(null); setAddMemberEmpIds([]); }}>
              <div className="bg-white w-full max-w-xs rounded-2xl shadow-2xl p-4 flex flex-col gap-3" onClick={e => e.stopPropagation()}>
                <h4 className="font-bold text-gray-900 text-sm">{t}에 직원 추가</h4>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-gray-400 font-bold">직원 (여러 명 선택 가능)</label>
                  <div className="flex flex-col gap-1 max-h-40 overflow-y-auto border border-gray-200 rounded-lg p-1.5">
                    {nonMembers.map(u => {
                      const checked = addMemberEmpIds.includes(u.id);
                      return (
                        <button key={u.id} type="button" onClick={() => toggleAddSelect(u.id)}
                          className={`flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-sm transition-colors ${
                            checked ? "bg-blue-50" : "hover:bg-gray-50"
                          }`}>
                          <div className={`w-4 h-4 rounded border-2 shrink-0 flex items-center justify-center ${
                            checked ? "bg-blue-500 border-blue-500" : "border-gray-300"
                          }`}>
                            {checked && <span className="text-white text-[9px]">✓</span>}
                          </div>
                          <span className={checked ? "font-bold text-blue-700" : "text-gray-700"}>{u.name}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <label className="text-[11px] text-gray-400 font-bold">역할 (선택한 전체에 적용)</label>
                  <div className="flex bg-gray-50 border border-gray-200 rounded-lg p-0.5">
                    {["팀장","팀원"].map(r => (
                      <button key={r} onClick={()=>setAddMemberRole(r)}
                        className={`flex-1 py-1.5 rounded-md text-xs font-bold transition-colors ${addMemberRole===r?"bg-blue-500 text-white":"text-gray-400"}`}>
                        {r}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="flex gap-2 pt-2 border-t border-gray-100">
                  <button onClick={() => { setAddMemberIdx(null); setAddMemberEmpIds([]); }}
                    className="flex-1 py-2 rounded-lg text-xs font-bold text-gray-500 bg-gray-100">취소</button>
                  <button onClick={() => { if(addMemberEmpIds.length){ addMembers(t, addMemberEmpIds, addMemberRole); setAddMemberIdx(null); setAddMemberEmpIds([]); } }}
                    disabled={addMemberEmpIds.length === 0}
                    className="flex-[2] py-2 rounded-lg text-xs font-bold text-white disabled:opacity-40"
                    style={{background:"linear-gradient(135deg,#1a56db,#2563eb)"}}>
                    {addMemberEmpIds.length > 1 ? `${addMemberEmpIds.length}명 팀에 추가` : "+ 팀에 추가"}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* 직원 일괄 배정 모달 — 전체 직원 목록을 체크박스로 보여주고, 체크된 직원을
              이 팀 멤버십에 한 번에 추가한다. 이미 소속된 직원은 체크 표시만 하고
              비활성화해서(해제 불가) 다른 팀 소속 여부나 기존 역할을 건드리지 않는다 ── */}
          {bulkAssignIdx === memberOpenIdx && (
            <div className="fixed inset-0 z-40 flex items-center justify-center px-4 pb-32"
              onClick={() => { setBulkAssignIdx(null); setBulkAssignIds([]); }}>
              <div className="bg-white w-full max-w-xs rounded-2xl shadow-2xl p-4 flex flex-col gap-3" onClick={e => e.stopPropagation()}>
                <h4 className="font-bold text-gray-900 text-sm">{t} — 직원 일괄 배정</h4>
                <p className="text-[11px] text-gray-400">전체 직원 중 이 팀에 추가할 직원을 체크하세요. 이미 소속된 직원은 변경되지 않습니다.</p>
                <div className="flex flex-col gap-1 max-h-60 overflow-y-auto border border-gray-200 rounded-lg p-1.5">
                  {[...members, ...nonMembers].sort(byName).map(u => {
                    const already = isMemberOf(u, t);
                    const checked = already || bulkAssignIds.includes(u.id);
                    return (
                      <button key={u.id} type="button" disabled={already}
                        onClick={() => setBulkAssignIds(prev => prev.includes(u.id) ? prev.filter(x => x !== u.id) : [...prev, u.id])}
                        className={`flex items-center gap-2 px-2 py-1.5 rounded-lg text-left text-sm transition-colors ${
                          already ? "cursor-default opacity-60" : checked ? "bg-amber-50" : "hover:bg-gray-50"
                        }`}>
                        <div className={`w-4 h-4 rounded border-2 shrink-0 flex items-center justify-center ${
                          checked ? "bg-amber-500 border-amber-500" : "border-gray-300"
                        }`}>
                          {checked && <span className="text-white text-[9px]">✓</span>}
                        </div>
                        <span className={checked && !already ? "font-bold text-amber-700" : "text-gray-700"}>
                          {u.name}{already ? " (이미 소속)" : ""}
                        </span>
                      </button>
                    );
                  })}
                </div>
                <div className="flex gap-2 pt-2 border-t border-gray-100">
                  <button onClick={() => { setBulkAssignIdx(null); setBulkAssignIds([]); }}
                    className="flex-1 py-2 rounded-lg text-xs font-bold text-gray-500 bg-gray-100">취소</button>
                  <button onClick={() => { if (bulkAssignIds.length) { addMembers(t, bulkAssignIds, "팀원"); } setBulkAssignIdx(null); setBulkAssignIds([]); }}
                    disabled={bulkAssignIds.length === 0}
                    className="flex-[2] py-2 rounded-lg text-xs font-bold text-white disabled:opacity-40"
                    style={{background:"linear-gradient(135deg,#d97706,#f59e0b)"}}>
                    {bulkAssignIds.length > 0 ? `${bulkAssignIds.length}명 일괄 배정` : "일괄 배정"}
                  </button>
                </div>
              </div>
            </div>
          )}
          </>
        );
      })()}
    </div>
  );
}
