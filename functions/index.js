import { trackedFirestore, withReadUsage } from "./mcp/lib/readUsage.js";
import { eventDecision, limitedEvent } from './lib/calendarAccess.js';
// Clean-Manager Cloud Functions — 일정 등록/수정/삭제 시 담당 팀원에게 푸시 알림
import { onDocumentCreated, onDocumentUpdated, onDocumentDeleted, onDocumentWritten } from "firebase-functions/v2/firestore";
import { onCall, HttpsError, onRequest } from "firebase-functions/v2/https";
import { onSchedule } from "firebase-functions/v2/scheduler";
import { defineSecret } from "firebase-functions/params";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { getMemberships } from "./lib/membership.js";
import { createHash } from "node:crypto";
import { AppAuthError, canViewWidgetEvent, verifyAppPrincipal } from "./lib/appAuthCore.js";
import { isDailyDigestSlot, REMINDER_LABELS, seoulDate } from "./lib/eventReminderTimes.js";
import { claimReminder, hasReminderSettings, reminderOccurrence, reminderRef, REMINDER_GRACE, syncReminders } from "./lib/eventReminders.js";
import { UNASSIGNED_TEAM_KEY } from "./lib/reservedTeamNames.js";
import { fmtDate, addDays, expandRecurringForFeed } from "./lib/recurring.js";
import { loadFeedEvents } from "./lib/calendarFeedQuery.js";
import { parseIcs } from "./lib/ics.js";
import { createGoogleClient } from "./lib/gcal/googleApi.js";
import { isPushActive } from "./lib/gcal/store.js";
import { inheritUserEdits } from "./lib/gcal/syncEngine.js";
import { sanitizeId } from "./lib/gcal/mapEvent.js";
import { handleWebhook, runMaintenance } from "./lib/gcal/service.js";
import { handleAdmin } from "./lib/gcal/adminPage.js";
import process from "node:process";
export { mcp } from "./mcp/index.js";
export { appCalendarAccess, appSharedSchedule } from './lib/appAuth.js';
export { appAuth, appAccount, appWidgetData, appReadData, appWriteData, appProfileChanged, appAdminCredentialChanged, appStaffCredentialChanged,
  appReadEventChanged, appReadReportChanged, appReadCalendarChanged, appReadAssignmentChanged, appReadUserChanged } from './lib/appAuth.js';
export { hubEventChanged, hubCalendarChanged, hubReportChanged } from './lib/hubChangeTriggers.js';
export { widgetEventChanged, widgetCalChanged } from './lib/widgetPush.js';
// mcp/index.js가 (ESM import 순서상 이 줄보다 먼저 평가되며) lib/db.js를 통해
// initializeApp()을 이미 호출했을 수 있으므로 중복 호출 방지 체크.
if (getApps().length === 0) initializeApp();
const db = getFirestore();
const scheduledDb = trackedFirestore(db);

import { transfer } from "./lib/calendarTransfer.js";
const REGION = "asia-northeast3";

export const manageCalendarEvents = onCall({region: REGION, timeoutSeconds:120}, async request => {
  const principal = await verifyAppPrincipal(db, request.auth?.token).catch(error => {
    if (error instanceof AppAuthError) throw new HttpsError(error.code, error.message);
    throw error;
  });
  if (principal.kind !== "admin" || request.data?.companyId !== principal.user.companyId) {
    throw new HttpsError("permission-denied","회사 관리자만 처리할 수 있습니다.");
  }
  return transfer(db, principal.user.companyId, request.data);
});
const DOC = "companies/{companyId}/events/{eventId}";
const OPENROUTER_API_KEY = defineSecret("OPENROUTER_API_KEY");
const AI_MODEL = "openai/gpt-6-luna";

