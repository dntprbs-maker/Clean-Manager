import { eventDecision, calendarViewDecision } from '../../functions/lib/calendarAccess.js';
import { readScheduleCache, writeScheduleCache, mergeScheduleSnapshot, clearScheduleCache, applySavedEntity } from '../lib/scheduleCache';
import { seoulToday } from "../lib/dateTime";
import {
  useState, useContext, createContext, useCallback,
  useMemo, useRef, useEffect
} from "react";

import { httpsCallable } from "firebase/functions";
import { db, storage, functions, auth } from "../firebase";
import {
  collection, doc, setDoc, updateDoc, onSnapshot,
  query, where, getDocs, getDocsFromServer, getDocFromServer, deleteDoc, arrayUnion,
} from "firebase/firestore";
import { invalidateWidgetData, supportsWidgetSharing, beginWidgetRead, commitWidgetRead, cancelWidgetRead, optionalWidgetOperation } from "../lib/appAuth";
import { Capacitor } from '@capacitor/core';
import { calendarRange, calendarWindows, expandEventsInWindows, findEventSource, subscribeGroup } from "../lib/scopedData";
import { DataSyncBanner } from "../components/shared/DataSyncBanner";
import { ref as storageRef, uploadBytes, getDownloadURL } from "firebase/storage";
import { getPendingPhotosByReport, getAllPendingPhotos, deletePendingPhoto } from "../pendingUploads";

import { fmt, add, today } from "../lib/dateTime";
import { DEFAULT_CALS, REGULAR_CAL_ID, CALS } from "../lib/calendars";
import { expandRecurring, pickRepeatFields } from "../lib/repeat";
import { DEFAULT_TITLE_RULE, DEFAULT_TYPE_KEYWORDS } from "../lib/eventTextParser";
import { INIT_TEAMS, INIT_USERS } from "../lib/constants";
import { isSuperAdmin, myTeamNames } from "../lib/membership";

// ── Context ───────────────────────────────────────────────────
export const Ctx = createContext(null);
export const useC = () => useContext(Ctx);