// 시간 표시 도우미 (HH:MM → 오전/오후 h:mm)
function fmtTime(t) {
  if (!t) return "";
  const [h, m] = t.split(":").map(Number);
  const ap = h < 12 ? "오전" : "오후";
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${ap} ${h12}:${String(m).padStart(2, "0")}`;
}

function isMemberOfTeam(u, team) {
  return getMemberships(u).some((m) => m.team === team);
}

// 사장(admins)/관리팀(users) 수신자별 "알림 받을 팀" 설정. notifyTeams 필드가 없으면(기존
// 문서, 마이그레이션 없이 하위호환) 전체 팀 허용으로 해석한다.
function allowsTeam(recipient, teamName) {
  if (!Array.isArray(recipient?.notifyTeams)) return true;
  return recipient.notifyTeams.includes(teamName || UNASSIGNED_TEAM_KEY);
}

// 공통: 토큰 목록으로 FCM 발송 + 무효 토큰 정리. targets는 [{ token, userRef }].
// data는 sendEachForMulticast의 data 필드로 그대로 전달된다(title/body 포함해서 넘길 것).
async function dispatchPush(targets, data, logLabel, options = {}) {
  if (targets.length === 0) {
    console.log(`[${logLabel}] 대상 토큰 없음`);
    return;
  }
  const tokens = [...new Set(targets.map((t) => t.token))];
  const resp = await getMessaging().sendEachForMulticast({
    tokens,
    data,
    webpush: { fcmOptions: { link: "/" } },
    ...options,
  });
  console.log(`[${logLabel}] 발송 ${resp.successCount}/${tokens.length}`);

  const invalid = [];
  resp.responses.forEach((r, i) => {
    if (!r.success) {
      const code = r.error?.code || "";
      if (code.includes("registration-token-not-registered")
        || (data.type !== "event_reminder" && code.includes("invalid-argument"))) {
        invalid.push(tokens[i]);
      }
    }
  });
  if (invalid.length) {
    const cleanups = new Map();
    targets.forEach((t) => { if (invalid.includes(t.token)) cleanups.set(t.userRef.path, t.userRef); });
    await Promise.all([...cleanups.values()].map((ref) =>
      ref.update({ fcmTokens: FieldValue.arrayRemove(...invalid) }).catch(() => {})
    ));
  }
}

const reminderTokenRef = token => db.collection("appAuthReminderTokens").doc(
  createHash("sha256").update(token).digest("hex")
);
const reminderCompanyEnabled = companyId => !process.env.REMINDER_QA_COMPANY
  || process.env.REMINDER_QA_COMPANY === companyId;

export const syncReminderPushToken = onCall({ region: REGION }, async request => {
  const principal = await verifyAppPrincipal(db, request.auth?.token).catch(error => {
    if (error instanceof AppAuthError) throw new HttpsError(error.code, error.message);
    throw error;
  });
  const { token, action } = request.data || {};
  if (typeof token !== "string" || !token || token.length > 4096 || !["add", "remove"].includes(action)) {
    throw new HttpsError("invalid-argument", "잘못된 알림 등록 요청입니다.");
  }
  const ref = reminderTokenRef(token);
  const { uid, companyId } = principal.user;
  if (!reminderCompanyEnabled(companyId)) throw new HttpsError("failed-precondition", "일정 알림이 아직 활성화되지 않았습니다.");
  await db.runTransaction(async tx => {
    if (action === "add") {
      tx.set(ref, { uid, companyId, kind: principal.kind, authVersion: principal.claims.cmv });
      return;
    }
    const current = (await tx.get(ref)).data();
    if (current?.uid === uid && current.companyId === companyId && current.kind === principal.kind) tx.delete(ref);
  });
  return { ok: true };
});

async function reminderTargets(db, companyId, event) {
  const company = db.doc(`companies/${companyId}`);
  const calRef = event.calId && event.calId !== "unassigned" ? company.collection("cals").doc(event.calId) : null;
  const [companySnap, calSnap] = await Promise.all([company.get(), calRef?.get()]);
  if (!companySnap.exists || companySnap.data().status === "deleted"
    || (calRef && (!calSnap?.exists || calSnap.data().status === "deleted"))) return [];
  const cal = calSnap ? { ...calSnap.data(), id: calSnap.id } : null;
  const assignment = event.source === "regular" && event.assignmentId
    ? await company.collection("assignments").doc(event.assignmentId).get() : null;
  const assignments = assignment?.exists && assignment.data().status !== "deleted"
    ? [{ ...assignment.data(), id: assignment.id }] : [];
  const [staff, admins] = await Promise.all([
    company.collection("users").get(),
    db.collection("admins").where("companyId", "==", companyId).get(),
  ]);
  const targets = await Promise.all([...staff.docs, ...admins.docs].map(async profile => {
    const kind = profile.ref.parent.id === "admins" ? "admin" : "staff";
    const user = { ...profile.data(), uid: profile.id };
    if (user.status === "deleted" || !Array.isArray(user.fcmTokens) || !user.fcmTokens.length
      || (cal?.personal && cal.ownerId !== profile.id
        && !(kind === "admin" && typeof user.id === "string" && cal.ownerId === user.id))
      || (event.workAccess?.workers?.length ? !event.workAccess.workers.includes(profile.id) : !allowsTeam(user, cal?.personal ? "" : (cal?.label || cal?.name || event.team)))
      || !canViewWidgetEvent(event, { kind, user }, cal ? [cal] : [], assignments)) return [];
    if (kind === "staff" && !cal?.personal && !isMemberOfTeam(user, "관리팀")
      && !(cal && (isMemberOfTeam(user, "영업팀") || isMemberOfTeam(user, cal.label)
        || assignments.some(row => row.employeeId === profile.id)))) return [];
    const account = kind === "admin" ? user : (await db.doc(`staffs/${profile.id}`).get()).data();
    if (!account?.pw || account.status === "deleted" || account.companyId !== companyId) return [];
    const tokens = user.fcmTokens.filter(token => typeof token === "string" && token.length && token.length <= 4096);
    if (!tokens.length) return [];
    const bindings = await db.getAll(...tokens.map(reminderTokenRef));
    return tokens.flatMap((token, i) => {
      const binding = bindings[i].data();
      return binding?.uid === profile.id && binding.companyId === companyId && binding.kind === kind
        && binding.authVersion === account.authVersion ? [{ token, userRef: profile.ref }] : [];
    });
  }));
  return targets.flat();
}

export const syncEventReminders = onDocumentWritten({ region: REGION, document: DOC, retry: true }, async event => {
  if (!reminderCompanyEnabled(event.params.companyId)) return;
  if (!hasReminderSettings(event.data?.before?.data()) && !hasReminderSettings(event.data?.after?.data())) return;
  const source = event.data?.after?.ref || event.data?.before?.ref;
  if (source) await syncReminders(db, source, reminderRef(db, source));
});

async function dispatchEventReminders() {
  const db = scheduledDb;
  const stop = Date.now() + 40_000;
  const failed = new Set();
  while (Date.now() < stop) {
    const due = await db.collection("appAuthEventReminders").where("nextAt", "<=", Date.now()).limit(40).get();
    const batch = due.docs.filter(queue => !failed.has(queue.id));
    if (!batch.length) return;
    await Promise.all(batch.map(async queue => {
      try {
        const pending = queue.data();
        const source = db.doc(pending.source);
        const [companyId, eventId] = [source.parent.parent.id, source.id];
        if (!reminderCompanyEnabled(companyId)) { failed.add(queue.id); return; }
        const plan = pending.plans[0];
        const current = await source.get();
        if (!plan || pending.checkpoint === pending.nextAt || !current.updateTime?.isEqual(pending.version)) {
          await syncReminders(db, source, queue.ref, Date.now(), true);
          return;
        }
        const occurrence = reminderOccurrence(current.data(), plan);
        const ttl = plan.at + REMINDER_GRACE - Date.now();
        const targets = occurrence && ttl > 0 ? await reminderTargets(db, companyId, occurrence) : [];
        if (!await claimReminder(db, source, queue.ref, plan, pending.version) || !targets.length) return;
        const reminderId = `${queue.id}_${plan.key}`;
        const data = {
          type: "event_reminder", title: `일정 알림 · ${REMINDER_LABELS[plan.mode]}`,
          body: "클린매니저에서 일정을 확인하세요.", companyId, eventId,
          reminderId, date: plan.date, original: plan.original,
        };
        const remaining = plan.at + REMINDER_GRACE - Date.now();
        if (remaining <= 0) return;
        for (let i = 0; i < targets.length; i += 500) {
          await dispatchPush(targets.slice(i, i + 500), data, "eventReminder", {
            android: { priority: "high", ttl: remaining },
            webpush: { headers: { TTL: String(Math.floor(remaining / 1000)) } },
          });
        }
      } catch (error) {
        failed.add(queue.id);
        console.error("[eventReminder] 처리 실패", { queue: queue.id, code: error.code || error.name });
      }
    }));
  }
}

// 그 회사의 전 직원(users, status!=deleted) + 최고관리자(admins, companyId 일치, status!=deleted)
// 전원의 토큰을 모은다. 담당팀 필터 없음 — 공지처럼 전체 대상 발송에 사용.
async function getAllCompanyPushTargets(companyId) {
  const [usersSnap, adminsSnap] = await Promise.all([
    db.collection(`companies/${companyId}/users`).get(),
    db.collection("admins").where("companyId", "==", companyId).get(),
  ]);
  const targets = [];
  usersSnap.forEach((d) => {
    const u = d.data();
    if (u.status === "deleted") return;
    (u.fcmTokens || []).forEach((t) => targets.push({ token: t, userRef: d.ref }));
  });
  adminsSnap.forEach((d) => {
    const a = d.data();
    if (a.status === "deleted") return;
    (a.fcmTokens || []).forEach((t) => targets.push({ token: t, userRef: d.ref }));
  });
  return targets;
}

// admins 컬렉션은 로그인 정보(아이디/비번)가 담겨있어 클라이언트 직접 쓰기가
// Firestore 규칙으로 막혀있다(그래서 클라이언트에서 바로 fcmTokens를 갱신하려던
// 시도가 매번 조용히 실패했음 — try/catch로 삼켜져서 앱에서는 "켜짐"으로만 보임).
// 서버(Admin SDK, 규칙 우회)를 거쳐서만 토큰을 등록/해제하도록 분리.
export const syncAdminPushToken = onCall({ region: REGION }, async (request) => {
  const { uid, token, action } = request.data || {};
  if (!uid || !token) throw new HttpsError("invalid-argument", "uid/token이 필요합니다.");

  if (action === "remove") {
    await db.doc(`admins/${uid}`).update({ fcmTokens: FieldValue.arrayRemove(token) }).catch(() => {});
    return { ok: true };
  }

  // 이 토큰이 다른 관리자 문서에 남아있으면 정리(한 기기 = 마지막 로그인한 사람만 알림)
  const dupSnap = await db.collection("admins").where("fcmTokens", "array-contains", token).get();
  await Promise.all(dupSnap.docs.map((d) =>
    d.id === uid ? null : d.ref.update({ fcmTokens: FieldValue.arrayRemove(token) }).catch(() => {})
  ));
  await db.doc(`admins/${uid}`).update({ fcmTokens: FieldValue.arrayUnion(token) }).catch(() => {});
  return { ok: true };
});

// cals 문서에서 화면에 보여줄 팀명을 뽑는 규칙 — name/label 둘 다 있을 수 있어 name을
// 우선한다. resolveTeamName()과 runDailyDigest()의 teamNameByCalId 둘 다 이걸 쓴다
// (한쪽만 고치면 둘이 서로 다른 이름을 돌려주게 되므로 바꿀 때 같이 고칠 것). calendarFeed()는
// 피드 제목(X-WR-CALNAME) 표시 용도로 label을 우선하는 별도 규칙을 쓰는데, 그건 "팀 식별"이
// 아니라 "캘린더 표시 이름"이라 의도적으로 분리돼 있다 — 여기에 맞춰 바꾸지 말 것.
function calDisplayName(calData) {
  return calData?.name || calData?.label || "";
}

// 일정(ev)의 담당 팀명을 알아낸다. team 필드가 없으면 calId로 cals 문서를 찾아본다.
async function resolveTeamName(companyId, ev) {
  if (!ev) return "";
  let teamName = ev.team || "";
  if (!teamName && ev.calId) {
    try {
      const calDoc = await db.doc(`companies/${companyId}/cals/${ev.calId}`).get();
      if (calDoc.exists) teamName = calDisplayName(calDoc.data());
    } catch (e) { /* 무시 */ }
  }
  return teamName;
}

// 공통: 특정 일정(ev)에 대해 담당 팀원에게 알림 발송
// action: "created" | "updated" | "deleted"
async function notifyTeam(companyId, eventId, ev, action) {
  if (!ev) return;
  // MCP 시험 일정(create_event test=true)은 직원에게 알림을 보내지 않는다
  if (ev.mcpTest) return;

  // 1) 담당 팀명 알아내기
  const teamName = await resolveTeamName(companyId, ev);

  // 2) 알림 받을 직원 추리기 (다대다 멤버십 기준)
  const usersSnap = await db.collection(`companies/${companyId}/users`).get();
  const calendar = ev.calId ? (await db.doc(`companies/${companyId}/cals/${ev.calId}`).get()).data() : null;
  const targets = [];
  usersSnap.forEach((d) => {
    const u = d.data();
    if (u.status === "deleted") return;
    if (eventDecision(ev, calendar, { kind:'staff', user:{...u, uid:d.id} }) === false) return;
    const isTeamMember = teamName && isMemberOfTeam(u, teamName);
    const isManager = !teamName && isMemberOfTeam(u, "관리팀") && allowsTeam(u, teamName);
    if (ev.workAccess?.workers?.length ? ev.workAccess.workers.includes(d.id) : isTeamMember || isManager) {
      (u.fcmTokens || []).forEach((t) => targets.push({ token: t, userRef: d.ref }));
    }
  });

  // 최고관리자(사장)는 companies/{id}/users가 아니라 별도 admins 컬렉션에 저장돼 있어
  // 위 루프에서 안 잡힌다 — 담당팀 미배정 일정일 때만 별도로 추가.
  // (예전엔 이 부분이 없어서 사장 계정 토큰이 존재해도 알림 대상에서 항상 빠졌음)
  if (!teamName && !ev.workAccess?.workers?.length) {
    const adminsSnap = await db.collection("admins").where("companyId", "==", companyId).get();
    adminsSnap.forEach((d) => {
      const a = d.data();
      if (a.status === "deleted") return;
      if (!allowsTeam(a, teamName)) return;
      (a.fcmTokens || []).forEach((t) => targets.push({ token: t, userRef: d.ref }));
    });
  }

  if (targets.length === 0) {
    console.log(`[알림:${action}] 대상 토큰 없음 (team=${teamName || "미지정"})`);
    return;
  }

  // 3) 알림 내용 구성 (동작별 제목)
  const label = action === "created" ? "새 일정" : action === "updated" ? "일정 변경" : "일정 취소";
  const prefix = teamName ? `[${teamName}] ` : "";
  const dateLine = ev.allDay ? `${ev.start} 종일` : `${ev.start} ${fmtTime(ev.startTime)}`;
  const title = `${prefix}${label}`;
  const body = `${ev.title || "제목 없음"}\n${dateLine}${ev.place ? " · " + ev.place : ""}`;

  // 4) 발송 — data-only 메시지 (notification 필드 넣으면 브라우저가 자동 표시 + SW 표시로 중복됨)
  //         표시는 클라이언트(SW onBackgroundMessage / 포그라운드 onMessage)에서 한 번만 처리
  await dispatchPush(
    targets,
    { title, body, companyId, eventId, type: `event_${action}` },
    `알림:${action} (team=${teamName || "미지정"})`
  );
}

// 공지 내용 미리보기 — 알림 본문이 너무 길어지지 않도록 자른다.
function truncateNoticeBody(text, max = 80) {
  const s = (text || "").trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

// 공지 등록 시 전 직원 + 최고관리자에게 알림
export const sendNoticeNotification = onDocumentCreated(
  { region: REGION, document: "companies/{companyId}/notices/{noticeId}" },
  async (event) => {
    if (!event.data) return;
    const { companyId, noticeId } = event.params;
    const notice = event.data.data();
    if (!notice) return;

    const targets = await getAllCompanyPushTargets(companyId);
    const title = `[공지] ${notice.title || "제목 없음"}`;
    const body = truncateNoticeBody(notice.body);

    await dispatchPush(
      targets,
      { title, body, companyId, noticeId, type: "notice_created" },
      "알림:공지"
    );
  }
);

// 일정 등록
export const sendEventNotification = onDocumentCreated(
  { region: REGION, document: DOC },
  async (event) => {
    if (!event.data || event.data.data().detachedFrom) return;
    await notifyTeam(event.params.companyId, event.params.eventId, event.data.data(), "created");
  }
);

// 일정 수정 — 일반적인 내용 수정은 알림을 보내지 않는다(새로 생길 때만 알림이 가야 함, 2026-09-10 지시).
// 단, 담당팀이 바뀐 경우는 예외: 이전 팀 입장에선 일이 없어진 것(취소 알림), 새 팀 입장에선
// 새로 생긴 것(신규 알림)이므로 이 두 알림만 보낸다.
export const sendEventUpdateNotification = onDocumentUpdated(
  { region: REGION, document: DOC },
  async (event) => {
    const before = event.data?.before?.data();
    const after = event.data?.after?.data();
    if (!before || !after) return;
    // Archiving is not a new dispatch. Avoid broadcasting imported history.
    if (after.calId === "uncategorized" && before.calId !== after.calId) return;

    const { companyId, eventId } = event.params;
    const teamBefore = await resolveTeamName(companyId, before);
    const teamAfter = await resolveTeamName(companyId, after);

    if (teamBefore === teamAfter) return; // 담당팀 그대로면 일반 수정 — 알림 없음

    await notifyTeam(companyId, eventId, before, "deleted"); // 이전 담당팀: 일정이 없어짐
    await notifyTeam(companyId, eventId, after, "created");  // 새 담당팀: 새 일정이 생김
  }
);

// 일정 삭제
export const sendEventDeleteNotification = onDocumentDeleted(
  { region: REGION, document: DOC },
  async (event) => {
    if (!event.data) return;
    await notifyTeam(event.params.companyId, event.params.eventId, event.data.data(), "deleted");
  }
);

// ── 매일 아침 "오늘 일정" 요약 알림 (시험 운영) ───────────────────────
// 회사별 최고관리자(사장)에게만 보내고, 그 날 일정이 하나도 없으면 안 보낸다.
// 수신자(사장)마다 notifyTeams로 선호 팀이 다를 수 있어, 전체 일정을 모아 한 번에 토큰
// 묶음 발송하는 대신 수신자별로 자기 선호 팀에 해당하는 일정만 골라 메시지를 따로
// 구성해서 보낸다 — 어떤 사장이 모든 팀을 껐으면(notifyTeams: []) 그날 일정이 있어도
// 그 사람에게는 digest를 보내지 않는다. notifyTeams 필드가 없으면 전체 허용(하위호환).
async function runDailyDigest(dateStr, titlePrefix) {
  const db = scheduledDb;
  const companiesSnap = await db.collection("companies").get();
  const log = [];

  for (const companyDoc of companiesSnap.docs) {
    const companyId = companyDoc.id;
    if (companyDoc.data()?.status === "deleted") continue;

    try {
      const [eventsSnap, calsSnap] = await Promise.all([
        db.collection(`companies/${companyId}/events`).get(),
        db.collection(`companies/${companyId}/cals`).get(),
      ]);
      // 직원 개인 캘린더(personal: true)는 회사 업무 요약에 안 어울려서 제외한다.
      const personalCalIds = new Set(calsSnap.docs.filter((d) => d.data().personal).map((d) => d.id));
      // ev.team이 없는 일정(ICS 구독으로 들어온 일정 등)도 calId로 팀을 알아낼 수 있도록
      // cals 문서 → 팀명 맵을 만들어둔다(resolveTeamName()과 같은 보정, 여기선 이미 calsSnap을
      // 들고 있어서 문서당 재조회 없이 바로 가능).
      const teamNameByCalId = new Map(calsSnap.docs.map((d) => [d.id, calDisplayName(d.data())]));
      const eventTeamName = (e) => e.team || teamNameByCalId.get(e.calId) || "";
      const events = eventsSnap.docs
        .map((d) => ({ id: d.id, ...d.data() }))
        .filter((e) => e.status !== "deleted" && !personalCalIds.has(e.calId));
      const todays = expandRecurringForFeed(events).filter(
        (e) => e.start <= dateStr && (e.end || e.start) >= dateStr
      );
      if (todays.length === 0) { log.push(`${companyId}: 그 날 일정 없음 — 안 보냄`); continue; }

      // 최고관리자(사장)는 companies/{id}/users가 아니라 별도 admins 컬렉션에 저장돼 있다.
      const adminsSnap = await db.collection("admins").where("companyId", "==", companyId).get();
      // 한 기기 토큰이 (정상적으론 안 생겨야 하지만) 두 사장 문서에 동시에 남아있는 드문 상태라도
      // 같은 날 digest를 두 번 받지 않도록, 사장별로 보낼 토큰/일정을 "누가 무엇을 받는지"까지
      // 전부 동기적으로 먼저 정리한다(Promise.all(docs.map(async...)) 콜백의 동기 실행 순서에
      // 의존하지 않도록 비동기 발송과 분리 — 나중에 이 구간에 await가 섞여도 중복발송 가드가
      // 깨지지 않는다). 토큰이 없거나 선호 팀에 오늘 일정이 없는 경우도 이유별로 구분해둔다.
      const sentTokens = new Set();
      const adminPlans = adminsSnap.docs.map((d) => {
        const a = d.data();
        if (a.status === "deleted") return { adminId: d.id, reason: "deleted" }; // 시험 운영: 사장만
        const tokens = [...new Set(a.fcmTokens || [])].filter((t) => !sentTokens.has(t));
        if (tokens.length === 0) return { adminId: d.id, reason: "no_tokens" };

        const myEvents = todays.filter((e) => allowsTeam(a, eventTeamName(e)));
        if (myEvents.length === 0) return { adminId: d.id, reason: "filtered_out" }; // 이 사람이 선호하는 팀엔 오늘 일정 없음

        tokens.forEach((t) => sentTokens.add(t));
        return { adminId: d.id, reason: "send", tokens, myEvents };
      });

      const perAdminLogs = await Promise.all(adminPlans.map(async (plan) => {
        if (plan.reason !== "send") return null;
        const { adminId, tokens, myEvents } = plan;
        const sorted = [...myEvents].sort((x, y) => (x.startTime || "").localeCompare(y.startTime || ""));
        const lines = sorted.map((e) => {
          const time = e.allDay ? "종일" : e.startTime ? fmtTime(e.startTime) : "";
          const teamName = eventTeamName(e);
          const team = teamName ? `[${teamName}] ` : "";
          return `${time ? time + " " : ""}${team}${e.title || "제목 없음"}`;
        });

        const resp = await getMessaging().sendEachForMulticast({
          tokens,
          data: { title: `${titlePrefix} 일정 ${myEvents.length}건`, body: lines.join("\n"), companyId, type: "daily_digest" },
          webpush: { fcmOptions: { link: "/" } },
        });
        return `${companyId}/${adminId}: 발송 ${resp.successCount}/${tokens.length} (일정 ${myEvents.length}건)`;
      }));

      const sentLogs = perAdminLogs.filter(Boolean);
      if (sentLogs.length > 0) {
        log.push(...sentLogs);
      } else {
        const noTokenCount = adminPlans.filter((p) => p.reason === "no_tokens").length;
        const filteredCount = adminPlans.filter((p) => p.reason === "filtered_out").length;
        log.push(`${companyId}: 수신 대상 없음(일정 ${todays.length}건인데 못 보냄 — 토큰없음 ${noTokenCount}명, 필터링됨 ${filteredCount}명)`);
      }
    } catch (e) {
      log.push(`${companyId}: 오류 ${e?.message || e}`);
    }
  }
  return log;
}

export const dailyScheduleDigest = onSchedule(
  { region: REGION, schedule: "* * * * *", timeZone: "Asia/Seoul" },
  async ({ scheduleTime }) => {
    // Reuse the deployed Scheduler job. Only its original 08:00 slot sends a digest.
    const reminders = withReadUsage("dispatchEventReminders", dispatchEventReminders)();
    if (!isDailyDigestSlot(scheduleTime)) return reminders;
    const digest = withReadUsage("dailyScheduleDigest", runDailyDigest)(seoulDate(Date.parse(scheduleTime)), "오늘")
      .then(log => console.log(`[dailyScheduleDigest] ${log.join(" | ")}`));
    const results = await Promise.allSettled([reminders, digest]);
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }
);

// ── AI 일정 추출 (Gemini) ────────────────────────────────────────
// 카카오톡 상담 대화 / 메모지 사진에서 일정 정보(제목·날짜·시간·장소·연락처)를 추출
const TODAY_HINT = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Seoul", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const DATE_HINT = () => {
  const today = TODAY_HINT();
  const date = new Date(`${today}T00:00:00Z`);
  const mondayOffset = (date.getUTCDay() + 6) % 7;
  const dateAt = offset => new Date(date.getTime() + offset * 86400000).toISOString().slice(0, 10);
  const week = offset => Array.from("월화수목금토일", (day, index) => `${day}요일=${dateAt(offset + index - mondayOffset)}`).join(", ");
  return `한국시간 기준 오늘은 ${today}, 내일=${dateAt(1)}, 모레=${dateAt(2)}, 글피=${dateAt(3)}.\n한 주는 월요일에 시작해. 이번 주: ${week(0)}\n다음 주: ${week(7)}\n상대 날짜는 날짜표를 따르고, 대화에서 변경된 날짜는 마지막으로 서로 확정한 날짜를 사용해.`;
};

// 클라이언트의 정규식 추출(메모 모드, src/lib/eventTextParser.js)이 쓰는 제목 토큰 라벨을
// 그대로 복제 — 두 추출 경로(정규식/AI)가 서로 다른 기준으로 제목을 지어내면 회사가
// 설정해둔 제목 형식과 안 맞아 "부정확하다"는 느낌을 주므로, AI에게도 같은 조합 규칙을
// 명시적으로 알려준다. (functions/lib/membership.js 등과 같은 이유로 중복 유지 — 클라이언트/
// functions가 별도 빌드라 공유 모듈로 못 묶음. 토큰 목록을 고치면 두 파일 다 같이 고칠 것.)
const TITLE_TOKEN_LABELS = {
  time:         "시간대(오전/오후/종일)",
  district:     "지역(구·동·로·길 등 지역명)",
  area:         "평수/방 개수(예: 15평, 원룸, 방 3개)",
  type:         "청소종류 — 아래 목록에 있는 단어 중 하나여야 함(다른 표현으로 바꾸지 말고 목록 그대로)",
  contact_name: "고객 이름",
  phone_last4:  "전화번호 끝 4자리",
};

// titleRule/typeKeywords는 회사별 설정값(기본값: ["time","district","area"]) — 이걸 안 주면
// AI가 매번 다른 기준으로 제목을 지어내 회사가 원하는 형식과 어긋나기 쉽다.
const titleGuide = (titleRule, typeKeywords) => {
  const rule = (Array.isArray(titleRule) && titleRule.length) ? titleRule : ["time", "district", "area"];
  const parts = rule.map(t => TITLE_TOKEN_LABELS[t] || t).join(" → ");
  const typesLine = Array.isArray(typeKeywords) && typeKeywords.length
    ? `"청소종류" 토큰에 쓸 수 있는 값은 반드시 다음 중 하나: ${typeKeywords.join(", ")}. 이 목록에 없는 종류면 그 토큰은 그냥 건너뛰어.`
    : "";
  return `제목(title)은 아래 순서로 정보를 이어 붙여 만들어(토큰 사이는 띄어쓰기 한 칸, "예:" 같은 라벨은 절대 넣지 마):
${parts}
원문에서 못 찾은 토큰은 건너뛰고 나머지만 이어 붙여. ${typesLine}
결과는 "오후 은평구 원룸"처럼 짧은 나열형이어야 하고, 완전한 문장으로 쓰지 마.`;
};

const EXTRACT_PROMPT = (context, titleRule, typeKeywords) => `너는 청소업체 일정 관리 앱의 비서야. 아래 ${context}에서 청소/방문 일정 정보를 뽑아 JSON으로만 답해.
사진/대화 안에는 실제 청소 일정과 무관한 내용(다른 잡담, 앱 사용법 문의, 링크 미리보기 카드, 웹사이트 이름/URL 등)이 섞여 있을 수 있어.
그런 것들은 절대 제목이나 내용으로 쓰지 말고, 반드시 "주소/평수/날짜/연락처 등이 포함된 실제 청소·방문 일정 내용"만 찾아서 추출해.
${DATE_HINT()} 연도가 명시되지 않은 날짜는 오늘 기준 가까운 미래로 추정하고, 명시된 날짜와 연도는 그대로 사용해.
시간이 "오전"/"오후"처럼 대략적으로만 언급되고 정확한 시각이 없으면: "오전"은 09:00, "오후"는 14:00을 시작 시각으로 기본 사용해.
${titleGuide(titleRule, typeKeywords)}
반드시 아래 스키마의 JSON 객체 하나만 출력하고, 정보가 없는 필드는 빈 문자열("")로 남겨.
{
  "title": "위 제목 조합 규칙을 따른 제목",
  "start": "YYYY-MM-DD",
  "end": "YYYY-MM-DD (모르면 start와 동일)",
  "startTime": "HH:MM (24시간제, 정확한 시각이 없고 오전/오후만 언급되면 위 기본값 규칙 적용, 그마저 없으면 빈 문자열)",
  "endTime": "HH:MM (24시간제, startTime+1시간 기본)",
  "place": "주소 또는 장소",
  "contact": "전화번호 (숫자와 하이픈만)",
  "description": "고객 이름, 현관/도어락 비밀번호, 주차 안내, 반려동물, 요청사항 등 title/start/end/place/contact에 안 들어간 내용을 전부 빠짐없이 항목별로 줄바꿈해서 적어. 절대 요약하거나 생략하지 말고, 대화/메모에 나온 구체적인 표현을 최대한 그대로 살려서 적어."
}`;

function parseJsonFromModel(text) {
  const cleaned = text.replace(/```json|```/g, "").trim();
  const match = cleaned.match(/\{[\s\S]*\}/);
  if (!match) throw new Error("모델 응답에서 JSON을 찾지 못했습니다.");
  return JSON.parse(match[0]);
}

// OpenRouter chat completions 호출 공통 헬퍼
async function callOpenRouter(apiKey, content) {
  const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: AI_MODEL,
      messages: [{ role: "user", content }],
    }),
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(json?.error?.message || `OpenRouter 요청 실패 (HTTP ${res.status})`);
  }
  return json.choices?.[0]?.message?.content || "";
}

// 대화(카카오톡 상담) 텍스트 → 일정 정보 추출
// aiTextExtraction 플래그가 명시적으로 false인 회사만 차단 (기본값은 허용 — 기존 사용자 영향 없도록)
export const analyzeConsultation = onCall(
  { region: REGION, secrets: [OPENROUTER_API_KEY] },
  async (request) => {
    const text = (request.data?.text || "").trim();
    const companyId = request.data?.companyId;
    const titleRule = request.data?.titleRule;
    const typeKeywords = request.data?.typeKeywords;
    if (!text) throw new HttpsError("invalid-argument", "분석할 텍스트가 없습니다.");

    if (companyId) {
      const companySnap = await db.doc(`companies/${companyId}`).get();
      if (companySnap.exists && companySnap.data()?.aiTextExtraction === false) {
        throw new HttpsError("permission-denied", "이 기능은 현재 요금제에서 사용할 수 없습니다.");
      }
    }

    try {
      const raw = await callOpenRouter(
        OPENROUTER_API_KEY.value(),
        EXTRACT_PROMPT("고객 상담 대화", titleRule, typeKeywords) + `\n\n---\n${text}\n---`
      );
      return parseJsonFromModel(raw);
    } catch (e) {
      console.error("[analyzeConsultation] 오류:", e);
      throw new HttpsError("internal", e?.message || "분석 중 오류가 발생했습니다.");
    }
  }
);

// 사진(메모지 촬영본 등) → 일정 정보 추출 (base64 이미지)
// 요금제에 aiImageExtraction 플래그가 켜진 회사만 사용 가능 (서버단에서 재검증)
export const extractFromImage = onCall(
  { region: REGION, secrets: [OPENROUTER_API_KEY] },
  async (request) => {
    const image = request.data?.image;
    const companyId = request.data?.companyId;
    const titleRule = request.data?.titleRule;
    const typeKeywords = request.data?.typeKeywords;
    if (!image) throw new HttpsError("invalid-argument", "이미지가 없습니다.");
    if (!companyId) throw new HttpsError("invalid-argument", "companyId가 필요합니다.");

    const companySnap = await db.doc(`companies/${companyId}`).get();
    if (!companySnap.exists || !companySnap.data()?.aiImageExtraction) {
      throw new HttpsError("permission-denied", "이 기능은 현재 요금제에서 사용할 수 없습니다.");
    }

    try {
      const raw = await callOpenRouter(OPENROUTER_API_KEY.value(), [
        { type: "text", text: EXTRACT_PROMPT("사진 속 텍스트(메모/캡처 이미지)", titleRule, typeKeywords) },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${image}` } },
      ]);
      return parseJsonFromModel(raw);
    } catch (e) {
      console.error("[extractFromImage] 오류:", e);
      throw new HttpsError("internal", e?.message || "분석 중 오류가 발생했습니다.");
    }
  }
);