export function Provider({ children, loginUser, onLogout }) {
  const companyRef = doc(db, "companies", loginUser.companyId);
  const [currentUser, setCurrentUser] = useState(loginUser);
  const [retryGeneration, setRetryGeneration] = useState(0);
  const syncCalendarRef = useRef(null);
  const syncCalendarNow = useCallback(() => syncCalendarRef.current?.(), []);
  const outboxKey = JSON.stringify(['calendar-outbox-v1', loginUser.companyId, auth.currentUser?.uid]);
  function getCalendarOutbox() {
    return JSON.parse(localStorage.getItem(outboxKey) || '[]');
  }

  async function uploadCalendarOutbox() {
    if (!navigator.locks) {
      if (getCalendarOutbox().length) throw Error('전송 대기 중인 일정을 처리할 수 없습니다.');
      return;
    }
    await navigator.locks.request(outboxKey, async () => {
      const rows = getCalendarOutbox();
      const accountId = auth.currentUser?.uid;
      while (rows.length) {
        if (!accountId || auth.currentUser?.uid !== accountId) throw Error('로그인이 변경되었습니다.');
        const row = rows[0];
        const { data } = await httpsCallable(functions, 'appWriteData')({
          kind: 'events', id: row.id, ...(row.value ? { value: row.value } : {}),
          merge: row.mode === 'update', remove: row.mode === 'delete',
          ...(row.expectedVersion ? { expectedVersion: row.expectedVersion } : {}),
        });
        rows.shift();
        const next = rows.find(item => item.id === row.id);
        if (next && data.version) next.expectedVersion = data.version;
        localStorage.setItem(outboxKey, JSON.stringify(rows));
        pendingWrites.current.events.set(row.id, ++pendingWrites.current.sequence);
        const now = new Date();
        const action = row.mode === 'delete' ? '삭제' : row.expectedVersion ? '수정' : '등록';
        await setDoc(doc(companyRef, 'activityLogs', row.logId), {
          time: now.toISOString(), date: fmt(now), user: loginUser.name || '관리자',
          action, detail: row.value?.title ? `일정을 동기화했습니다.` : '일정 변경을 동기화했습니다.',
        }).catch(error => console.warn('일정 변경 기록 저장 실패', error.code));

      }
    });
  }
  const pendingWrites=useRef({events:new Map(),reports:new Map(),sequence:0});
  const [nativeSharing, setNativeSharing] = useState(()=>Capacitor.isNativePlatform()?null:false);
  useEffect(()=>{let active=true;supportsWidgetSharing().then(value=>{if(active)setNativeSharing(value);});return()=>{active=false;};},[]);
  useEffect(() => { setCurrentUser(loginUser); }, [loginUser]);


  // Firestore 데이터
  const [events, setEvents] = useState([]);
  const [cals, setCals] = useState(DEFAULT_CALS); // 기본 캘린더 목록 (Firestore 로드 전 fallback)
  const [calsLoaded, setCalsLoaded] = useState(false); // 실제 Firestore cals 스냅샷을 한 번이라도 받았는지
  const [teams, setTeams] = useState(INIT_TEAMS);
  const [users, setUsers] = useState(INIT_USERS);
  const [activityLogs, setActivityLogs] = useState([]);
  const [notices, setNotices] = useState([]);
  const [links, setLinks] = useState([]);
  const [linkCategories, setLinkCategories] = useState(["업무", "지도", "연락처", "기타"]);
  const [titleRule, setTitleRule]       = useState(DEFAULT_TITLE_RULE);
  const [typeKeywords, setTypeKeywords] = useState(DEFAULT_TYPE_KEYWORDS);
  const [reports, setReports] = useState([]);
  const [companyDoc, setCompanyDoc] = useState({}); // 회사 문서 자체 (요금제/기능 플래그 등)
  const [sites, setSites] = useState([]); // 정기청소 현장
  const [assignments, setAssignments] = useState([]); // 정기청소 배정(직원×현장×요일×일급)
  const [attendance, setAttendanceList] = useState([]); // 정기청소 출근확인
  const [extraPayments, setExtraPayments] = useState([]); // 정기청소 추가지급
  const [monthlySettlements, setMonthlySettlements] = useState([]); // 정기청소 월정산
  const [transactions, setTransactions] = useState([]); // 통합 수입·지출 내역 (MVP, 세금/부가세 계산 없음)

  const [kstToday,setKstToday]=useState(seoulToday);
  useEffect(()=>{const tick=()=>setKstToday(seoulToday());const timer=setInterval(tick,30000);document.addEventListener("visibilitychange",tick);return()=>{clearInterval(timer);document.removeEventListener("visibilitychange",tick);};},[]);
  const [dataStates, setDataStates] = useState({});

  // 모듈 전역 CALS 미러를 항상 최신 cals로 유지 (calById/CALS.find 호출부가 전부 이걸 본다)
  useEffect(() => { CALS.splice(0, CALS.length, ...cals); }, [cals]);

  useEffect(() => {
    const listen = (name, target, receive) => {
      setDataStates(prev=>({...prev,[name]:{ready:false,cached:true,error:null}}));
      return onSnapshot(target,{includeMetadataChanges:true},snap=>{
        receive(snap);
        setDataStates(prev=>({...prev,[name]:{ready:!snap.metadata.fromCache&&!snap.metadata.hasPendingWrites,cached:snap.metadata.fromCache,error:null}}));
      },err=>{setDataStates(prev=>({...prev,[name]:{ready:false,cached:false,error:err.code}}));if(["permission-denied","unauthenticated"].includes(err.code))onLogout();});
    };
    const unsubCompanyDoc = listen("CompanyDoc", companyRef, snap => {
      if (snap.exists()) setCompanyDoc(snap.data());
    });
    const unsubUsers = listen("Users", collection(companyRef, "profiles"), snap => {
      setUsers(snap.docs.filter(d => d.data().status !== "deleted").map(d => ({ ...d.data(), id: d.id })));
    });
    // 팀 목록 + 링크 카테고리는 단일 설정 문서(meta/config)에 배열로 저장 (순서 보존)
    const unsubConfig = listen("Config", doc(companyRef, "meta", "config"), snap => {
      const data = snap.data();
      if (data?.teams)          setTeams(data.teams);
      if (data?.linkCategories) setLinkCategories(data.linkCategories);
      if (data?.titleRule)      setTitleRule(data.titleRule);
      if (data?.typeKeywords)   setTypeKeywords(data.typeKeywords);
    });
    const unsubNotices = listen("Notices", collection(companyRef, "notices"), snap => {
      // 최신순 정렬 (date 내림차순)
      setNotices(snap.docs.map(d => ({ ...d.data(), id: d.id }))
        .sort((a,b) => (b.date||"").localeCompare(a.date||"")));
    });
    // activityLogs/links는 각자 전용 화면(활동 로그/외부 링크)에서만 쓰여서 지연 로딩 useEffect로 뺌 — 아래 currentScreen 선언부 뒤 참고
    const unsubCals = !isSuperAdmin(loginUser) ? (()=>{}) : listen("Cals", collection(companyRef, "cals"), snap => {
      setCals(snap.docs.filter(d => d.data().status !== "deleted").map(d => ({ ...d.data(), id: d.id })));
      setCalsLoaded(true);
    });
    const unsubSites = listen("Sites", collection(companyRef, "sites"), snap => {
      setSites(snap.docs.filter(d => d.data().status !== "deleted").map(d => ({ ...d.data(), id: d.id })));
    });
    const unsubAssignments = listen("Assignments", collection(companyRef, "assignments"), snap => {
      setAssignments(snap.docs.map(d => ({ ...d.data(), id: d.id })));
    });
    // extraPayments/monthlySettlements는 정산 화면에서만 쓰여서 지연 로딩 useEffect로 뺌 — 아래 currentScreen 선언부 뒤 참고

    return () => {
      unsubUsers(); unsubConfig(); unsubNotices(); unsubCals(); unsubCompanyDoc(); unsubSites(); unsubAssignments();
    };
  }, [loginUser.companyId]);

  function publishSavedEntity(kind,id,patch,remove,version) {
    if(!['events','reports'].includes(kind))return;
    pendingWrites.current[kind].set(id,++pendingWrites.current.sequence);
    const update=rows=>applySavedEntity(rows,id,patch,remove,version);
    if(kind==='events')setEvents(update);
    else {setServerReportRows(update);setReportRelated(update);}
    setRetryGeneration(n=>n+1);
  }

  async function writeEntity(kind,id,value,mode='set') {
    const clean=value?Object.fromEntries(Object.entries(value).filter(([k])=>!k.startsWith('_'))):undefined;
    if(!isSuperAdmin(loginUser) && ['events','reports'].includes(kind)) {
      const expectedVersion=kind==='events'?(value?.__readVersion||events.find(e=>e.id===id)?.__readVersion):undefined;
      const {data}=await httpsCallable(functions,'appWriteData')({kind,id,...(clean?{value:clean}:{}),merge:mode==='update',remove:mode==='delete',...(expectedVersion?{expectedVersion}:{})});
      if(kind==='events') await invalidateWidgetData();
      publishSavedEntity(kind,id,clean,mode==='delete',data.version);
      return data;
    }
    const target=doc(companyRef,kind,id);
    let result;
    if(mode==='delete')result=await deleteDoc(target);
    else if(mode==='update')result=await updateDoc(target,clean);
    else result=await setDoc(target,clean);
    if(kind==='events') await invalidateWidgetData();
    publishSavedEntity(kind,id,clean,mode==='delete');
    return result;
  }

  // ── 공지 CRUD (Firestore 영속) ──
  const addNotice = useCallback(n => {
    const ref = doc(collection(companyRef, "notices"));
    setDoc(ref, { ...n, id: ref.id });
  }, [companyRef]);
  const deleteNotice = useCallback(id => {
    deleteDoc(doc(companyRef, "notices", id));
  }, [companyRef]);

  // ── 링크 CRUD (Firestore 영속, order 필드로 순서 유지) ──
  const addLink = useCallback(l => {
    const ref = doc(collection(companyRef, "links"));
    setDoc(ref, { ...l, id: ref.id, order: links.length });
  }, [companyRef, links.length]);
  const deleteLink = useCallback(id => {
    deleteDoc(doc(companyRef, "links", id));
  }, [companyRef]);
  // 순서 변경: 새 배열을 받아 order를 다시 매겨 전부 저장
  const persistLinkOrder = useCallback(arr => {
    arr.forEach((l, i) => setDoc(doc(companyRef, "links", l.id), { ...l, order: i }, { merge: true }));
  }, [companyRef]);
  const updateLink = useCallback(l => {
    setDoc(doc(companyRef, "links", l.id), l, { merge: true });
  }, [companyRef]);

  // ── 팀 목록 / 링크 카테고리 (meta/config 단일 문서) ──
  const saveTeams = useCallback(arr => {
    setTeams(arr); // 즉시 반영 (스냅샷이 확정)
    setDoc(doc(companyRef, "meta", "config"), { teams: arr }, { merge: true });
  }, [companyRef]);
  const saveLinkCategories = useCallback(arr => {
    setLinkCategories(arr);
    setDoc(doc(companyRef, "meta", "config"), { linkCategories: arr }, { merge: true });
  }, [companyRef]);
  const saveTitleRule = useCallback((rule, keywords) => {
    setTitleRule(rule);
    if (keywords !== undefined) setTypeKeywords(keywords);
    setDoc(doc(companyRef, "meta", "config"), {
      titleRule: rule,
      ...(keywords !== undefined ? { typeKeywords: keywords } : {}),
    }, { merge: true });
  }, [companyRef]);

  // ── 완료 보고 저장 (Firestore) ──
  // 저장 성공/실패를 호출부에서 확인할 수 있도록 Promise를 그대로 반환(await 가능)
  const addReport = useCallback(async r => {
    const ref = doc(collection(companyRef, "reports"));
    await writeEntity("reports",ref.id,{...r,id:ref.id});
    return ref.id;
  }, [companyRef]);

  const updateReport = useCallback((id, patch) => {
    return writeEntity("reports",id,patch,"update");
  }, [companyRef]);

  // 일정 추가/수정 모달(EventModal)의 "저장 안 한 변경 확인" 닫기 함수(tryClose)를 담는 ref.
  // 안드로이드 뒤로가기(App.jsx backLayers)가 X버튼과 똑같이 이 함수를 거쳐 닫게 하기 위함.
  const eventModalGuardRef = useRef(null);

  // ── 현장 사진 백그라운드 업로드 (IndexedDB 대기열 기반) ──
  // 사진은 먼저 pendingUploads(IndexedDB)에 저장해두고 여기서 하나씩 실제 업로드한다.
  // 화면이 닫히거나 탭이 강제 종료돼도 큐는 브라우저에 남아있으므로,
  // 앱을 다시 열면(로그인 세션 시작 시 useEffect) 못 끝낸 사진을 이어서 올린다.
  const inFlightUploadsRef = useRef(new Set());
  const processPendingUploads = useCallback(async (reportId) => {
    if (inFlightUploadsRef.current.has(reportId)) return;
    inFlightUploadsRef.current.add(reportId);
    try {
      const pending = await getPendingPhotosByReport(reportId);
      for (const item of pending) {
        try {
          const path = `companies/${loginUser.companyId}/reports/${item.eventId || "misc"}/${item.tag}/${item.createdAt}_${item.name}`;
          const sRef = storageRef(storage, path);
          await uploadBytes(sRef, item.blob);
          const url = await getDownloadURL(sRef);
          if(!isSuperAdmin(loginUser)) {
            await httpsCallable(functions,'appWriteData')({kind:'reports',id:reportId,arrayUnionFields:{[`${item.tag}Photos`]:[{name:item.name,url}]}});
            setRetryGeneration(n=>n+1);
          } else await updateReport(reportId, { [`${item.tag}Photos`]: arrayUnion({ name: item.name, url }) });
          await deletePendingPhoto(item.id);
        } catch (e) {
          console.error("[사진 업로드 대기열] 실패, 다음에 다시 시도:", item.name, e);
          // 이 항목은 큐에 남겨두고 다음 기회(다음 앱 실행)에 다시 시도
        }
      }
    } catch { /* IndexedDB 미지원 등은 무시 — 이 경우 사진은 화면에 켜져있는 동안만 업로드됨 */ }
    finally { inFlightUploadsRef.current.delete(reportId); }
  }, [loginUser.companyId, updateReport]);

  // 로그인 직후 한 번: 이전 세션에서 못 끝낸 업로드가 있으면 이어서 처리
  useEffect(() => {
    (async () => {
      try {
        const all = await getAllPendingPhotos();
        const reportIds = [...new Set(all.map(p => p.reportId))];
        reportIds.forEach(id => processPendingUploads(id));
      } catch { /* IndexedDB 미지원 등은 무시 */ }
    })();
  }, [processPendingUploads]);

  const addLog = useCallback((action, detail) => {
    const newLogRef = doc(collection(companyRef, "activityLogs"));
    const now = new Date();
    setDoc(newLogRef, {
      time: now.toISOString(),
      date: fmt(now),
      user: loginUser?.name || "관리자",
      action,
      detail,
    });
  }, [loginUser, companyRef]);

  // ── 정기청소 현장 CRUD (Firestore 영속) ──
  const addSite = useCallback(s => {
    const ref = doc(collection(companyRef, "sites"));
    setDoc(ref, { ...s, id: ref.id });
    addLog("등록", `'${s.name}' 현장을 등록했습니다.`);
  }, [companyRef, addLog]);
  const updateSite = useCallback(s => {
    setDoc(doc(companyRef, "sites", s.id), s, { merge: true });
    addLog("수정", `'${s.name}' 현장 정보를 수정했습니다.`);
  }, [companyRef, addLog]);
  const deleteSite = useCallback(async id => {
    const target = sites.find(s => s.id === id);
    // 현장만 지우고 배정을 안 지우면, 배정에 연결된 캘린더 반복일정이 종료일 없이 계속
    // 미래로 생성돼 캘린더에서 안 사라지는 버그가 있었음(호출부 UI가 배정을 먼저 지워주는 걸
    // 전제로 했었는데, 상태 동기화 타이밍에 따라 누락될 수 있어 여기서 직접 최신 상태를
    // Firestore에서 다시 조회해 확실하게 정리한다).
    const assignSnap = await getDocs(query(collection(companyRef, "assignments"), where("siteId", "==", id)));
    const yesterday = add(seoulToday(), -1);
    await Promise.all(assignSnap.docs.map(async d => {
      const a = d.data();
      if (a.eventId) await writeEntity("events",a.eventId,{repeatUntil:yesterday},"update");
      await deleteDoc(d.ref);
    }));
    await deleteDoc(doc(companyRef, "sites", id));
    await invalidateWidgetData();
    if (target) addLog("삭제", `'${target.name}' 현장을 삭제했습니다.`);
  }, [companyRef, sites, addLog]);

  // ── 정기청소 배정 → 캘린더 동기화 (배정 1건 = 캘린더 반복일정 1건) ──
  // 배정마다 반복 규칙이 다를 수 있어(요일별/매월 몇째주 등) 예전처럼 현장 하나에 합치지 않고 배정 단위로 관리.
  // 반복 규칙이나 현장이 바뀌면 과거 일정은 그대로 두고 오늘부터 새 시리즈로 분리한다(기존 반복일정 수정 시
  // "이후 전체만 수정"하는 방식과 동일한 원리 — updateEventScoped의 following 분기 참고).
  const syncAssignmentCalendar = useCallback(async (assignment, prevAssignment, sitesList) => {
    const site = sitesList.find(s => s.id === assignment.siteId);
    if (!site) return;
    const sameRule = prevAssignment
      && prevAssignment.siteId === assignment.siteId
      && pickRepeatFields(prevAssignment) === pickRepeatFields(assignment);
    if (sameRule) return;

    const todayStr = seoulToday();
    const yesterday = add(todayStr, -1);

    if (prevAssignment?.eventId) {
      await writeEntity("events",prevAssignment.eventId,{repeatUntil:yesterday},"update");
    }

    // "정기청소" 담당팀 캘린더는 팀 관리와 무관하게 이 기능 전용으로 고정 id로 자동 생성/재사용.
    // (특정 팀 이름에 의존하면 회사마다 팀 구성이 달라 매칭이 깨짐 — 배정만 있으면 바로 동작하도록 분리)
    let regularCal = cals.find(c => c.id === REGULAR_CAL_ID);
    if (!regularCal) {
      regularCal = { id: REGULAR_CAL_ID, label: "정기청소", name: "정기청소", color: "#16a34a", checked: true, isField: true };
      await setDoc(doc(companyRef, "cals", REGULAR_CAL_ID), regularCal);
      setCals(prev => prev.some(c => c.id === REGULAR_CAL_ID) ? prev : [...prev, regularCal]);
    }
    const newRef = doc(collection(companyRef, "events"));
    await writeEntity("events",newRef.id,{
      title: `${site.name} 정기청소`,
      start: todayStr, end: todayStr, allDay: true,
      repeat: assignment.repeat, repeatInterval: assignment.repeatInterval || 1,
      repeatWeekdays: assignment.repeatWeekdays || [],
      repeatMonthlyType: assignment.repeatMonthlyType || null,
      repeatMonthlyDay: assignment.repeatMonthlyDay || null,
      repeatMonthlyOrdinal: assignment.repeatMonthlyOrdinal || null,
      repeatMonthlyWeekday: assignment.repeatMonthlyWeekday ?? null,
      repeatYearlyType: assignment.repeatYearlyType || null,
      repeatYearlyMonth: assignment.repeatYearlyMonth || null,
      repeatYearlyDay: assignment.repeatYearlyDay || null,
      repeatYearlyOrdinal: assignment.repeatYearlyOrdinal || null,
      repeatYearlyWeekday: assignment.repeatYearlyWeekday ?? null,
      repeatUntil: assignment.repeatUntil || "",
      calId: regularCal.id,
      place: site.address || "",
      description: "",
      source: "regular", siteId: assignment.siteId, assignmentId: assignment.id,
    });
    await setDoc(doc(companyRef, "assignments", assignment.id), { eventId: newRef.id, start: todayStr }, { merge: true });
    await invalidateWidgetData();
  }, [companyRef, cals]);

  // ── 정기청소 배정 CRUD (Firestore 영속) ──
  const addAssignment = useCallback(async a => {
    const ref = doc(collection(companyRef, "assignments"));
    const newAssignment = { ...a, id: ref.id, start: seoulToday() };
    await setDoc(ref, newAssignment);
    const emp = users.find(u => u.id === a.employeeId);
    const site = sites.find(s => s.id === a.siteId);
    addLog("등록", `${emp?.name || "직원"} - ${site?.name || "현장"} 배정을 등록했습니다.`);
    await syncAssignmentCalendar(newAssignment, null, sites);
    await invalidateWidgetData();
  }, [companyRef, sites, users, addLog, syncAssignmentCalendar]);

  const updateAssignment = useCallback(async a => {
    const prev = assignments.find(x => x.id === a.id);
    await setDoc(doc(companyRef, "assignments", a.id), a, { merge: true });
    const emp = users.find(u => u.id === a.employeeId);
    const site = sites.find(s => s.id === a.siteId);
    addLog("수정", `${emp?.name || "직원"} - ${site?.name || "현장"} 배정을 수정했습니다.`);
    await syncAssignmentCalendar(a, prev, sites);
    await invalidateWidgetData();
  }, [companyRef, assignments, sites, users, addLog, syncAssignmentCalendar]);

  const deleteAssignment = useCallback(async id => {
    const target = assignments.find(x => x.id === id);
    await deleteDoc(doc(companyRef, "assignments", id));
    if (target) {
      const emp = users.find(u => u.id === target.employeeId);
      const site = sites.find(s => s.id === target.siteId);
      addLog("삭제", `${emp?.name || "직원"} - ${site?.name || "현장"} 배정을 삭제했습니다.`);
      if (target.eventId) {
        await writeEntity("events",target.eventId,{repeatUntil:add(seoulToday(),-1)},"update");
      }
    }
    await invalidateWidgetData();
  }, [companyRef, assignments, sites, users, addLog]);

  // ── 정기청소 출근확인 (Firestore 영속) ──
  // date+employeeId+siteId 조합을 문서 id로 고정해 항상 upsert(있으면 갱신, 없으면 생성).
  const setAttendanceCheck = useCallback((date, employeeId, siteId, confirmed, confirmedBy) => {
    const id = `${date}_${employeeId}_${siteId}`;
    setDoc(doc(companyRef, "attendance", id), { date, employeeId, siteId, confirmed, confirmedBy }, { merge: true });
  }, [companyRef]);

  // ── 정기청소 추가지급 CRUD ──
  const addExtraPayment = useCallback(p => {
    const ref = doc(collection(companyRef, "extraPayments"));
    setDoc(ref, { ...p, id: ref.id });
  }, [companyRef]);
  const deleteExtraPayment = useCallback(id => {
    deleteDoc(doc(companyRef, "extraPayments", id));
  }, [companyRef]);

  // ── 정기청소 직원 일 보조금(dailyAllowance) — users 문서에 필드로 저장 ──
  const setEmployeeAllowance = useCallback((employeeId, dailyAllowance) => {
    updateDoc(doc(companyRef, "users", employeeId), { dailyAllowance }).catch(() => {});
  }, [companyRef]);

  // ── 정기청소 월정산 확정 — employeeId+yearMonth를 문서id로 고정해 upsert ──
  // breakdown(일급/주급/월급/보조금/추가지급 구성내역)을 같이 저장해 직원용 "내 급여"
  // 명세에서 확정 당시 계산 근거를 보여준다 (레거시 문서는 breakdown 없이 finalAmount만 있음)
  const confirmSettlement = useCallback(async (employeeId, yearMonth, finalAmount, breakdown = null) => {
    if(!Object.values(dataStates).every(s=>s.ready) || !Object.keys(dataStates).length) throw Error("서버 자료 확인이 끝난 뒤 확정해주세요.");
    const existing = monthlySettlements.find(s=>s.employeeId===employeeId && s.yearMonth===yearMonth);
    const {data} = await httpsCallable(functions,"confirmMonthlySettlement")({employeeId,yearMonth,finalAmount,breakdown,expectedConfirmedAt:existing?.confirmedAt||null});
    return data;
  }, [dataStates,monthlySettlements]);

  const addEvent = useCallback(ev => {
    const { _id, ...evData } = ev;
    const evRef = _id ? doc(companyRef, "events", _id) : doc(collection(companyRef, "events"));
    addLog("등록", `일정을 등록했습니다.`);
    return writeEntity("events",evRef.id,evData);
  }, [addLog, companyRef]);

  const updateEvent = useCallback(ev => {
    const { exceptions, detachedFrom, ...fields } = ev;
    const saved=writeEntity("events",ev.id,fields,"update");
    addLog("수정", `일정을 수정했습니다.`);
    return saved;
  }, [addLog, companyRef, events]);

  const deleteEvent = useCallback(id => {
    const target = events.find(e => e.id === id);
    const saved=writeEntity("events",id,null,"delete");
    if (target) addLog("삭제", `일정을 삭제했습니다.`);
    return saved;
  }, [events, addLog, companyRef]);

  // 팀장 코멘트 — 일정 본문은 못 건드리고 이 코멘트만 남기고 지울 수 있음
  const updateLeaderComment = useCallback((eventId, comment, authorName) => {
    const target = events.find(e => e.id === eventId);
    const saved=writeEntity("events",eventId,{
      leaderComment: comment,
      leaderCommentBy: comment ? authorName : null,
      leaderCommentAt: comment ? new Date().toISOString() : null,
    },"update");
    if (target) addLog(comment ? "코멘트" : "삭제", `일정에 팀장 코멘트를 ${comment ? "남겼습니다" : "삭제했습니다"}.`);
    return saved;
  }, [events, addLog, companyRef]);

  // 반복일정 수정 — scope: "instance"(이 일정만) | "following"(이후 전체) | "all"(전체)
  // clickedEv 는 캘린더에 실제로 표시된(펼쳐진) 인스턴스 — .id=원본 시리즈 id, .start=이 회차 날짜
  const updateEventScoped = useCallback(async (clickedEv, scope, patch) => {
    const seriesId = clickedEv.id;
    if (!clickedEv._recurring || scope === "all") {
      return updateEvent({ ...patch, id: seriesId });
    }
    const dateStr = clickedEv._origDate || clickedEv.start;
    const original = events.find(e => e.id === seriesId);
    if (!original) return;

    if (scope === "instance") {
      const editableFields = [
        "title", "description", "start", "end", "startTime", "endTime", "allDay", "calId", "place",
        "url", "contact", "photos", "reminderModes", "finance", "completed", "status", "team",
      ];
      const value = Object.fromEntries(editableFields
        .filter(key => patch[key] !== undefined).map(key => [key, patch[key]]));
      const { data } = await httpsCallable(functions, "appWriteData")({
        kind: "events", id: seriesId, detachOccurrenceDate: dateStr, value,
        ...(original.__readVersion ? { expectedVersion: original.__readVersion } : {}),
      });
      publishSavedEntity("events", seriesId, { [`exceptions.${dateStr}`]: { _deleted: true, _detached: true } }, false, data.sourceVersion);
      publishSavedEntity("events", data.id, { ...value, repeat: "none" }, false, data.version);
      await invalidateWidgetData();
      addLog("수정", `반복일정 중 ${dateStr} 회차를 단건 일정으로 분리했습니다.`);
    }

    if (scope === "following") {
      if (dateStr <= original.start) return updateEvent({ ...patch, id: seriesId });
      const saved=writeEntity("events",seriesId,{ repeatUntil: add(dateStr, -1) },"update");
      const { id, _recurring, _hasException, _origDate, ...rest } = patch;
      const exceptions = Object.fromEntries(Object.entries(original.exceptions || {}).filter(([date]) => date >= dateStr));
      return saved.then(()=>addEvent({ ...rest, exceptions, start: dateStr, repeatUntil: original.repeatUntil || "" }));
    }
  }, [events, addLog, companyRef, updateEvent, addEvent]);

  // 반복일정 삭제 — scope: "instance" | "following" | "all"
  const deleteEventScoped = useCallback((clickedEv, scope) => {
    const seriesId = clickedEv.id;
    if (!clickedEv._recurring || scope === "all") return deleteEvent(seriesId);
    const dateStr = clickedEv._origDate || clickedEv.start;
    const original = events.find(e => e.id === seriesId);
    if (!original) return;

    if (scope === "instance") {
      return writeEntity("events",seriesId,{ [`exceptions.${dateStr}`]: { _deleted: true } },"update").then(()=>addLog("삭제", `반복일정 중 ${dateStr} 1회만 삭제했습니다.`));
    }

    if (scope === "following") {
      if (dateStr <= original.start) return deleteEvent(seriesId);
      return writeEntity("events",seriesId,{ repeatUntil: add(dateStr, -1) },"update").then(()=>addLog("삭제", `반복일정을 ${dateStr} 이후 모두 삭제했습니다.`));
    }
  }, [events, addLog, companyRef, deleteEvent]);

  const toggleCal = useCallback(id => {
    const target = cals.find(c => c.id === id);
    if(target) {
      const nextCals = cals.map(c=>c.id===id?{...c,checked:!c.checked}:c);
      setCals(nextCals);
      updateDoc(doc(companyRef,"cals",target.id),{checked:!target.checked}).then(invalidateWidgetData).catch(()=>{setCals(cals);});
    }
  }, [cals, companyRef]);

  const updateCal = useCallback(updated => {
    // 함수형 업데이트로 stale closure 방지, 새 cal이면 추가
    setCals(prev => {
      const exists = prev.some(c => c.id === updated.id);
      return exists
        ? prev.map(c => c.id === updated.id ? {...c, ...updated} : c)
        : [...prev, updated];
    });
    return setDoc(doc(companyRef, "cals", updated.id), updated, {merge:true}).then(invalidateWidgetData);
  }, [companyRef]);

  const refreshCalendars = useCallback(async () => {
    await Promise.allSettled([invalidateWidgetData(), syncCalendarRef.current?.(true)]);
  }, []);

  // UI 상태
  // copyFrom: 기존 일정을 복사해 새 일정으로 등록할 때의 원본 일정.
  // editId가 없으므로 저장은 addEvent(신규)로 흘러가고, 폼 초기값만 원본에서 가져온다.
  const [modal,setModal]       = useState({open:false,date:null,editId:null,scope:"all",instanceEv:null,copyFrom:null});
  const [reminderLink, setReminderLink] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const id = params.get("reminderEvent");
    const company = params.get("reminderCompany");
    const date = params.get("widgetDate");
    const original = params.get("reminderOriginal") || "";
    const validDate = value => {
      const time = Date.parse(`${value}T00:00:00Z`);
      return /^\d{4}-\d{2}-\d{2}$/.test(value || "") && Number.isFinite(time)
        && new Date(time).toISOString().slice(0, 10) === value;
    };
    if (!id || id.includes("/") || company !== loginUser.companyId
      || !validDate(date) || (original && !validDate(original))) return null;
    return { id, date, original };
  });
  const widgetDate = (() => {
  try {
    const raw = new URLSearchParams(window.location.search).get("widgetDate");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw || "")) return null;
    const d = new Date(raw + "T00:00:00");
    if (Number.isNaN(d.getTime())) return null;
    return { raw, d };
  } catch { return null; }
})();
const [current,setCurrent]   = useState(() => {
  const d = widgetDate?.d || new Date(seoulToday()+"T00:00:00");
  return new Date(d.getFullYear(), d.getMonth(), 1);
});
const [selDate,setSelDate]   = useState(() => widgetDate?.raw || seoulToday());
  const [detEv,setDetEv]       = useState(null);
  const [fieldReportEv, setFieldReportEv] = useState(null);
  const [drawer,setDrawer]     = useState(false);
  const [searchOpen,setSearchOpen] = useState(false);
  const [searchQuery,setSearchQuery] = useState("");
  const [sheetMode,setSheetMode] = useState(1);
  const [currentScreen, setCurrentScreen] = useState("calendar");
  const [empModal, setEmpModal] = useState({ open: false, editId: null });
  const [companySettingsModal, setCompanySettingsModal] = useState(false);
  const [notificationSettingsModal, setNotificationSettingsModal] = useState(false);
  const [siteModal, setSiteModal] = useState({ open: false, editId: null });
  const [assignmentModal, setAssignmentModal] = useState({ open: false, editId: null, presetSiteId: null });
  const [extraPaymentModal, setExtraPaymentModal] = useState({ open: false, employeeId: null });
  const [siteDetailId, setSiteDetailId] = useState(null);
  const [extraCalFilterModal, setExtraCalFilterModal] = useState(false);
  const [financeModal, setFinanceModal] = useState({ open: false, editId: null });

  const [calendarDay, setCalendarDay] = useState(null);
  const [financeMonth,setFinanceMonth]=useState(seoulToday().slice(0,7));
  const [financeMonths,setFinanceMonths]=useState([]);
  const [settlementMonth, setSettlementMonth] = useState(seoulToday().slice(0,7));
  const [reportPageSize, setReportPageSize] = useState(20);
  const [logPageSize, setLogPageSize] = useState(20);
  const [reportFilterActive, setReportFilterActive] = useState(false);
  const [logFilterActive, setLogFilterActive] = useState(false);
  const [reportRows, setReportRows] = useState([]);
  const [reportRelated, setReportRelated] = useState([]);
  const [reportFacets, setReportFacets] = useState([]);
  const facetAudit = useRef({});
  const [reportLegacyMode,setReportLegacyMode] = useState(false);
  const [logFacets, setLogFacets] = useState([]);
  const [reportHasMore, setReportHasMore] = useState(false);
  const [logHasMore, setLogHasMore] = useState(false);
  const range = calendarRange(current, selDate, calendarDay);
  // Dates already covered by the same window share the same subscriptions.
  const windowKey = JSON.stringify(calendarWindows(current,selDate,calendarDay));
  const cachedWindows = useMemo(() => JSON.parse(windowKey), [windowKey]);
  const windows = cachedWindows;
  const fullEvents = searchOpen || currentScreen === "dashboard";
  // The native app and widget consume one server-authorized event snapshot.
  // Browser and Android both persist the authorized response locally.
  const serverRead = true;
  const principalKey = JSON.stringify([currentUser.uid,currentUser.role,currentUser.team,currentUser.memberships]);
  const [serverReportRows,setServerReportRows]=useState([]);
  const [serverConfirmedAt,setServerConfirmedAt]=useState(null);
  const pinnedIds = [...new Set([detEv?.id, fieldReportEv?.id, modal.editId, modal.instanceEv?.id, modal.copyFrom?.id, reminderLink?.id].filter(Boolean))].sort().join('|');
  const group = (name, specs, receive) => subscribeGroup(loginUser.companyId,
    specs.map(s => ({ db, ...s })), receive,
    state => setDataStates(prev => ({ ...prev, [name]: state })));

  useEffect(() => {
    if(serverRead || nativeSharing===null) return;
    const specs = fullEvents ? [{collection:"events"}] : [
      // Union preserves missing end (=start), long events that started before
      // the range, and moved recurring exceptions without a data migration.
      ...windows.flatMap(window=>[
        {collection:"events",where:[["start",">=",window.from],["start","<=",window.to]]},
        {collection:"events",where:[["end",">=",window.from],["start","<=",window.to]]},
      ]),
      {collection:"events",where:[["repeat","in",["daily","weekly","monthly","yearly"]]]},
    ];
    pinnedIds.split('|').filter(Boolean).forEach(id => specs.push({collection:"events",id}));
    return group('events', specs, rows => setEvents(rows.filter(e => e.status !== "deleted")));
  }, [loginUser.companyId, fullEvents, windows, pinnedIds, retryGeneration,serverRead,principalKey,nativeSharing]);

  useEffect(()=>{
    if(!serverRead || nativeSharing===null)return;
    let active=true,inFlight=false,queued=false,queuedForce=false,hasSnapshot=false,verified=false;
    let knownRevision=null,scopeKey=null,snapshotData=null;
    const cacheKey=JSON.stringify(["calendar-v2",auth.currentUser?.uid,loginUser.companyId,principalKey,fullEvents||currentScreen==='report_history',windows,pinnedIds]);
    const apply=data=>{const rows=[...(data.events||[]),...(data.instances||[])];setEvents(getCalendarOutbox().reduce((list,row)=>applySavedEntity(list,row.id,row.value,row.mode==='delete'),rows));setCals(data.cals||[]);setCalsLoaded(true);setReportRelated(data.reports||[]);setServerReportRows(data.reports||[]);};
    setServerConfirmedAt(null);
    setDataStates(prev=>({...prev,events:{ready:false,cached:true,error:null},reportRelated:{ready:false,cached:true,error:null}}));
    const hydrated=readScheduleCache(cacheKey).then(cached=>{if(active&&cached?.data){snapshotData=cached.data;knownRevision=snapshotData.revision;scopeKey=snapshotData.scopeKey;hasSnapshot=true;if(!pendingWrites.current.events.size&&!pendingWrites.current.reports.size)apply(snapshotData);}});
    const revisionRef=doc(companyRef,'meta','readRevision');
    const handleError=err=>{if(active){setDataStates(prev=>({...prev,events:{ready:false,cached:false,error:err.code||'unavailable'},reportRelated:{ready:false,cached:false,error:err.code||'unavailable'}}));if(['functions/permission-denied','functions/unauthenticated','permission-denied','unauthenticated'].includes(err.code)){setEvents([]);setReports([]);setReportRows([]);setReportRelated([]);setDetEv(null);setFieldReportEv(null);clearScheduleCache();onLogout();}}};
    const load=async(force=false)=>{
      if(!active)return;
      if(inFlight){queued=true;queuedForce=queuedForce||force;return;}
      inFlight=true;
      await hydrated;
      if(!active){inFlight=false;return;}
      let widgetLease=null;
      setDataStates(prev=>({...prev,events:{ready:false,cached:hasSnapshot,error:null},reportRelated:{ready:false,cached:hasSnapshot,error:null}}));
      try {
        if (getCalendarOutbox().length) await uploadCalendarOutbox();
        if(nativeSharing) {
          // A small authoritative head check also detects changes whose push
          // notification never reached an otherwise fresh native cache.
          const head=await optionalWidgetOperation(getDocFromServer(revisionRef),1500);
          widgetLease=await beginWidgetRead(loginUser.companyId,head?.data()?.revision);
        }
        if(!active)return;
        const widgetRange=widgetLease?{from:widgetLease.from,to:widgetLease.to}:snapshotData?.sharedWidget?{from:snapshotData.sharedWidget.from,to:snapshotData.sharedWidget.to}:null;
        const sameWidget=JSON.stringify(widgetRange)===JSON.stringify(snapshotData?.sharedWidget?{from:snapshotData.sharedWidget.from,to:snapshotData.sharedWidget.to}:null);
        const conditional=!reminderLink&&hasSnapshot&&sameWidget&&scopeKey&&knownRevision!==null?{knownRevision,scopeKey,deltaVersion:1}:{};
        const refreshed={events:[...pendingWrites.current.events].slice(0,20),reports:[...pendingWrites.current.reports].slice(0,20)};
        const readRequest={full:fullEvents||currentScreen==='report_history',from:range.start,to:range.end,ranges:windows,eventIds:pinnedIds.split('|').filter(Boolean),...(widgetRange?{widgetRange}:{}),deltaVersion:1,...conditional,...(refreshed.events.length?{refreshEventIds:refreshed.events.map(([id])=>id)}:{}),...(refreshed.reports.length?{refreshReportIds:refreshed.reports.map(([id])=>id)}:{})};
        let {data}=await httpsCallable(functions,"appReadData")(readRequest);
        if(data.notModified&&(refreshed.events.length||refreshed.reports.length)){
          const fallback={...readRequest};delete fallback.knownRevision;delete fallback.scopeKey;
          ({data}=await httpsCallable(functions,"appReadData")(fallback));
        }
        if(!active)return;
        if(data.notModified) {
          if(!hasSnapshot||data.scopeKey!==scopeKey||data.revision!==knownRevision) throw Object.assign(new Error('Invalid scoped confirmation'),{code:'scope-mismatch'});
        } else {
          snapshotData=mergeScheduleSnapshot(snapshotData,data);
          apply(snapshotData);
          knownRevision=Number.isSafeInteger(data.revision)?data.revision:null;
          scopeKey=data.scopeKey||null;hasSnapshot=true;
        }
        for(const kind of ['events','reports'])for(const [id,sequence] of refreshed[kind])if(pendingWrites.current[kind].get(id)===sequence)pendingWrites.current[kind].delete(id);
        if(pendingWrites.current.events.size||pendingWrites.current.reports.size)queued=true;
        snapshotData=mergeScheduleSnapshot(snapshotData,{notModified:true,serverAt:data.serverAt});
        await writeScheduleCache(cacheKey,snapshotData);
        if(!active)return;
        verified=true;
        setServerConfirmedAt(data.serverAt);
        setDataStates(prev=>({...prev,events:{ready:true,cached:false,error:null},reportRelated:{ready:true,cached:false,error:null}}));
        if(widgetLease && snapshotData?.sharedWidget) await commitWidgetRead(widgetLease,{...snapshotData.sharedWidget,revision:knownRevision,serverAt:data.serverAt});
        if (active && reminderLink) {
          const { id, original, date } = reminderLink;
          const matches = [...(snapshotData.events || []), ...(snapshotData.instances || [])].filter(event => event.id === id);
          const occurrence = original
            ? matches.find(event => event.__occurrenceOnly && event._origDate === original && event.start === date)
              || expandRecurring(matches.filter(event => !event.__occurrenceOnly), { start: date, end: date })
                .find(event => event._origDate === original && event.start === date)
            : matches.find(event => !event.__occurrenceOnly && event.start === date);
          if (occurrence) setDetEv(occurrence);
          const url = new URL(window.location.href);
          for (const key of ["reminderEvent", "reminderCompany", "reminderOriginal", "widgetDate"]) url.searchParams.delete(key);
          window.history.replaceState(window.history.state, "", url);
          setReminderLink(null);
        }
      } catch(err) {handleError(err);}
      finally {await cancelWidgetRead(widgetLease);inFlight=false;if(active&&queued){const forceAgain=queuedForce;queued=false;queuedForce=false;load(forceAgain);}}
    };
    const observeRevision=snapshot=>{
      if(!active||snapshot.metadata.fromCache)return;
      const value=snapshot.data()?.revision;
      if(!verified||!hasSnapshot||!Number.isSafeInteger(value)||value!==knownRevision)load();
      else {
        setServerConfirmedAt(new Date().toISOString());
        setDataStates(prev=>({...prev,events:{ready:true,cached:false,error:null},reportRelated:{ready:true,cached:false,error:null}}));
      }
    };
    syncCalendarRef.current = load;
    load();
    const unsub=onSnapshot(revisionRef,{includeMetadataChanges:true},observeRevision,handleError);
    // Missed-notification fallback reads one revision document, never the
    // event/report collections when that revision is unchanged.
    const timer=setInterval(()=>{if(document.visibilityState==='visible')getDocFromServer(revisionRef).then(observeRevision).catch(handleError);},60000);
    const resume=()=>{if(document.visibilityState==='visible')load();};
    document.addEventListener('visibilitychange',resume);window.addEventListener('online',resume);
    return ()=>{active=false;syncCalendarRef.current=null;clearInterval(timer);unsub();document.removeEventListener('visibilitychange',resume);window.removeEventListener('online',resume);};
  },[serverRead,principalKey,loginUser.companyId,fullEvents,currentScreen,range.start,range.end,windows,pinnedIds,retryGeneration,nativeSharing,reminderLink]);
  useEffect(()=>{
    if(!serverRead)return;
    const rows=[...serverReportRows].sort((a,b)=>(b.date||'').localeCompare(a.date||'')||b.id.localeCompare(a.id));
    setReportFacets([...new Set(rows.map(r=>r.teamName).filter(Boolean))]);
    setReportHasMore(!reportFilterActive&&rows.length>reportPageSize);
    setReportRows(currentScreen==='report_history'?(reportFilterActive?rows:rows.slice(0,reportPageSize)):[]);
  },[serverRead,serverReportRows,currentScreen,reportPageSize,reportFilterActive]);

  const relatedIds = [...new Set((fullEvents?expandRecurring(events):expandEventsInWindows(events,windows)).map(e => e.id))].sort().join('|');
  useEffect(() => {
    if(serverRead) return;
    const ids = relatedIds.split('|').filter(Boolean), specs = [];
    for(let i=0;i<ids.length;i+=30) specs.push({collection:"reports",where:[["eventId","in",ids.slice(i,i+30)]]});
    return group('reportRelated', specs, setReportRelated);
  }, [loginUser.companyId, relatedIds, retryGeneration,serverRead,principalKey]);
  useEffect(() => {
    const map = new Map();
    [...reportRows,...reportRelated].forEach(r => map.set(r.id,r));
    setReports([...map.values()].sort((a,b)=>(b.date||"").localeCompare(a.date||"") || b.id.localeCompare(a.id)));
  },[reportRows,reportRelated]);

  useEffect(() => {
    if(serverRead || currentScreen !== 'report_history') { if(!serverRead)setReportRows([]); return; }
    // One full audit per company/session: complete facets and missing sort dates.
    let active = true;
    const auditKey=loginUser.companyId+':reports';
    if(facetAudit.current[auditKey]) {
      setReportFacets(facetAudit.current[auditKey].facets);
      setReportLegacyMode(facetAudit.current[auditKey].legacy);
    } else {
      setDataStates(prev=>({...prev,reportAudit:{ready:false,cached:true,error:null}}));
      getDocsFromServer(collection(companyRef,'reports')).then(snap=>{
        if(!active)return;
        const result={facets:[...new Set(snap.docs.map(d=>d.data().teamName).filter(Boolean))],legacy:snap.docs.some(d=>!d.data().date)};
        facetAudit.current[auditKey]=result;setReportFacets(result.facets);setReportLegacyMode(result.legacy);
        setDataStates(prev=>({...prev,reportAudit:{ready:true,cached:false,error:null}}));
      }).catch(err=>{if(active)setDataStates(prev=>({...prev,reportAudit:{ready:false,cached:false,error:err.code}}));});
    }
    const unsubscribe = group('reportList', [{collection:'reports', ...((reportFilterActive||reportLegacyMode) ? {} : {order:[['date','desc'],['__name__','desc']],limit:reportPageSize+1})}], rows => {
      setReportHasMore(!reportFilterActive && rows.length>reportPageSize);
      rows.sort((a,b)=>(b.date||'').localeCompare(a.date||'')||b.id.localeCompare(a.id));
      setReportRows(reportFilterActive ? rows : rows.slice(0,reportPageSize));
    });
    return () => { active=false; unsubscribe(); setDataStates(prev=>{const n={...prev};delete n.reportList;delete n.reportAudit;return n;}); };
  },[loginUser.companyId,currentScreen,reportPageSize,reportFilterActive,reportLegacyMode,retryGeneration,serverRead]);

  useEffect(() => {
    if(currentScreen !== 'activity_log') { setActivityLogs([]); return; }
    let active=true;
    getDocs(collection(companyRef,'activityLogs')).then(snap=>{if(active)setLogFacets([...new Set(snap.docs.map(d=>{const u=d.data().user;return typeof u==='string'?u:u?.name||'관리자';}))]);}).catch(()=>{});
    const unsubscribe=group('activityLogs',[{collection:'activityLogs',...(logFilterActive?{}:{order:[['time','desc'],['__name__','desc']],limit:logPageSize+1})}],rows=>{
      setLogHasMore(!logFilterActive&&rows.length>logPageSize);
      setActivityLogs(rows.sort((a,b)=>(b.time||'').localeCompare(a.time||'')||b.id.localeCompare(a.id)).slice(0,logFilterActive?undefined:logPageSize));
    });
    return ()=>{active=false;unsubscribe();setDataStates(prev=>{const n={...prev};delete n.activityLogs;return n;});};
  },[loginUser.companyId,currentScreen,logPageSize,logFilterActive,retryGeneration]);

  useEffect(() => {
    const unsubs=[];
    const watch=(name,specs,setter)=>unsubs.push(group(name,specs,setter));
    const regular=currentScreen.startsWith('reg_') || detEv?.source==='regular';
    if(currentScreen==='links') watch('links',[{collection:'links'}],rows=>setLinks(rows.sort((a,b)=>(a.order??0)-(b.order??0))));
    else setLinks([]);
    if(currentScreen==='reg_settlement') {
      watch('attendance',[{collection:'attendance',where:[['date','>=',settlementMonth+'-01'],['date','<=',settlementMonth+'-31']]}],setAttendanceList);
      watch('extraPayments',[{collection:'extraPayments',where:[['date','>=',settlementMonth+'-01'],['date','<=',settlementMonth+'-31']]}],setExtraPayments);
      watch('monthlySettlements',[{collection:'monthlySettlements',where:[['yearMonth','==',settlementMonth]]}],setMonthlySettlements);
    } else {
      setExtraPayments([]);
      const date=detEv?.source==='regular'?detEv.start:seoulToday();
      if(currentScreen==='reg_my') {
        watch('attendance',[{collection:'attendance',where:[['employeeId','==',loginUser.id||loginUser.uid]]}],setAttendanceList);
        watch('monthlySettlements',[{collection:'monthlySettlements',where:[['employeeId','==',loginUser.id||loginUser.uid]]}],setMonthlySettlements);
      } else {
        setMonthlySettlements([]);
        if(regular) watch('attendance',[{collection:'attendance',where:[['date','==',date]]}],setAttendanceList);
        else setAttendanceList([]);
      }
    }
    if(currentScreen==='finance') watch('transactions',[{collection:'transactions',where:[['date','>=',financeMonth+'-01'],['date','<=',financeMonth+'-31']]}],setTransactions);
    else setTransactions([]);
    return ()=>{unsubs.forEach(u=>u());setDataStates(prev=>Object.fromEntries(Object.entries(prev).filter(([k])=>!['links','attendance','extraPayments','monthlySettlements','transactions'].includes(k))));};
  },[loginUser.companyId,currentScreen,settlementMonth,financeMonth,kstToday,detEv?.source,detEv?.start,retryGeneration]);


  useEffect(()=>{
    if(currentScreen!=='finance')return;
    let active=true;
    const load=()=>getDocs(collection(companyRef,'transactions')).then(snap=>{if(active)setFinanceMonths([...new Set(snap.docs.map(d=>(d.data().date||'').slice(0,7)).filter(Boolean))]);}).catch(()=>{});
    load();const timer=setInterval(()=>{if(document.visibilityState==='visible')load();},60000);
    return ()=>{active=false;clearInterval(timer);};
  },[loginUser.companyId,currentScreen,financeModal.open]);

  // Pin by ID, then keep open details tied to the authoritative source.
  useEffect(()=>{
    if(!dataStates.events?.ready)return;
    const refresh=(selected,setSelected)=>{
      if(!selected)return;
      const source=findEventSource(events,selected);
      if(!source){setSelected(null);return;}
      let next=source;
      if(selected._recurring && !source.__occurrenceOnly){
        const key=selected._origDate||selected.start;
        const ex=source.exceptions?.[key];
        if(ex?._deleted){setSelected(null);return;}
        const target=ex?.start||key;
        next=expandRecurring([source],{start:target,end:ex?.end||target}).find(e=>e._origDate===key);
        if(!next){setSelected(null);return;}
      }
      if(JSON.stringify(next)!==JSON.stringify(selected))setSelected(next);
    };
    refresh(detEv,setDetEv);refresh(fieldReportEv,setFieldReportEv);
  },[events,dataStates.events?.ready,detEv,fieldReportEv]);

  // 로그인 세션(loginUser)은 로그인 시점에 localStorage에 캐시해둔 값이라,
  // 관리자가 직원관리에서 이름/팀/직급을 바꿔도 이미 로그인해있는 그 직원의
  // 화면에는(새로고침해도) 반영되지 않았음. users는 실시간(onSnapshot)이므로
  // 여기서 최신 값을 감지해 currentUser + localStorage 캐시를 같이 갱신해준다.
  // (관리자가 SideDrawer의 "다른 직원으로 보기" 테스트 전환 중일 땐 건드리지 않음)
  useEffect(() => {
    if (!loginUser?.uid || currentUser.uid !== loginUser.uid) return;
    const fresh = users.find(u => u.id === loginUser.uid);
    if (!fresh) return;
    const scalarFields = ["name", "phone", "team", "role"];
    // memberships는 배열이라 onSnapshot마다 참조가 새로 생겨 ===로 비교하면 무한 루프에
    // 빠질 수 있어, 값(JSON) 기준으로만 비교한다.
    const membershipsChanged = JSON.stringify(fresh.memberships || null) !== JSON.stringify(currentUser.memberships || null);
    if (scalarFields.every(k => fresh[k] === currentUser[k]) && !membershipsChanged) return;
    const updated = { ...currentUser, ...Object.fromEntries(scalarFields.map(k => [k, fresh[k]])), memberships: fresh.memberships };
    setCurrentUser(updated);
    try { localStorage.setItem("loginUser", JSON.stringify(updated)); } catch {}
  }, [users, loginUser?.uid, currentUser]);

  // 회사명/로고도 같은 문제 — localStorage에 로그인 시점 값(옛날엔 base64 통짜 로고)이
  // 박제돼 있어서, 회사 설정에서 바꿔도 다음 접속 때 Firestore 스냅샷이 오기 전까지
  // 계속 옛 로고가 보인다. companyDoc 스냅샷이 올 때마다 세션 캐시를 최신으로 맞춘다.
  useEffect(() => {
    if (!companyDoc?.name && !companyDoc?.logoUrl) return;
    if (companyDoc.name === currentUser.companyName && companyDoc.logoUrl === currentUser.companyLogoUrl) return;
    const updated = { ...currentUser, companyName: companyDoc.name, companyLogoUrl: companyDoc.logoUrl };
    setCurrentUser(updated);
    try { localStorage.setItem("loginUser", JSON.stringify(updated)); } catch {}
  }, [companyDoc, currentUser]);

  const openModal   = useCallback((date=null,editId=null,scope="all",instanceEv=null)=>setModal({open:true,date,editId,scope,instanceEv,copyFrom:null}),[]);
  // 일정 복사 — 원본 내용을 채운 "새 일정" 폼을 연다(editId 없음 → 저장 시 addEvent)
  const openCopyModal = useCallback((ev)=>setModal({open:true,date:null,editId:null,scope:"all",instanceEv:null,copyFrom:ev}),[]);
  const closeModal  = useCallback(()=>setModal({open:false,date:null,editId:null,scope:"all",instanceEv:null,copyFrom:null}),[]);

  const checkedIds     = useMemo(()=>new Set(cals.filter(c=>c.checked).map(c=>c.id)),[cals]);

  // 나만의 캘린더(개인 전용) — 본인 또는 최고관리자만 볼 수 있음.
  // currentUser.id는 SideDrawer의 "다른 직원으로 보기" 테스트 전환 시에만 있고,
  // 실제 로그인 사용자(loginUser)는 uid만 있으므로 둘 다 대비해 폴백함.
  const myUserId = currentUser.id || currentUser.uid;
  const isMine = useCallback(c => {
    const access = calendarViewDecision(c, { kind: isSuperAdmin(currentUser) ? 'admin' : 'staff', user: { ...currentUser, uid: currentUser.uid || myUserId } });
    return access !== null ? access : !c.personal || c.ownerId === myUserId || currentUser.role === "최고관리자";
  },
    [myUserId, currentUser]);
  const visibleCals = useMemo(() => cals.filter(isMine), [cals, isMine]);

  // 관리팀 전용 로컬(브라우저 한정) 필터 — 평소엔 내 팀 것만 보다가, 필요할 때만 다른 팀
  // 하나 또는 다른 직원 한 명의 정기청소 배정을 추가로 얹어 보고 싶을 때 씀. Firestore에
  // 저장하지 않아 다른 사람 화면에는 전혀 영향 없음(readNotices와 동일한 localStorage 패턴).
  const [extraCalFilter, setExtraCalFilterState] = useState(() => {
    try { return JSON.parse(localStorage.getItem(`extraCalFilter_${myUserId}`)) || null; } catch { return null; }
  });
  const setExtraCalFilter = useCallback((val) => {
    setExtraCalFilterState(val);
    try {
      if (val) localStorage.setItem(`extraCalFilter_${myUserId}`, JSON.stringify(val));
      else localStorage.removeItem(`extraCalFilter_${myUserId}`);
    } catch {}
  }, [myUserId]);

  // 나만의 캘린더는 사용자가 직접 만들 필요 없이 로그인 시 자동으로 하나씩 생성
  useEffect(() => {
    if (!calsLoaded || !myUserId) return;
    const exists = cals.some(c => c.personal && c.ownerId === myUserId);
    if (!exists) {
      updateCal({
        id: `personal_${myUserId}`,
        label: `${currentUser.name}의 캘린더`, name: `${currentUser.name}의 캘린더`,
        color: "#6366f1", checked: true, isField: true,
        personal: true, ownerId: myUserId,
      });
    }
  }, [calsLoaded, cals, myUserId, currentUser.name, updateCal]);

  // ── 통합 수입·지출 CRUD (MVP) — 세금/부가세/일반관리비 계산 없음, 단순 금액 기록만 ──
  const addTransaction = useCallback(t => {
    const ref = doc(collection(companyRef, "transactions"));
    return setDoc(ref, { ...t, id: ref.id, createdBy: myUserId, createdAt: new Date().toISOString() }).then(()=>setFinanceMonths(prev=>[...new Set([...prev,(t.date||"").slice(0,7)])]));
  }, [companyRef, myUserId]);
  const updateTransaction = useCallback((id, patch) => {
    return updateDoc(doc(companyRef, "transactions", id), patch);
  }, [companyRef]);
  const deleteTransaction = useCallback(id => {
    deleteDoc(doc(companyRef, "transactions", id));
  }, [companyRef]);

  const [myWorkOnly, setMyWorkOnly] = useState(false);
  useEffect(()=>setMyWorkOnly(false),[currentUser.uid]);
  const visibleEvents  = useMemo(()=>{
    // calId가 없거나 "unassigned"인 미배정 일정도 항상 표시
    const uid = currentUser.uid || myUserId;
    const directlyShared = e => e.workAccess?.workers?.includes(uid) || e.workAccess?.people?.includes(uid);
    const personalGrant = e => directlyShared(e) || Object.values(e.exceptions||{}).some(ex=>ex && directlyShared(ex));
    let evs = events.filter(e=>checkedIds.has(e.calId) || (!cals.some(c=>c.id===e.calId) && personalGrant(e)) || !e.calId || e.calId==="unassigned");
    // 다른 사람의 개인 캘린더 일정은 제외
    const hiddenPersonalIds = new Set(cals.filter(c => !isMine(c)).map(c => c.id));
    if (hiddenPersonalIds.size) evs = evs.filter(e => !hiddenPersonalIds.has(e.calId) || personalGrant(e));
    if (!isSuperAdmin(currentUser)) {
      // 소속된 모든 팀(멤버십)의 캘린더를 합쳐서 표시 — 한 사람이 여러 팀 소속이면 그 팀들 전부.
      const myTeams = myTeamNames(currentUser);
      // 정기청소는 팀 이름이 "정기청소"인 사람만 팀 매칭에 걸리므로, 그 외 팀 소속 직원은
      // 실제 배정이 있어도 여태 전부 안 보였음 — 팀 매칭과 별개로 본인 배정 건은 항상 통과.
      const myAssignmentIds = new Set(
        assignments.filter(a => a.employeeId === myUserId).map(a => a.id)
      );
      // 관리팀 전용 로컬 필터 — extraCalFilter가 있으면 그 팀/직원 것도 추가로 통과.
      const extraAllows = (e) => {
        if (!extraCalFilter) return false;
        if (extraCalFilter.type === "team") {
          return cals.find(c=>c.id===e.calId)?.label === extraCalFilter.label;
        }
        if (extraCalFilter.type === "employee") {
          return e.source === "regular" && assignments.find(a=>a.id===e.assignmentId)?.employeeId === extraCalFilter.employeeId;
        }
        return false;
      };
      // 소속 팀·배정·추가필터가 하나도 없으면(신규/미배정) 기존처럼 전체 표시.
      if (myTeams.length || myAssignmentIds.size || extraCalFilter) {
        const allowedCalIds = new Set(cals.filter(c => myTeams.includes(c.label)).map(c => c.id));
        evs = evs.filter(e =>
          personalGrant(e) || calendarViewDecision(cals.find(c=>c.id===e.calId), { kind:'staff',user:{...currentUser,uid:currentUser.uid || myUserId} }) === true ||
        allowedCalIds.has(e.calId) ||
          cals.find(c=>c.id===e.calId)?.personal ||
          (e.source === "regular" && myAssignmentIds.has(e.assignmentId)) ||
          extraAllows(e)
        );
      }
    }
    const expanded = (fullEvents ? expandRecurring(evs) : expandEventsInWindows(evs, windows))
      .filter(e=>isSuperAdmin(currentUser) || eventDecision(e,cals.find(c=>c.id===e.calId),{kind:'staff',user:{...currentUser,uid}})!==false);
    const mine = new Set(assignments.filter(a=>a.employeeId===uid).map(a=>a.id));
    const assigned = e => e.workAccess?.workers?.length ? e.workAccess.workers.includes(uid) : !!e.assignmentId && mine.has(e.assignmentId);
    return myWorkOnly ? expanded.filter(assigned) : expanded.map(e=>e.workAccess?.workers?.length && !assigned(e) ? {...e,__otherWork:true} : e);
  }, [myWorkOnly, events, checkedIds, cals, currentUser, isMine, assignments, myUserId, extraCalFilter, fullEvents, windows]);

  return (
    <Ctx.Provider value={{
      serverConfirmedAt, syncCalendarNow: Capacitor.isNativePlatform() ? syncCalendarNow : undefined, dataStates, dataReady: Object.values(dataStates).length > 0 && Object.values(dataStates).every(s=>s.ready),
      financeMonth,setFinanceMonth,financeMonths,setCalendarDay, settlementMonth, setSettlementMonth, reportPageSize, setReportPageSize, reportHasMore, reportFacets, reportRows, setReportFilterActive, logPageSize, setLogPageSize, logHasMore, logFacets, setLogFilterActive,
      events,visibleEvents,myWorkOnly,setMyWorkOnly,addEvent,updateEvent,deleteEvent,updateEventScoped,deleteEventScoped,updateLeaderComment,
      fieldReportEv,setFieldReportEv,
      cals,visibleCals,toggleCal,updateCal,refreshCalendars,
      modal,openModal,openCopyModal,closeModal,
      current,setCurrent,
      selDate,setSelDate,
      detEv,setDetEv,
      drawer,setDrawer,
      searchOpen,setSearchOpen,
      searchQuery,setSearchQuery,
      sheetMode,setSheetMode,
      teams,setTeams,saveTeams,
      users,setUsers,
      currentUser,setCurrentUser,loginUser,onLogout,
      currentScreen,setCurrentScreen,
      empModal,setEmpModal,
      companySettingsModal,setCompanySettingsModal,
      notificationSettingsModal,setNotificationSettingsModal,
      activityLogs,setActivityLogs,
      notices,setNotices,addNotice,deleteNotice,
      links,setLinks,addLink,deleteLink,updateLink,persistLinkOrder,
      linkCategories,saveLinkCategories,
      titleRule,typeKeywords,saveTitleRule,
      reports,addReport,updateReport,processPendingUploads,
      companyDoc,
      sites,addSite,updateSite,deleteSite,siteModal,setSiteModal,
      assignments,addAssignment,updateAssignment,deleteAssignment,assignmentModal,setAssignmentModal,
      siteDetailId,setSiteDetailId,
      attendance,setAttendanceCheck,
      extraPayments,addExtraPayment,deleteExtraPayment,extraPaymentModal,setExtraPaymentModal,
      setEmployeeAllowance,
      monthlySettlements,confirmSettlement,
      transactions,addTransaction,updateTransaction,deleteTransaction,financeModal,setFinanceModal,
      extraCalFilter,setExtraCalFilter,extraCalFilterModal,setExtraCalFilterModal,
      eventModalGuardRef,
      companyId: loginUser.companyId
    }}>
      <DataSyncBanner lastConfirmedAt={serverConfirmedAt} states={dataStates} retry={()=>setRetryGeneration(n=>n+1)}/>
      {children}
    </Ctx.Provider>
  );
}