// ── 팀 캘린더 구독 피드 (.ics) — 네이버/구글 캘린더 "URL로 구독"용 ──────────
// 네이버는 자동 동기화용 구독 링크를 만들 수 있는 공개 쓰기 API가 없어서
// 반대 방향(클린메니져 → 네이버)으로 표준 iCalendar 피드를 발행해 구독하게 함.
function icsEscape(str) {
  return String(str || "")
    .replace(/\\/g, "\\\\")
    .replace(/;/g, "\\;")
    .replace(/,/g, "\\,")
    .replace(/\n/g, "\\n");
}

// KST(Asia/Seoul, UTC+9) 날짜+시간 → UTC ICS 포맷(YYYYMMDDTHHMMSSZ)
function toIcsUtc(dateStr, timeStr) {
  const [y,m,d] = dateStr.split("-").map(Number);
  const [h,mi]  = (timeStr || "00:00").split(":").map(Number);
  const dt = new Date(Date.UTC(y, m-1, d, h - 9, mi));
  return `${dt.getUTCFullYear()}${String(dt.getUTCMonth()+1).padStart(2,"0")}${String(dt.getUTCDate()).padStart(2,"0")}T${String(dt.getUTCHours()).padStart(2,"0")}${String(dt.getUTCMinutes()).padStart(2,"0")}00Z`;
}
const toIcsDate = dateStr => dateStr.replace(/-/g, "");

export const calendarFeed = onRequest({ region: REGION, cors: true }, async (req, res) => {
  // 네이버 등 일부 캘린더 앱은 URL이 .ics 로 끝나야 구독 대상으로 인식하므로
  // 경로 방식(/calendarFeed/{company}/{cal}/{token}.ics)을 우선 지원하고,
  // 기존 쿼리 파라미터 방식(?company=...&cal=...&token=...)도 하위 호환으로 유지
  const pathParts = req.path.split("/").filter(Boolean);
  let company, cal, token;
  if (pathParts.length >= 3) {
    company = pathParts[0];
    cal = pathParts[1];
    token = pathParts[2].replace(/\.ics$/i, "");
  } else {
    ({ company, cal, token } = req.query);
  }
  if (!company || !cal || !token) {
    res.status(400).send("잘못된 요청입니다.");
    return;
  }
  try {
    const calSnap = await db.doc(`companies/${company}/cals/${cal}`).get();
    const calData = calSnap.data();
    if (!calSnap.exists || ['selected','all'].includes(calData?.viewAccess?.mode) || !calData?.feedToken || calData.feedToken !== token) {
      res.status(403).send("접근 권한이 없습니다.");
      return;
    }
    // 팀 전체 일정을 다 읽지 않고, 피드에 필요한 기간만 Firestore 에서 가져온다.
    const { events, cutoff, horizon } = await loadFeedEvents(db, company, cal, Date.now());
    const expanded = expandRecurringForFeed(events, { end: horizon });

    // 지난 7일 이전 회차는 굳이 개인 캘린더에 안 보여줘도 됨 (앞으로의 일정 위주)
    const visible = expanded.filter(ev => !limitedEvent(ev) && ev.calId === cal && ev.start >= cutoff && ev.start <= horizon);

    const now = new Date();
    const dtstamp = `${now.getUTCFullYear()}${String(now.getUTCMonth()+1).padStart(2,"0")}${String(now.getUTCDate()).padStart(2,"0")}T${String(now.getUTCHours()).padStart(2,"0")}${String(now.getUTCMinutes()).padStart(2,"0")}${String(now.getUTCSeconds()).padStart(2,"0")}Z`;

    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Clean-Manager//Calendar Feed//KO",
      "CALSCALE:GREGORIAN",
      "METHOD:PUBLISH",
      `X-WR-CALNAME:${icsEscape((calData.label || calData.name || "팀") + " - 클린메니져")}`,
    ];
    visible.forEach(ev => {
      const uid = `${ev.id}-${ev._origDate || ev.start}@cleanmanager.app`;
      lines.push("BEGIN:VEVENT");
      lines.push(`UID:${uid}`);
      lines.push(`DTSTAMP:${dtstamp}`);
      if (ev.allDay) {
        lines.push(`DTSTART;VALUE=DATE:${toIcsDate(ev.start)}`);
        lines.push(`DTEND;VALUE=DATE:${toIcsDate(addDays(ev.end || ev.start, 1))}`);
      } else {
        lines.push(`DTSTART:${toIcsUtc(ev.start, ev.startTime || "09:00")}`);
        lines.push(`DTEND:${toIcsUtc(ev.end || ev.start, ev.endTime || "10:00")}`);
      }
      lines.push(`SUMMARY:${icsEscape(ev.title || "제목 없음")}`);
      if (ev.place) lines.push(`LOCATION:${icsEscape(ev.place)}`);
      if (ev.description) lines.push(`DESCRIPTION:${icsEscape(ev.description)}`);
      lines.push("END:VEVENT");
    });
    lines.push("END:VCALENDAR");

    res.set("Content-Type", "text/calendar; charset=utf-8");
    res.set("Cache-Control", "no-store");
    res.status(200).send(lines.join("\r\n"));
  } catch (e) {
    console.error("[calendarFeed] 오류:", e);
    res.status(500).send("서버 오류가 발생했습니다.");
  }
});