// ── 데모 모드 ─────────────────────────────────────────────────────
const DEMO_USER = {
  uid: "demo", id: "demo", name: "홍길동", companyId: "demo",
  companyName: "크린드림 (데모)", role: "최고관리자", team: "사장",
};
const d = (offset) => { const dt = new Date(); dt.setDate(dt.getDate()+offset); return fmt(dt); };
const DEMO_EVENTS = [
  { id:"de1", title:"오전 역촌동 입주청소 25평", start:today, end:today, startTime:"09:00", endTime:"12:00", allDay:false, calId:"team1", place:"서울 은평구 역촌동 51-43", contact:"김민수 010-1234-5678", description:"비밀번호 1234#", team:"입주청소팀" },
  { id:"de2", title:"오후 상암동 정기청소", start:today, end:today, startTime:"14:00", endTime:"16:00", allDay:false, calId:"team2", place:"서울 마포구 상암동 115", contact:"이영희 010-9876-5432", description:"", team:"정기청소팀" },
  { id:"de3", title:"오전 불광동 에어컨청소", start:d(1), end:d(1), startTime:"10:00", endTime:"12:00", allDay:false, calId:"team3", place:"서울 은평구 불광동 22-5", contact:"박철수 010-5555-6666", description:"에어컨 3대", team:"에어컨청소팀" },
  { id:"de4", title:"오후 응암동 입주청소 33평", start:d(1), end:d(1), startTime:"13:00", endTime:"17:00", allDay:false, calId:"team1", place:"서울 은평구 응암동 88-1", contact:"최수진 010-7777-8888", description:"", team:"입주청소팀" },
  { id:"de5", title:"종일 강서구 정기청소", start:d(2), end:d(2), startTime:"09:00", endTime:"18:00", allDay:false, calId:"team2", place:"서울 강서구 화곡동 101", contact:"정민호 010-2222-3333", description:"매월 2회 정기", team:"정기청소팀" },
  { id:"de6", title:"오전 은평구 특수청소", start:d(-1), end:d(-1), startTime:"09:00", endTime:"13:00", allDay:false, calId:"team1", place:"서울 은평구 신사동 33", contact:"강지수 010-4444-9999", description:"", team:"입주청소팀" },
  { id:"de7", title:"팀장 미팅", start:d(3), end:d(3), startTime:"10:00", endTime:"11:00", allDay:false, calId:"personal", place:"사무실", contact:"", description:"월간 업무 회의", team:"관리팀" },
];
const DEMO_USERS = [
  { id:"du1", name:"홍길동", phone:"010-0000-0001", team:"사장",      role:"최고관리자" },
  { id:"du2", name:"김민준", phone:"010-1111-0001", team:"관리팀",    role:"팀장" },
  { id:"du3", name:"이서연", phone:"010-2222-0001", team:"입주청소팀",role:"팀장" },
  { id:"du4", name:"박지훈", phone:"010-3333-0001", team:"입주청소팀",role:"팀원" },
  { id:"du5", name:"최예린", phone:"010-4444-0001", team:"정기청소팀",role:"팀장" },
  { id:"du6", name:"정승현", phone:"010-5555-0001", team:"에어컨청소팀",role:"팀장" },
];
const DEMO_TEAMS = ["사장","관리팀","영업팀","입주청소팀","정기청소팀","에어컨청소팀"];
const DEMO_NOTICES = [
  { id:"dn1", title:"7월 하계 휴가 안내", content:"7월 28일(월)~8월 1일(금) 하계 휴가입니다. 현장 일정 미리 조율해주세요.", createdAt:d(-3), author:"홍길동" },
  { id:"dn2", title:"청소 용품 재고 확인 요청", content:"스팀청소기 2대 수리 완료. 창고 재고 수량 확인 후 팀장님들 보고 부탁드립니다.", createdAt:d(-7), author:"김민준" },
];
const DEMO_LOGS = [
  { id:"dl1", time:new Date(Date.now()-1000*60*10).toISOString(), user:{name:"홍길동"}, action:"등록", detail:"'오전 역촌동 입주청소 25평' 일정을 등록했습니다." },
  { id:"dl2", time:new Date(Date.now()-1000*60*60).toISOString(), user:{name:"이서연"}, action:"수정", detail:"'오후 상암동 정기청소' 일정을 수정했습니다." },
  { id:"dl3", time:new Date(Date.now()-1000*60*60*3).toISOString(), user:{name:"김민준"}, action:"등록", detail:"'팀장 미팅' 일정을 등록했습니다." },
];
const DEMO_LINKS = [
  { id:"dlink1", label:"네이버 지도", url:"https://map.naver.com", icon:"🗺️", category:"지도", order:0 },
  { id:"dlink2", label:"카카오맵",   url:"https://map.kakao.com", icon:"🗺️", category:"지도", order:1 },
  { id:"dlink3", label:"국세청 홈택스", url:"https://hometax.go.kr", icon:"🏛️", category:"업무", order:2 },
];
const DEMO_CALS = [
  { id:"team1",    label:"입주청소팀",   name:"입주청소팀",   color:"#1a56db", checked:true },
  { id:"team2",    label:"정기청소팀",   name:"정기청소팀",   color:"#16a34a", checked:true },
  { id:"team3",    label:"에어컨청소팀", name:"에어컨청소팀", color:"#ea580c", checked:true },
  { id:"personal", label:"개인",         name:"개인",         color:"#9333ea", checked:true },
  { id:"unassigned",label:"미배정",      name:"미배정",       color:"#9ca3af", checked:true },
];