// ── 외부 캘린더 구독 자동 동기화 (반대 방향: 구글/네이버 → 클린메니져) ──────
// calendarFeed()가 "클린메니져 → 외부"로 내보내는 피드라면, 이건 "외부 → 클린메니져"로
// 끌어오는 쪽. 구글 캘린더는 "비공개 주소(iCal 형식)"로 구독용 .ics URL을 주는데, 그 주소는
// 항상 최신 상태를 반환하는 정적 파일이라 서버가 주기적으로 다시 받아오기만 하면 자동 동기화가 된다.
// (네이버는 이런 구독용 URL 자체가 없어 이 방식이 안 통함 — 그래서 여전히 파일 재업로드 방식만 지원)
//
// 팀(cal) 문서의 icsSubscriptionUrl 필드에 구독 URL을 저장해두면:
//   1) syncIcsSubscriptionNow — 저장 직후 즉시 1회 동기화(onCall, 클라이언트에서 호출)
//   2) icsSubscriptionAutoSync — 6시간마다 전체 회사·전체 팀을 돌며 자동 재동기화(onSchedule)
// 두 경로 모두 같은 syncIcsForCal()을 호출해 로직이 한 곳에만 있다.

// webcal:// 은 브라우저/캘린더 앱이 구독 앱을 실행하라는 신호일 뿐 실제 통신은 https와 동일 —
// 서버에서 fetch할 땐 https로 바꿔야 함.
function toFetchableUrl(raw) {
  return String(raw || "").trim().replace(/^webcal:\/\//i, "https://");
}

// 아주 기초적인 SSRF 방지 — 회사 관리자가 입력한 URL을 서버가 대신 요청하는 구조라
// 사내망(로컬호스트/사설대역)을 찌르는 값을 넣는 걸 최소한으로 막는다. 완벽한 차단은 아니고
// (DNS 리바인딩 등은 못 막음) 실수/오남용 방지 수준.
function isBlockedHost(hostname) {
  const h = hostname.toLowerCase();
  return h === "localhost" || h === "127.0.0.1" || h === "::1" ||
    /^10\./.test(h) || /^192\.168\./.test(h) || /^169\.254\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(h);
}

// 한 팀 캘린더의 구독 URL을 받아와 파싱하고, 같은 방식(source: "ics_import")으로 이미
// 가져온 이 팀의 기존 일정과 비교해 upsert + 소프트 삭제한다.
// 클라이언트의 ImportCalendarScreen.handleImport()와 같은 알고리즘(UID로 갱신,
// 구독 쪽에서 사라진 건 소프트 삭제)이되, calId로 범위를 좁혀서 다른 팀이 수동으로
// 올린 파일이나 다른 구독의 일정까지 건드리지 않도록 한 점만 다르다.
async function syncIcsForCal(companyId, calId, rawUrl) {
  const url = toFetchableUrl(rawUrl);
  let hostname;
  try { hostname = new URL(url).hostname; } catch { throw new Error("구독 URL 형식이 올바르지 않습니다."); }
  if (!/^https?:$/.test(new URL(url).protocol)) throw new Error("http(s) 또는 webcal 주소만 지원합니다.");
  if (isBlockedHost(hostname)) throw new Error("허용되지 않는 주소입니다.");

  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`구독 URL 응답 실패 (HTTP ${res.status})`);
  const text = await res.text();
  const parsed = parseIcs(text).filter(ev => ev.icsUid); // UID 없는 항목은 재동기화 추적이 안 돼 건너뜀

  // 구글의 "비공개 주소" 피드는 그 캘린더의 전체 기록(수년 전 것 포함)을 다 담고 있어서
  // 그대로 다 가져오면 안 됨 — 지난 1개월 이전 일정은 제외. 단, "존재 확인"(newUidSet)은
  // 날짜 필터 전 전체 목록으로 해야 한다 — 필터링된 목록만으로 판단하면 예전에 가져온
  // 일정이 그냥 오래돼서 이번엔 toImport에서 빠졌을 뿐인데 "구글에서 지워졌다"고 오판해
  // 매번 소프트 삭제해버리게 된다.
  const cutoff = fmtDate(new Date(Date.now() - 30 * 864e5));
  const newUidSet = new Set(parsed.map(ev => ev.icsUid));
  const toImport = parsed.filter(ev => ev.start >= cutoff);

  const eventsRef = db.collection(`companies/${companyId}/events`);
  const prevSnap = await eventsRef
    .where("source", "==", "ics_import")
    .where("calId", "==", calId)
    .get();
  const staleDocs = prevSnap.docs.filter(d => d.data().status !== "deleted" && !newUidSet.has(d.id));
  const deletedAt = new Date().toISOString();
  await Promise.all(staleDocs.map(d =>
    d.ref.update({ status: "deleted", deletedAt, deletedBy: "ics_subscription" })
  ));

  const prevMap = new Map(prevSnap.docs.map(d => [d.id, d.data()]));
  const trackedFields = ["title", "start", "startTime", "end", "endTime", "allDay", "place", "description"];

  await Promise.all(toImport.map(ev => {
    const { icsUid } = ev;
    const docId = icsUid;
    const existing = prevMap.get(docId);
    const prevRaw = existing?.icsRaw;

    const incoming = {
      title: ev.title,
      start: ev.start,
      startTime: ev.startTime || "09:00",
      end: ev.end || ev.start,
      endTime: ev.endTime || "10:00",
      allDay: ev.allDay || false,
      place: ev.place || "",
      description: ev.description || "",
    };

    const patch = {
      id: docId,
      calId,
      source: "ics_import",
      icsRaw: incoming,
    };

    for (const field of trackedFields) {
      // 사용자가 마지막 동기화 이후 이 필드를 직접 고쳤으면(현재 값이 icsRaw 스냅샷과 다르면)
      // patch에 넣지 않아 merge 시 기존 값을 보존한다. 그 외엔 incoming 값으로 갱신.
      const userEdited = existing && prevRaw && existing[field] !== prevRaw[field];
      if (!userEdited) patch[field] = incoming[field];
    }
    if (!existing) {
      // 실시간(push) 동기화는 반복 일정을 회차별 문서(gcal_…)로 저장한다. ICS로 돌아와 시리즈 문서를
      // 새로 만들 때, 같은 날짜 회차 문서에 앱에서 고친 값이 있으면 이어받는다(전환 때 사용자 수정 유실 방지).
      const inst = [...prevMap.values()].find(d =>
        d.gcalSync?.recurringEventId && d.icsRaw && sanitizeId(d.gcalSync.iCalUID) === docId && d.icsRaw.start === incoming.start);
      if (inst) inheritUserEdits(patch, inst);
    }
    // 구글 실시간(push) 동기화가 지웠던 일정이 ICS로 돌아왔을 때 다시 보이게(push를 끄고 ICS로 복귀하는 경우)
    if (existing?.status === "deleted" && existing.deletedBy === "gcal_push") {
      Object.assign(patch, { status: "active", deletedAt: null, deletedBy: null });
    }

    return eventsRef.doc(docId).set(patch, { merge: true });
  }));

  return { imported: toImport.length, removed: staleDocs.length, skippedOld: parsed.length - toImport.length };
}