export function DemoProvider({ children }) {
  const noop = () => {};
  const demoGuardRef = useRef(null);
  const demoAlert = () => alert("데모 모드에서는 변경할 수 없습니다.");
  const [currentScreen, setCurrentScreen] = useState("calendar");
  const [modal, setModal] = useState({open:false,date:null,editId:null,copyFrom:null});
  const [sheetMode, setSheetMode] = useState(1);
  const [drawer, setDrawer] = useState(false);
  const [selDate, setSelDate] = useState(today);
  const [current, setCurrent] = useState(new Date());
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [detEv, setDetEv] = useState(null);
  const [empModal, setEmpModal] = useState({open:false,editId:null});
  const [companySettingsModal, setCompanySettingsModal] = useState(false);
  const [notificationSettingsModal, setNotificationSettingsModal] = useState(false);
  const [fieldReportEv, setFieldReportEv] = useState(null);
  const [siteModal, setSiteModal] = useState({ open: false, editId: null });
  const [assignmentModal, setAssignmentModal] = useState({ open: false, editId: null, presetSiteId: null });
  const [extraPaymentModal, setExtraPaymentModal] = useState({ open: false, employeeId: null });
  const [siteDetailId, setSiteDetailId] = useState(null);
  const [extraCalFilterModal, setExtraCalFilterModal] = useState(false);
  const [extraCalFilter, setExtraCalFilter] = useState(null);
  const [financeModal, setFinanceModal] = useState({ open: false, editId: null });
  const [titleRule] = useState(["time","district","area"]);
  const [typeKeywords] = useState(["입주청소","정기청소","에어컨청소","특수청소","줄눈청소"]);
  const [linkCategories] = useState(["업무","지도","연락처","기타"]);
  const openModal  = (date=null,editId=null) => setModal({open:true,date,editId,copyFrom:null});
  const openCopyModal = (ev) => setModal({open:true,date:null,editId:null,copyFrom:ev});
  const closeModal = () => setModal({open:false,date:null,editId:null,copyFrom:null});
  const visibleEvents = DEMO_EVENTS.filter(e => DEMO_CALS.filter(c=>c.checked).map(c=>c.id).includes(e.calId));
  return (
    <Ctx.Provider value={{
      isDemo: true,
      events: DEMO_EVENTS, visibleEvents,
      cals: DEMO_CALS, visibleCals: DEMO_CALS, toggleCal: noop, updateCal: noop,
      users: DEMO_USERS, setUsers: noop,
      teams: DEMO_TEAMS, setTeams: noop, saveTeams: noop,
      activityLogs: DEMO_LOGS, setActivityLogs: noop,
      notices: DEMO_NOTICES,
      links: DEMO_LINKS, addLink: noop, deleteLink: noop, updateLink: noop, persistLinkOrder: noop,
      linkCategories, saveLinkCategories: noop,
      reports: [],
      companyDoc: { aiImageExtraction: true }, // 데모에선 기능 시연을 위해 전부 켜둠
      currentUser: DEMO_USER, setCurrentUser: noop,
      loginUser: DEMO_USER, onLogout: noop,
      currentScreen, setCurrentScreen,
      titleRule, typeKeywords, saveTitleRule: noop,
      addEvent: demoAlert, updateEvent: demoAlert, deleteEvent: demoAlert, updateLeaderComment: demoAlert,
      updateEventScoped: demoAlert, deleteEventScoped: demoAlert,
      addNotice: demoAlert, updateNotice: demoAlert, deleteNotice: demoAlert,
      addLog: noop, addReport: demoAlert, updateReport: noop,
      modal, openModal, openCopyModal, closeModal,
      current, setCurrent,
      selDate, setSelDate,
      sheetMode, setSheetMode,
      drawer, setDrawer,
      searchOpen, setSearchOpen,
      searchQuery, setSearchQuery,
      detEv, setDetEv,
      empModal, setEmpModal,
      companySettingsModal, setCompanySettingsModal,
      notificationSettingsModal, setNotificationSettingsModal,
      fieldReportEv, setFieldReportEv,
      sites: [], addSite: demoAlert, updateSite: demoAlert, deleteSite: demoAlert, siteModal, setSiteModal,
      assignments: [], addAssignment: demoAlert, updateAssignment: demoAlert, deleteAssignment: demoAlert, assignmentModal, setAssignmentModal,
      siteDetailId, setSiteDetailId,
      attendance: [], setAttendanceCheck: demoAlert,
      extraPayments: [], addExtraPayment: demoAlert, deleteExtraPayment: demoAlert, extraPaymentModal, setExtraPaymentModal,
      setEmployeeAllowance: demoAlert,
      monthlySettlements: [], confirmSettlement: demoAlert,
      transactions: [], addTransaction: demoAlert, updateTransaction: demoAlert, deleteTransaction: demoAlert,
      financeModal, setFinanceModal,
      extraCalFilter, setExtraCalFilter, extraCalFilterModal, setExtraCalFilterModal,
      eventModalGuardRef: demoGuardRef,
      companyId: "demo",
    }}>
      {children}
    </Ctx.Provider>
  );
}