// 저장 직후 "지금 바로 동기화" 버튼용 — 결과를 그 자리에서 화면에 보여줄 수 있도록 동기 호출
export const syncIcsSubscriptionNow = onCall({ region: REGION }, async (request) => {
  const { companyId, calId } = request.data || {};
  if (!companyId || !calId) throw new HttpsError("invalid-argument", "companyId/calId가 필요합니다.");

  const calRef = db.doc(`companies/${companyId}/cals/${calId}`);
  const calSnap = await calRef.get();
  if (!calSnap.exists) throw new HttpsError("not-found", "캘린더를 찾을 수 없습니다.");
  const url = calSnap.data()?.icsSubscriptionUrl;
  if (!url) throw new HttpsError("failed-precondition", "구독 URL이 설정되어 있지 않습니다.");
  // 이 팀이 구글 실시간(push) 동기화로 관리 중이면 ICS는 건너뜀(둘이 같은 일정을 동시에 고치지 않도록)
  if (await isPushActive(db, companyId, calId)) return { ok: true, skippedByPush: true, imported: 0, removed: 0 };

  try {
    const result = await syncIcsForCal(companyId, calId, url);
    await calRef.update({ icsSubscriptionLastSyncAt: new Date().toISOString(), icsSubscriptionLastError: null });
    return { ok: true, ...result };
  } catch (e) {
    await calRef.update({ icsSubscriptionLastError: e?.message || String(e) }).catch(() => {});
    throw new HttpsError("internal", e?.message || "동기화 중 오류가 발생했습니다.");
  }
});

// 6시간마다 전체 회사·전체 팀을 돌며 구독 URL이 설정된 캘린더를 재동기화.
// 회사/팀 수가 많지 않은 서비스 규모라 전수 스캔으로 충분 — 늘어나면 그때 인덱싱 검토.
export const icsSubscriptionAutoSync = onSchedule(
  { region: REGION, schedule: "0 */6 * * *", timeZone: "Asia/Seoul" },
  async () => {
    const companiesSnap = await db.collection("companies").get();
    const log = [];
    for (const companyDoc of companiesSnap.docs) {
      if (companyDoc.data()?.status === "deleted") continue;
      const calsSnap = await db.collection(`companies/${companyDoc.id}/cals`).get();
      for (const calDoc of calsSnap.docs) {
        const url = calDoc.data()?.icsSubscriptionUrl;
        if (!url) continue;
        if (await isPushActive(db, companyDoc.id, calDoc.id)) {
          log.push(`${companyDoc.id}/${calDoc.id}: 구글 실시간 동기화 사용 중 — ICS 건너뜀`);
          continue;
        }
        try {
          const result = await syncIcsForCal(companyDoc.id, calDoc.id, url);
          await calDoc.ref.update({ icsSubscriptionLastSyncAt: new Date().toISOString(), icsSubscriptionLastError: null });
          log.push(`${companyDoc.id}/${calDoc.id}: 가져옴 ${result.imported} 삭제 ${result.removed}`);
        } catch (e) {
          await calDoc.ref.update({ icsSubscriptionLastError: e?.message || String(e) }).catch(() => {});
          log.push(`${companyDoc.id}/${calDoc.id}: 오류 ${e?.message || e}`);
        }
      }
    }
    console.log(`[icsSubscriptionAutoSync] ${log.join(" | ")}`);
  }
);

// ── 구글 캘린더 실시간(push) 동기화 ─────────────────────────────────────────
// 위 ICS 구독 자동 동기화(6시간 폴링)를 대체할 새 경로. Google Calendar API의 events.watch 채널로
// 변경 알림을 받아 syncToken 증분 동기화를 돌린다. 기본값 꺼짐 — 전역 스위치(gcalConfig/global)와
// 팀별 스위치(gcalCalendars/{회사ID}__{팀ID}.enabled)가 둘 다 켜진 팀만 이 경로를 쓰고,
// 그 팀은 ICS 자동 동기화가 건너뛴다. 끄면 즉시 ICS로 복귀. 설계·배포 절차: docs/calendar-push-sync.md
const GCAL_OAUTH_CLIENT_ID     = defineSecret("GCAL_OAUTH_CLIENT_ID");
const GCAL_OAUTH_CLIENT_SECRET = defineSecret("GCAL_OAUTH_CLIENT_SECRET");
const GCAL_TOKEN_KEY           = defineSecret("GCAL_TOKEN_KEY");        // refresh token 암호화 키
const GCAL_ADMIN_PASSPHRASE    = defineSecret("GCAL_ADMIN_PASSPHRASE"); // 관리 페이지 패스프레이즈
const GCAL_SECRETS = [GCAL_OAUTH_CLIENT_ID, GCAL_OAUTH_CLIENT_SECRET, GCAL_TOKEN_KEY];

// 함수 공개 주소. 기본은 cloudfunctions.net 주소(2세대 함수도 이 주소로 호출 가능),
// 필요하면 functions/.env 의 GCAL_PUBLIC_BASE_URL 로 바꿀 수 있다(비밀값 아님).
function gcalBaseUrl() {
  const project = process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT;
  return (process.env.GCAL_PUBLIC_BASE_URL || `https://${REGION}-${project}.cloudfunctions.net`).replace(/\/$/, "");
}

function gcalDeps() {
  const base = gcalBaseUrl();
  return {
    db,
    google: createGoogleClient({ clientId: GCAL_OAUTH_CLIENT_ID.value(), clientSecret: GCAL_OAUTH_CLIENT_SECRET.value() }),
    clientId: GCAL_OAUTH_CLIENT_ID.value(),
    tokenKey: GCAL_TOKEN_KEY.value(),
    now: Date.now,
    webhookUrl: `${base}/gcalWebhook`,
    adminBaseUrl: `${base}/gcalAdmin`,
    redirectUri: `${base}/gcalAdmin/oauth/callback`,
  };
}

// 구글이 일정 변경 알림을 보내는 주소. 채널 ID/토큰/리소스 ID 헤더를 검증한 뒤 증분 동기화.
export const gcalWebhook = onRequest(
  { region: REGION, secrets: GCAL_SECRETS, timeoutSeconds: 120, memory: "256MiB" },
  async (req, res) => {
    if (req.method !== "POST") { res.status(405).send(""); return; }
    try {
      const r = await handleWebhook(gcalDeps(), req.headers);
      res.status(r.httpStatus).send("");
    } catch (e) {
      // 검증·동기화 밖의 예기치 못한 오류 — 500이면 구글이 잠시 뒤 재시도한다
      console.error("[gcalWebhook] 오류:", e?.message || e);
      res.status(500).send("");
    }
  }
);

// 운영자용 관리 페이지(구글 계정 연결, 켜기/끄기, 상태 확인). 패스프레이즈로 보호.
export const gcalAdmin = onRequest(
  { region: REGION, secrets: [...GCAL_SECRETS, GCAL_ADMIN_PASSPHRASE], timeoutSeconds: 300 },
  async (req, res) => {
    const r = await handleAdmin({ ...gcalDeps(), passphrase: GCAL_ADMIN_PASSPHRASE.value() }, {
      method: req.method, path: req.path, body: req.body, query: req.query,
    });
    res.set("Cache-Control", "no-store");
    res.set("X-Frame-Options", "DENY");
    if (r.redirect) { res.redirect(r.status || 303, r.redirect); return; }
    res.status(r.status).type("html").send(r.html);
  }
);

// 매시간: 채널 만료 전 자동 갱신 + 알림 누락 대비 안전망 동기화(하루 1번은 전체 재동기화).
export const gcalMaintenance = onSchedule(
  { region: REGION, schedule: "15 * * * *", timeZone: "Asia/Seoul", secrets: GCAL_SECRETS, timeoutSeconds: 540 },
  async () => { await runMaintenance(gcalDeps()); }
);

export { confirmMonthlySettlement } from "./lib/settlementApi.js";
import { settlementMemo } from './lib/settlementMemo.js';

export const eventSettlementMemo = onCall({region:REGION}, async request => {
  const principal = await verifyAppPrincipal(db,request.auth?.token).catch(error => {
    if (error instanceof AppAuthError) throw new HttpsError(error.code,error.message);
    throw error;
  });
  if (principal.kind !== 'admin' || request.data?.companyId !== principal.user.companyId)
    throw new HttpsError('permission-denied','회사 관리자만 사용할 수 있습니다.');
  return settlementMemo(db,principal.user.companyId,request.data);
});
