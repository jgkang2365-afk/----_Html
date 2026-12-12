import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildPlanningSnapshot } from "../lib/preliminary-survey-v2/reverse-planner/snapshot";
import { adminOverrideSourceChanged, isAdminExplicitOverridePlan } from "../lib/preliminary-survey-v2/reverse-planner/admin-override-protection";
import { candidateDates } from "../lib/preliminary-survey-v2/reverse-planner/candidate-dates";
import { sourceFingerprint } from "../lib/preliminary-survey-v2/reverse-planner/fingerprint";
import { workingDaysBefore } from "../lib/preliminary-survey-v2/calendar";
import {
  resolveAutomaticMeasurementAssignments,
  withAutomaticMeasurementAssignments,
} from "../lib/preliminary-survey-v2/reverse-planner/automatic-measurement-assignment";
import { normalizePublicSampleCodes } from "../lib/preliminary-survey-v2/reverse-planner/public-sample-code";
import { prepareAdminMeasurementEdit } from "../lib/preliminary-survey-v2/reverse-planner/admin-measurement-edit";
import { planPreliminarySurveyGivenFixedAssignments, rankedCandidatesForTarget, validateCandidateHardRules } from "../lib/preliminary-survey-v2/reverse-planner/solver";
import {
  PRELIMINARY_SURVEY_CANONICAL_SHA,
  REVERSE_PLANNER_VERSION,
  type PlannerTarget,
  type PlanningSnapshot,
} from "../lib/preliminary-survey-v2/reverse-planner/types";

const users = [
  { id: 1, name: "강종구", active: true, experienced: false, baseCode: "C" },
  { id: 2, name: "이태환", active: true, experienced: true, baseCode: "A" },
  { id: 3, name: "고유빈", active: true, experienced: false, baseCode: "F" },
  { id: 4, name: "한기문", active: true, experienced: true, baseCode: "B" },
  { id: 5, name: "이주형", active: true, experienced: true, baseCode: "D" },
  { id: 6, name: "김민영", active: true, experienced: false, baseCode: "G" },
];

function target(overrides: Partial<PlannerTarget> = {}): PlannerTarget {
  return {
    id: 10,
    code: "H0527",
    name: "회귀 사업장",
    address: "대전 A",
    businessType: "existing",
    days: [{ date: "2026-09-16", collaboratorUserIds: [1], reportWriterUserId: 1 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 1, confirmedAt: "x", updatedAt: "x" }],
    existingPlan: null,
    ...overrides,
  };
}

function fixture(overrides: Partial<PlanningSnapshot> = {}): PlanningSnapshot {
  return {
    canonicalSha: PRELIMINARY_SURVEY_CANONICAL_SHA,
    plannerVersion: REVERSE_PLANNER_VERSION,
    users,
    targets: [target()],
    scheduleBlocks: [],
    routeEvidence: [],
    writingCounters: {},
    existingSurveyOccupancy: [],
    actualMeasurementOccupancy: [],
    existingPublicSampleAssignments: [],
    ...overrides,
  };
}

const resultFor = (snapshot: PlanningSnapshot, targetId = 10) =>
  planPreliminarySurveyGivenFixedAssignments(snapshot).results.find((result) => result.targetId === targetId)!;

test("일정 이동은 유효한 기존 예비조사 값을 재검증해 유지하고 stale assignment를 fingerprint에 포함한다", () => {
  const oldAssignment = { id: "old-485", measurementDate: "2026-12-01", assigneeUserId: 4,
    surveyCode: "B", publicSampleCode: "BB", updatedAt: "2026-12-01T00:00:00Z" };
  const moved = target({
    id: 485, code: "H0485",
    days: [{ date: "2026-12-10", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 485, measurementDate: "2026-12-10", assigneeUserId: 4,
      confirmedAt: "automatic-preview", updatedAt: "automatic-preview", origin: "automatic" }],
    existingPlan: {
      id: "plan-485", preliminaryDate: "2026-11-23", surveyMethod: "phone",
      participantUserIds: [4], responsibleUserId: 4, reviewerUserId: null,
      protected: false, updatedAt: "2026-12-01T00:00:00Z", assignments: [],
      staleAssignments: [oldAssignment],
    },
  });
  const snapshot = fixture({ targets: [moved] });
  const result = resultFor(snapshot, 485);
  assert.equal(result.decision, "AUTO_ASSIGNED");
  assert.equal(result.mutation, "REPLACE");
  assert.equal(result.candidate?.preliminaryDate, "2026-11-23");
  assert.deepEqual(result.candidate?.participantUserIds, [4]);
  assert.deepEqual(result.candidate?.reasons, ["REUSE_EXISTING_PRELIMINARY"]);
  assert.notEqual(sourceFingerprint(snapshot), sourceFingerprint(fixture({ targets: [{
    ...moved, existingPlan: { ...moved.existingPlan!, staleAssignments: [{ ...oldAssignment,
      updatedAt: "2026-12-02T00:00:00Z" }] },
  }] })));
  const mixed = target({ ...moved, existingPlan: {
    ...moved.existingPlan!, assignments: [{ measurementDate: "2026-12-10", assigneeUserId: 4,
      surveyCode: "B", publicSampleCode: "B", updatedAt: "2026-12-01T00:00:00Z" }],
  } });
  const mixedResult = resultFor(fixture({ targets: [mixed] }), 485);
  assert.equal(mixedResult.mutation, "REPLACE", "현행 날짜가 맞아도 stale 행은 저장에서 제거해야 한다");
  assert.equal(mixedResult.candidate?.preliminaryDate, "2026-11-23");
  const differentAssignee = target({ ...moved, existingPlan: {
    ...moved.existingPlan!, staleAssignments: [{ ...oldAssignment, assigneeUserId: 2 }],
  } });
  assert.notEqual(resultFor(fixture({ targets: [differentAssignee] }), 485).candidate?.preliminaryDate,
    "2026-11-23");
});

test("무효화 이력은 활성 배정이 아니며 같은 예비조사 계획의 재사용에만 참고한다", () => {
  const moved = target({
    id: 485, code: "H0485",
    days: [{ date: "2026-12-10", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 485, measurementDate: "2026-12-10", assigneeUserId: 4,
      confirmedAt: "new", updatedAt: "new" }],
    existingPlan: {
      id: "plan-485", preliminaryDate: "2026-11-23", surveyMethod: "phone",
      participantUserIds: [4], responsibleUserId: 4, reviewerUserId: null,
      protected: false, updatedAt: "2026-12-01T00:00:00Z", assignments: [],
      invalidatedAssigneeUserIds: [4],
    },
  });
  const snapshot = fixture({ targets: [moved] });
  const result = resultFor(snapshot, 485);
  assert.equal(result.decision, "AUTO_ASSIGNED");
  assert.equal(result.mutation, "REPLACE");
  assert.equal(result.candidate?.preliminaryDate, "2026-11-23");
  assert.deepEqual(result.candidate?.reasons, ["REUSE_EXISTING_PRELIMINARY"]);
  assert.deepEqual(result.fixedAssignments.map(a => a.measurementDate), ["2026-12-10"]);
  assert.deepEqual(result.publicSampleAssignments.map(a => a.measurementDate), ["2026-12-10"]);
  const different = target({ ...moved, existingPlan: {
    ...moved.existingPlan!, invalidatedAssigneeUserIds: [2],
  } });
  assert.notEqual(sourceFingerprint(snapshot), sourceFingerprint(fixture({ targets: [different] })));
  assert.notEqual(resultFor(fixture({ targets: [different] }), 485).candidate?.preliminaryDate, "2026-11-23");
  const unconfirmed = target({ ...moved, fixedAssignments: [] });
  assert.equal(resultFor(fixture({ targets: [unconfirmed] }), 485).reason, "FIXED_ASSIGNEE_NOT_CONFIRMED");
});

test("다일 새 날짜만 추가되면 유효한 유선 예비조사일을 유지한다", () => {
  const added = target({
    id: 486, code: "H0486",
    days: [
      { date: "2026-12-10", collaboratorUserIds: [4], reportWriterUserId: 4 },
      { date: "2026-12-14", collaboratorUserIds: [4], reportWriterUserId: 4 },
    ],
    fixedAssignments: ["2026-12-10", "2026-12-14"].map((date) => ({
      targetId: 486, measurementDate: date, assigneeUserId: 4,
      confirmedAt: "automatic-preview", updatedAt: "automatic-preview", origin: "automatic" as const,
    })),
    existingPlan: {
      id: "plan-486", preliminaryDate: "2026-11-23", surveyMethod: "phone",
      participantUserIds: [4], responsibleUserId: 4, reviewerUserId: null,
      protected: false, updatedAt: "2026-12-01T00:00:00Z",
      assignments: [{ measurementDate: "2026-12-10", assigneeUserId: 4,
        surveyCode: "B", publicSampleCode: "B", updatedAt: "2026-12-01T00:00:00Z" }],
    },
  });
  const result = resultFor(fixture({ targets: [added] }), 486);
  assert.equal(result.decision, "AUTO_ASSIGNED");
  assert.equal(result.mutation, "REPLACE");
  assert.equal(result.candidate?.preliminaryDate, "2026-11-23");
  assert.deepEqual(result.candidate?.reasons, ["REUSE_EXISTING_PRELIMINARY"]);
});

test("찐확정 공시료 관리자 수정은 이전·신규 그룹 영향을 계산하고 자동 후보를 fixed 원천으로 취급하지 않는다", () => {
  const date = "2026-09-21";
  const plan = (id: number, assigneeUserId: number, code: string) => ({
    id: `00000000-0000-0000-0000-${String(id).padStart(12, "0")}`,
    preliminaryDate: "2026-09-11", surveyMethod: "phone" as const,
    participantUserIds: [assigneeUserId], responsibleUserId: assigneeUserId,
    reviewerUserId: null, protected: true, updatedAt: "2026-09-10T00:00:00Z",
    assignments: [{ measurementDate: date, assigneeUserId,
      surveyCode: users.find((user) => user.id === assigneeUserId)!.baseCode!, publicSampleCode: code,
      updatedAt: "2026-09-10T00:00:00Z" }],
  });
  const original = target({ id: 176, code: "H0176", days: [{ date, collaboratorUserIds: [3, 5], reportWriterUserId: 3 }],
    fixedAssignments: [{ targetId: 176, measurementDate: date, assigneeUserId: 3,
      confirmedAt: "automatic", updatedAt: "automatic", origin: "automatic" }], existingPlan: plan(176, 3, "F") });
  const next = target({ id: 215, code: "H0215", days: [{ date, collaboratorUserIds: [3], reportWriterUserId: 3 }],
    fixedAssignments: [], existingPlan: plan(215, 3, "FF") });
  const fixtureTarget = target({ id: 9901, code: "ZT9901", days: [{ date, collaboratorUserIds: [5], reportWriterUserId: 5 }],
    fixedAssignments: [], existingPlan: plan(9901, 5, "D") });
  const snapshot = fixture({ targets: [original, next, fixtureTarget] });
  const result = prepareAdminMeasurementEdit(snapshot, original, [{ measurementDate: date, assigneeUserId: 5 }]);
  assert.ok(!("error" in result));
  if ("error" in result) return;
  assert.deepEqual(result.sourceFixed, []);
  assert.deepEqual(result.impacts.map((item) => [item.businessCode, item.beforeCode, item.afterCode]),
    [["H0176", "F", "D"], ["H0215", "FF", "F"], ["ZT9901", "D", "DD"]]);
  assert.deepEqual(result.assignments.map((item) => item.public_sample_code), ["D"]);
  const protectedResult = prepareAdminMeasurementEdit(fixture({ targets: [original, { ...next, historicalProtected: true }, fixtureTarget] }),
    original, [{ measurementDate: date, assigneeUserId: 5 }]);
  assert.ok("error" in protectedResult);
});

test("Golden 6인은 Production/Canonical의 경력 여부와 base code를 사용한다", () => {
  assert.deepEqual(users.map(({ name, experienced, baseCode }) => [name, experienced, baseCode]), [
    ["강종구", false, "C"], ["이태환", true, "A"], ["고유빈", false, "F"],
    ["한기문", true, "B"], ["이주형", true, "D"], ["김민영", false, "G"],
  ]);
});

for (const [noviceId, reviewerId, label] of [[1, 2, "강종구 → 이태환"], [3, 5, "고유빈 → 이주형"], [6, 4, "김민영 → 한기문"]] as const) {
  test(`${label} reviewer preference 방향`, () => {
    const input = fixture({ targets: [target({
      days: [{ date: "2026-09-16", collaboratorUserIds: [noviceId], reportWriterUserId: noviceId }],
      fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: noviceId, confirmedAt: "x", updatedAt: "x" }],
    })] });
    const candidate = resultFor(input).candidate!;
    assert.equal(candidate.responsibleUserId, noviceId);
    assert.equal(candidate.reviewerUserId, reviewerId);
  });
}

test("H0274 기존업체 유선은 작성 카운터가 높아도 경력 측정자 한기문 단독을 우선한다", () => {
  const hanmi = target({ id: 274, code: "H0274", name: "한미타올", days: [{ date: "2026-10-07", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 274, measurementDate: "2026-10-07", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  const snapshot = fixture({ targets: [hanmi], writingCounters: { "4": 50, "6": 0 } });
  const candidates = rankedCandidatesForTarget(snapshot, hanmi);
  assert.ok(candidates.some((candidate) => candidate.participantUserIds.length === 2 && candidate.participantUserIds.includes(6)));
  const selected = resultFor(snapshot, 274).candidate!;
  assert.deepEqual(selected.participantUserIds, [4]);
  assert.equal(selected.responsibleUserId, 4);
  assert.equal(selected.writerUserId, 4);
  assert.equal(selected.reviewerUserId, null);
});

test("H0537 타기관 신규는 경력 실제측정자 한기문 단독 방문을 우선한다", () => {
  const h0537 = target({ id: 537, code: "H0537", name: "삼원피에치", businessType: "external_new",
    days: [{ date: "2026-10-12", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 537, measurementDate: "2026-10-12", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  const chosen = resultFor(fixture({ targets: [h0537], writingCounters: { "4": 100 } }), 537).candidate!;
  assert.deepEqual(chosen.participantUserIds, [4]);
  assert.equal(chosen.responsibleUserId, 4);
  assert.equal(chosen.writerUserId, 4);
  assert.equal(chosen.reviewerUserId, null);
});

test("방문 후보는 유선 reviewer 선호 매핑으로 한기문 조합을 가산하지 않는다", () => {
  const field = target({ businessType: "external_new",
    days: [{ date: "2026-10-12", collaboratorUserIds: [6], reportWriterUserId: 6 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-10-12", assigneeUserId: 6, confirmedAt: "x", updatedAt: "x" }] });
  const candidates = rankedCandidatesForTarget(fixture({ targets: [field] }), field);
  const date = candidates[0].preliminaryDate;
  const withLee = candidates.find((item) => item.preliminaryDate === date && item.reviewerUserId === 2)!;
  const withHan = candidates.find((item) => item.preliminaryDate === date && item.reviewerUserId === 4)!;
  assert.equal(withLee.objective[5], withHan.objective[5]);
});

test("경력 측정자 단독이 일정상 불가하면 허용된 경력+비경력 방문 조합을 탐색한다", () => {
  const field = target({ businessType: "external_new",
    days: [
      { date: "2026-10-12", collaboratorUserIds: [4], reportWriterUserId: 4 },
      { date: "2026-10-13", collaboratorUserIds: [6], reportWriterUserId: 6 },
    ],
    fixedAssignments: [
      { targetId: 10, measurementDate: "2026-10-12", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" },
      { targetId: 10, measurementDate: "2026-10-13", assigneeUserId: 6, confirmedAt: "x", updatedAt: "x" },
    ] });
  const dates = candidateDates("2026-10-12", "external_new");
  const scheduleBlocks = [...dates.primary, ...dates.fallback].map((date) =>
    ({ userId: 4, startDate: date, endDate: date }));
  const selected = resultFor(fixture({ targets: [field], scheduleBlocks })).candidate!;
  assert.equal(selected.responsibleUserId, 6);
  assert.equal(selected.participantUserIds.length, 2);
  assert.notEqual(selected.reviewerUserId, 4);
});

test("측정일 연계 방문은 정상 날짜보다 뒤이며 60분 이하 검증 시에만 마지막 후보가 된다", () => {
  const visitDate = candidateDates("2026-10-12", "external_new").primary[0];
  const h0537 = target({ id: 537, code: "H0537", businessType: "external_new", address: "충남 천안시 B",
    days: [{ date: "2026-10-12", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 537, measurementDate: "2026-10-12", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  const occupancy = { targetId: 125, businessCode: "H0125", address: "충남 천안시 A", date: visitDate,
    participantUserIds: [4] };
  const evidence = { date: visitDate, leftTargetId: 125, rightTargetId: 537, sameAddress: false,
    durationMinutes: 42, provider: "vehicle", capturedAt: "x" };
  const base = fixture({ targets: [h0537], actualMeasurementOccupancy: [occupancy], routeEvidence: [evidence] });
  assert.notEqual(resultFor(base, 537).candidate?.preliminaryDate, visitDate);
  const allDates = candidateDates("2026-10-12", "external_new");
  const otherDates = [...allDates.primary, ...allDates.fallback].filter((date) => date !== visitDate);
  const onlyVisit = { ...base, scheduleBlocks: otherDates.flatMap((date) => [4, 6].map((userId) =>
    ({ userId, startDate: date, endDate: date }))) };
  assert.equal(resultFor(onlyVisit, 537).candidate?.preliminaryDate, visitDate);
  assert.ok(resultFor(onlyVisit, 537).candidate?.reasons.includes("MEASUREMENT_DAY_VISIT_FALLBACK"));
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [] }, 537).candidate, null);
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [],
    actualMeasurementOccupancy: [{ ...occupancy, address: h0537.address }] }, 537)
    .candidate?.preliminaryDate, visitDate);
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [{ ...evidence, durationMinutes: 61 }] }, 537).candidate, null);
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [{ ...evidence, durationMinutes: null,
    provider: "route_unavailable" }] }, 537).candidate, null);
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [{ ...evidence, durationMinutes: 20,
    provider: "route_unavailable" }] }, 537).candidate, null);
  assert.equal(resultFor({ ...onlyVisit, routeEvidence: [{ ...evidence, durationMinutes: 20 }] }, 537)
    .candidate?.preliminaryDate, visitDate);
  assert.equal(resultFor({ ...onlyVisit, actualMeasurementOccupancy: [occupancy,
    { ...occupancy, targetId: 466, businessCode: "H0466", address: "충남 천안시 C" }] }, 537).candidate, null);
  assert.equal(resultFor({ ...onlyVisit, existingSurveyOccupancy: [{ targetId: 466, businessCode: "H0466",
    address: "충남 천안시 C", preliminaryDate: visitDate, surveyMethod: "field", participantUserIds: [4],
    responsibleUserId: 4, reviewerUserId: null, writerUserId: 4, protected: false }] }, 537).candidate, null);
});

test("경력 측정자 단독이 불가 일정으로 막히면 기존 유선 경력 reviewer 조합을 탐색한다", () => {
  const hanmi = target({ id: 274, code: "H0274", days: [{ date: "2026-10-07", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 274, measurementDate: "2026-10-07", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  const snapshot = fixture({ targets: [hanmi], scheduleBlocks: [{ userId: 4, startDate: "2026-08-01", endDate: "2026-10-06" }] });
  const selected = resultFor(snapshot, 274).candidate!;
  assert.equal(selected.participantUserIds.length, 2);
  assert.equal(selected.reviewerUserId, 4);
  assert.notEqual(selected.responsibleUserId, 4);
});

test("H0248 비경력 측정자 김민영은 responsible와 작성자이며 한기문이 reviewer다", () => {
  const ys = target({ id: 248, code: "H0248", days: [{ date: "2026-10-07", collaboratorUserIds: [6], reportWriterUserId: 6 }],
    fixedAssignments: [{ targetId: 248, measurementDate: "2026-10-07", assigneeUserId: 6, confirmedAt: "x", updatedAt: "x" }] });
  const selected = resultFor(fixture({ targets: [ys] }), 248).candidate!;
  assert.deepEqual(selected.participantUserIds, [4, 6]);
  assert.equal(selected.responsibleUserId, 6);
  assert.equal(selected.writerUserId, 6);
  assert.equal(selected.reviewerUserId, 4);
});

test("H0274 저장된 가확정 조합은 유지하되 관리자 정상 수정안은 한기문 단독으로 검증·교체할 수 있다", () => {
  const hanmi = target({ id: 274, code: "H0274", days: [{ date: "2026-10-07", collaboratorUserIds: [4], reportWriterUserId: 4 }],
    fixedAssignments: [{ targetId: 274, measurementDate: "2026-10-07", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }],
    existingPlan: { id: "stored-H0274", preliminaryDate: "2026-09-23", surveyMethod: "phone",
      participantUserIds: [4, 6], responsibleUserId: 6, reviewerUserId: 4, protected: false, updatedAt: "x",
      assignments: [{ measurementDate: "2026-10-07", assigneeUserId: 4, surveyCode: "B", publicSampleCode: "B" }] } });
  const snapshot = fixture({ targets: [hanmi] });
  assert.equal(resultFor(snapshot, 274).mutation, "KEEP_EXISTING");
  const solo = rankedCandidatesForTarget(snapshot, hanmi).find((candidate) => candidate.preliminaryDate === "2026-09-23"
    && candidate.participantUserIds.length === 1 && candidate.participantUserIds[0] === 4)!;
  assert.deepEqual(validateCandidateHardRules(snapshot, hanmi, solo), []);
  const adjusted = planPreliminarySurveyGivenFixedAssignments(snapshot, { forcedCandidates: new Map([[274, solo]]) });
  assert.equal(adjusted.results[0].decision, "AUTO_ASSIGNED");
  assert.equal(adjusted.results[0].mutation, "REPLACE");
  assert.equal(adjusted.results[0].candidate?.responsibleUserId, 4);
  assert.equal(adjusted.results[0].candidate?.reviewerUserId, null);
  assert.deepEqual(adjusted.results[0].candidate?.participantUserIds, [4]);
  const locked = planPreliminarySurveyGivenFixedAssignments({ ...snapshot, targets: [{ ...hanmi, protected: true }] },
    { forcedCandidates: new Map([[274, solo]]) });
  assert.equal(locked.results[0].decision, "MANUAL_REQUIRED");
  assert.equal(locked.results[0].reason, "PROTECTED_PLAN_REQUIRES_REVIEW");
});

test("가확정 목록 수정은 관리자만 노출하고 서버는 단일 대상·잠금 상태를 재확인한다", () => {
  const list = readFileSync("components/features/PreliminarySurveyV2Plans.tsx", "utf8");
  const editor = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  const api = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(list, /isAdmin && row\.hasPersistedPlan && \(row\.locked \|\| row\.status === "provisional"\)/);
  assert.match(list, /row\.locked \? "관리자 수정" : "수정"/);
  assert.match(list, /initialTargetId=\{editingRow\?\.targetId/);
  assert.match(editor, /persistedFirst \? plan\?\.participantUserIds/);
  assert.match(editor, /persistedFirst \? plan\?\.preliminaryDate/);
  assert.match(editor, /action: "validate_adjustment"/);
  assert.match(api, /session\.role !== "관리자"/);
  assert.match(api, /!scopedTarget\?\.existingPlan \|\| scopedTarget\.protected/);
  assert.match(api, /applicable\.length !== 1/);
  assert.match(api, /body\.action === "validate_admin_edit" \|\| body\.action === "save_admin_edit"/);
  assert.match(api, /!target\?\.trueConfirmed \|\| !target\.existingPlan/);
});

test("유선 reviewer 불가 일정은 차단하지 않고, 비활성 reviewer면 다른 경력자를 탐색한다", () => {
  const input = fixture({ scheduleBlocks: [{ userId: 2, startDate: "2026-08-01", endDate: "2026-09-30" }] });
  assert.equal(resultFor(input).candidate?.reviewerUserId, 2);
  const inactivePreferred = fixture({ users: users.map((user) => user.id === 2 ? { ...user, active: false } : user) });
  assert.equal(resultFor(inactivePreferred).candidate?.reviewerUserId, 4);
});

test("비경력자 단독은 AUTO 후보가 아니며 경력+비경력 작성자는 비경력자다", () => {
  const input = fixture();
  const candidate = resultFor(input).candidate!;
  assert.deepEqual(new Set(candidate.participantUserIds), new Set([1, 2]));
  assert.equal(candidate.responsibleUserId, 1);
  assert.equal(candidate.writerUserId, 1);
  assert.equal(candidate.reviewerUserId, 2);
  assert.ok(validateCandidateHardRules(input, input.targets[0], { ...candidate, participantUserIds: [1], reviewerUserId: null })
    .includes("INVALID_SURVEYOR_ROLE_COMBINATION"));
});

test("공시료 담당자가 예비조사자에 포함되어야 하며 참여자·보고서 담당자만 일치하면 실패한다", () => {
  const input = fixture({ targets: [target({
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 1, confirmedAt: "x", updatedAt: "x" }],
  })] });
  const participantOnly = { preliminaryDate: "2026-08-20", surveyMethod: "phone" as const, participantUserIds: [2], responsibleUserId: 2, reviewerUserId: null, writerUserId: 2, objective: [0, 0, 0, 0, 0, 0, 0, 0] as const, reasons: [] };
  assert.ok(validateCandidateHardRules(input, input.targets[0], participantOnly).includes("MEASUREMENT_ASSIGNEE_INTERSECTION_REQUIRED"));
  assert.ok(resultFor(input).candidate?.participantUserIds.includes(1));
});

test("다일은 전체 날짜의 공시료 담당자 집합 중 한 명 포함이면 통과한다", () => {
  const input = fixture({ targets: [target({
    days: [
      { date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 },
      { date: "2026-09-17", collaboratorUserIds: [5], reportWriterUserId: 5 },
    ],
    fixedAssignments: [
      { targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" },
      { targetId: 10, measurementDate: "2026-09-17", assigneeUserId: 5, confirmedAt: "x", updatedAt: "x" },
    ],
  })] });
  const candidate = resultFor(input).candidate!;
  assert.ok(candidate.participantUserIds.includes(2) || candidate.participantUserIds.includes(5));
  assert.ok(validateCandidateHardRules(input, input.targets[0], { ...candidate, participantUserIds: [4], responsibleUserId: 4, reviewerUserId: null, writerUserId: 4 })
    .includes("MEASUREMENT_ASSIGNEE_INTERSECTION_REQUIRED"));
});

test("공시료 담당자만 예비조사자에 포함되면 자동 후보로 허용한다", () => {
  const input = fixture({ targets: [target({
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 1, confirmedAt: "x", updatedAt: "x" }],
  })] });
  const candidate = resultFor(input).candidate!;
  assert.ok(candidate.participantUserIds.includes(1));
});

test("경력자 단독은 본인이 작성한다", () => {
  const input = fixture({ users: users.map((user) => user.experienced ? user : { ...user, active: false }), targets: [target({
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" }],
  })] });
  const candidate = resultFor(input).candidate!;
  assert.deepEqual(candidate.participantUserIds, [2]);
  assert.equal(candidate.writerUserId, 2);
  assert.equal(candidate.reviewerUserId, null);
});

test("기존 assignment는 fixed confirmation으로 승격하지 않는다", () => {
  const input = fixture();
  input.targets[0].fixedAssignments = [];
  input.targets[0].existingPlan = { id: "old", preliminaryDate: "2026-08-20", surveyMethod: "phone",
    participantUserIds: [2, 1], responsibleUserId: 1, reviewerUserId: 2, protected: false, updatedAt: "x",
    assignments: [{ measurementDate: "2026-09-15", assigneeUserId: 1, surveyCode: "C", publicSampleCode: null }] };
  assert.equal(resultFor(input).reason, "FIXED_ASSIGNEE_NOT_CONFIRMED");
});

test("고정값이 없는 기본 자동모드는 계산용 측정자를 만들되 fixed confirmation으로 위장하지 않는다", () => {
  const input = fixture({ targets: [target({ fixedAssignments: [] })] });
  const resolved = withAutomaticMeasurementAssignments(input);
  const [assignment] = resolved.targets[0].fixedAssignments;
  assert.equal(input.targets[0].fixedAssignments.length, 0);
  assert.equal(assignment.origin, "automatic");
  assert.equal(resultFor(resolved).decision, "AUTO_ASSIGNED");
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(route, /fixed\.origin !== "automatic"/);
});

test("6개 자동 대상은 6명에게 첫 순환으로 하나씩 배정한다", () => {
  const targets = users.map((_, index) => target({
    id: 10 + index,
    code: `H00${10 + index}`,
    address: `대전 ${index}`,
    fixedAssignments: [],
  }));
  const resolved = withAutomaticMeasurementAssignments(fixture({ targets }));
  const automatic = resolved.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic");
  assert.equal(automatic.length, 6);
  assert.equal(new Set(automatic.map((item) => item.assigneeUserId)).size, 6);
});

test("동일주소 2건도 가능한 서로 다른 담당자에게 배정하며 route API를 호출하지 않는다", async () => {
  const targets = [
    target({ id: 10, code: "H0081",
    address: "대전광역시 유성구 복용동로 35",
      days: [{ date: "2026-09-16", collaboratorUserIds: [5], reportWriterUserId: 3 }], fixedAssignments: [] }),
    target({ id: 11, code: "H0084",
      address: "대전광역시 유성구 복용동로 35",
      days: [{ date: "2026-09-16", collaboratorUserIds: [3], reportWriterUserId: 3 }], fixedAssignments: [] }),
  ];
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets }), {
    routes: { async between() {
      calls += 1;
      return { source: "vehicle", durationMinutes: 1, distanceKm: 0, sameRegion: true };
    } },
  });
  const automatic = resolved.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic");
  assert.equal(calls, 0);
  assert.equal(resolved.requiredPairs, 0);
  assert.equal(new Set(automatic.map((item) => item.assigneeUserId)).size, 2);
  assert.equal(Math.max(...users.map((user) => automatic.filter((item) => item.assigneeUserId === user.id).length)), 1);
  assert.equal(normalizePublicSampleCodes({ targets: resolved.snapshot.targets, users })
    .every((item) => item.publicSampleCode.length === 1), true);
  const reversed = await resolveAutomaticMeasurementAssignments(fixture({ targets: [...targets].reverse() }), {
    routes: { async between() { throw new Error("동일주소 route 호출 금지"); } },
  });
  assert.deepEqual(reversed.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic").map((item) => [item.targetId, item.assigneeUserId]).sort(),
   automatic.map((item) => [item.targetId, item.assigneeUserId]).sort());
});

test("13개 batch도 정상 12건을 보존하고 자동 3건째 대상만 확인 필요로 남긴다", () => {
  const targets = Array.from({ length: 13 }, (_, index) => {
    const assignee = users[index % users.length];
    return target({
      id: 100 + index,
      code: `QA${String(index + 1).padStart(2, "0")}`,
      address: "대전 동일주소",
      days: [{ date: "2026-10-16", collaboratorUserIds: [assignee.id], reportWriterUserId: assignee.id }],
      fixedAssignments: index < 12 ? [{
        targetId: 100 + index,
        measurementDate: "2026-10-16",
        assigneeUserId: assignee.id,
        confirmedAt: "automatic-preview",
        updatedAt: "automatic-preview",
        origin: "automatic",
      }] : [],
      automaticAssignmentIssue: index === 12 ? "MEASUREMENT_ASSIGNMENT_THIRD_REQUIRES_OVERRIDE" : undefined,
    });
  });
  const output = planPreliminarySurveyGivenFixedAssignments(fixture({ targets }), {
    deadlineAt: Date.now() + 2_000,
  });
  assert.equal(output.solverTimedOut, undefined);
  assert.equal(output.results.filter((result) => result.decision === "AUTO_ASSIGNED").length, 12);
  assert.equal(output.results.find((result) => result.targetId === 112)?.reason,
    "MEASUREMENT_ASSIGNMENT_THIRD_REQUIRES_OVERRIDE");
});

test("9개 clean 기존업체 batch는 2초 안에 exact optimum의 예비조사 값을 모두 산출한다", () => {
  const rows = [
    ["H0011", 2, 2, 6], ["H0012", 3, 2, 6], ["H0047", 6, 6, 6],
    ["H0131", 1, 1, 6], ["H0081", 5, 5, 3], ["H0082", 4, 4, 3],
    ["H0084", 3, 3, 3], ["H0085", 5, 5, 3], ["H0094", 4, 4, 3],
  ] as const;
  const targets = rows.map(([code, assigneeId, participantId, reportWriterId], index) => target({
    id: 200 + index,
    code,
    address: code === "H0081" || code === "H0084"
      ? "대전광역시 유성구 복용동로 35" : `대전 주소 ${index}`,
    days: [{ date: "2026-10-15", collaboratorUserIds: [participantId], reportWriterUserId: reportWriterId }],
    fixedAssignments: [{ targetId: 200 + index, measurementDate: "2026-10-15",
      assigneeUserId: assigneeId, confirmedAt: "automatic", updatedAt: "automatic", origin: "automatic" }],
  }));
  const output = planPreliminarySurveyGivenFixedAssignments(fixture({ targets }), {
    deadlineAt: Date.now() + 2_000,
  });
  assert.equal(output.solverTimedOut, undefined);
  assert.equal(output.results.every((result) => result.decision === "AUTO_ASSIGNED"), true);
  assert.deepEqual(output.results.map((result) => [result.code, result.candidate?.preliminaryDate,
    result.candidate?.responsibleUserId, result.candidate?.reviewerUserId, result.candidate?.writerUserId]), [
    ["H0011", "2026-09-18", 2, null, 2],
    ["H0012", "2026-09-21", 3, 5, 3],
    ["H0047", "2026-09-22", 6, 4, 6],
    ["H0081", "2026-09-23", 5, null, 5],
    ["H0082", "2026-09-28", 4, null, 4],
    ["H0084", "2026-09-29", 3, 5, 3],
    ["H0085", "2026-09-30", 5, null, 5],
    ["H0094", "2026-10-01", 4, null, 4],
    ["H0131", "2026-10-02", 1, 2, 1],
  ]);
});

test("solver timeout·후보 없음·batch hard constraint 충돌을 route 부족과 분리한다", () => {
  const timeout = planPreliminarySurveyGivenFixedAssignments(fixture(), { deadlineAt: Date.now() });
  assert.equal(timeout.solverTimedOut, true);
  assert.equal(timeout.results[0].reason, "SOLVER_TIMEOUT");

  const noCandidate = fixture({ scheduleBlocks: users.map((user) => ({
    userId: user.id, startDate: "2026-08-01", endDate: "2026-10-31",
  })) });
  assert.equal(resultFor(noCandidate).reason, "NO_VALID_PRELIMINARY_DATE");

  const targets = [10, 11].map((id) => target({ id, code: `H00${id}` }));
  const constrained = fixture({ targets });
  const forcedCandidates = new Map(targets.map((item) => [item.id, rankedCandidatesForTarget(constrained, item)[0]]));
  const preliminaryDate = forcedCandidates.get(10)!.preliminaryDate;
  constrained.existingSurveyOccupancy = [20, 21].map((targetId) => ({
    targetId, businessCode: `H00${targetId}`, address: "대전 외부", preliminaryDate,
    surveyMethod: "phone" as const, participantUserIds: [2, 1], responsibleUserId: 1,
    reviewerUserId: 2, writerUserId: 1, protected: false,
  }));
  const noFeasibleBatch = planPreliminarySurveyGivenFixedAssignments(constrained, { forcedCandidates });
  assert.equal(noFeasibleBatch.solverTimedOut, undefined);
  assert.equal(noFeasibleBatch.results.every((result) => result.reason === "NO_FEASIBLE_BATCH_ASSIGNMENT"), true);
});

test("Route 없는 두 번째 자동 측정자는 배정하지 않고 해당 target만 확인 필요로 남긴다", () => {
  const targets = Array.from({ length: 7 }, (_, index) => target({
    id: 10 + index,
    code: `H00${10 + index}`,
    address: `서로 다른 주소 ${index}`,
    fixedAssignments: [],
  }));
  const resolved = withAutomaticMeasurementAssignments(fixture({ targets }));
  assert.equal(resolved.targets.flatMap((item) => item.fixedAssignments).length, 6);
  assert.equal(resolved.targets.find((item) => item.id === 16)?.automaticAssignmentIssue,
    "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED");
});

test("첫 Route 후보가 60분 초과여도 전체 후보에서 다음 측정자 후보를 찾아 자동 배정한다", async () => {
  const targets = Array.from({ length: 7 }, (_, index) => target({
    id: 10 + index,
    code: `H00${10 + index}`,
    address: `서로 다른 주소 ${index}`,
    coordinate: { latitude: 36.3 + index / 100, longitude: 127.3 + index / 100 },
    fixedAssignments: [],
  }));
  const durations = [65, 65, ...Array.from({ length: 40 }, () => 25)];
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets }), {
    concurrency: 1,
    routes: {
      async between() {
        calls += 1;
        return { source: "vehicle", durationMinutes: durations.shift() ?? 65,
          distanceKm: 1, sameRegion: true };
      },
    },
  });
  const finalTarget = resolved.snapshot.targets.find((item) => item.id === 16)!;
  assert.equal(calls, resolved.requiredPairs);
  assert.ok(calls > 6);
  assert.equal(finalTarget.fixedAssignments[0]?.origin, "automatic");
  assert.equal(finalTarget.automaticAssignmentIssue, undefined);
});

const tieredRouteTargets = () => users.map((user, index) => target({
  id: 100 + index,
  code: `T${index + 1}`,
  address: `역할 tier 주소 ${index + 1}`,
  coordinate: { latitude: 36.3 + index / 100, longitude: 127.3 },
  days: [{ date: "2026-09-16", collaboratorUserIds: [user.id], reportWriterUserId: user.id }],
  fixedAssignments: [],
})).concat(target({
  id: 106, code: "T7", address: "역할 tier 주소 7",
  coordinate: { latitude: 36.37, longitude: 127.3 },
  days: [{ date: "2026-09-16", collaboratorUserIds: [1], reportWriterUserId: 1 }], fixedAssignments: [],
}));

test("상위 역할 tier route가 60분 초과면 다음 feasible 역할 tier complete solution을 선택한다", async () => {
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets: tieredRouteTargets() }), {
    concurrency: 1,
    routes: { async between() {
      calls += 1;
      return { source: "vehicle", durationMinutes: calls === 1 ? 70 : 10, distanceKm: 1, sameRegion: true };
    } },
  });
  const automatic = resolved.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic");
  assert.equal(automatic.length, 7);
  assert.notEqual(automatic.find((item) => item.targetId === 106)?.assigneeUserId, 1);
  assert.ok(resolved.routeEvidence.some((item) => item.durationMinutes === 70));
  assert.ok(resolved.routeEvidence.some((item) => item.durationMinutes === 10));
});

test("상위 역할 tier route provider 실패 후 다음 feasible 역할 tier를 탐색한다", async () => {
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets: tieredRouteTargets() }), {
    concurrency: 1,
    routes: { async between() {
      calls += 1;
      if (calls === 1) throw new Error("provider failure");
      return { source: "vehicle", durationMinutes: 10, distanceKm: 1, sameRegion: true };
    } },
  });
  assert.equal(resolved.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic").length, 7);
  assert.ok(resolved.routeEvidence.some((item) => item.provider === "route_unavailable"));
});

test("모든 역할 tier의 route가 불가능할 때만 route required로 남긴다", async () => {
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets: tieredRouteTargets() }), {
    routes: { async between() {
      return { source: "vehicle", durationMinutes: 70, distanceKm: 1, sameRegion: true };
    } },
  });
  assert.equal(resolved.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic").length, 6);
  assert.equal(resolved.snapshot.targets.find((item) => item.automaticAssignmentIssue
    === "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED") != null, true);
});

test("9개 global batch는 계산된 candidate universe를 pair별 단방향 1회만 조회한다", async () => {
  const targets = Array.from({ length: 9 }, (_, index) => target({
    id: 200 + index,
    code: `QA${200 + index}`,
    address: `서로 다른 global 주소 ${index}`,
    coordinate: { latitude: 36.2 + index / 100, longitude: 127.2 + index / 100 },
    fixedAssignments: [],
  }));
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets }), {
    concurrency: 4,
    routes: { async between() {
      calls += 1;
      return { source: "vehicle", durationMinutes: 25, distanceKm: 4, sameRegion: true };
    } },
  });
  assert.equal(calls, resolved.requiredPairs);
  assert.ok(calls > 0 && calls <= 36);
  assert.equal(resolved.routeEvidence.filter((item) =>
    item.routeReason === "MEASUREMENT_ASSIGNEE_SECOND_ASSIGNMENT").length, calls);
  assert.equal(new Set(resolved.routeEvidence.map((item) =>
    `${item.date}|${item.leftTargetId}|${item.rightTargetId}`)).size, calls);
});

test("H0248/H0249 동일 좌표라도 여유 담당자가 있으면 분리하고 차량 Route를 호출하지 않는다", async () => {
  const coordinate = { latitude: 36.876543210123, longitude: 127.123456789012 };
  const shared = { coordinate, businessType: "existing" as const,
    days: [{ date: "2026-10-07", collaboratorUserIds: [6], reportWriterUserId: 6 }], fixedAssignments: [] };
  const targets = [
    target({ ...shared, id: 248, code: "H0248", address: "충청남도 천안시 서북구 직산읍 군수1길 96, 1동" }),
    target({ ...shared, id: 249, code: "H0249", address: "충청남도 천안시 서북구 직산읍 군수1길 96" }),
  ];
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({
    targets, users: users.filter((user) => user.id === 4 || user.id === 6),
  }), { routes: { async between() { calls += 1; throw new Error("route 호출 불필요"); } } });
  const assignments = resolved.snapshot.targets.flatMap((item) => item.fixedAssignments);
  assert.equal(calls, 0);
  assert.deepEqual(assignments.map((item) => [item.targetId, item.assigneeUserId]), [[248, 4], [249, 6]]);
  assert.ok(resolved.routeEvidence.every((item) => item.sameAddress));
  assert.ok(resolved.snapshot.targets.every((item) => item.automaticAssignmentIssue !== "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED"));
});

test("9개 clean sample은 1차 순환 후 초과 배정에 필요한 route만 조회한다", async () => {
  const raw = JSON.parse(readFileSync("tests/fixtures/preliminary-survey-2026-08-21-clean-upstream.json", "utf8"));
  const experienced = new Set(["이태환", "한기문", "이주형"]);
  const fieldAddress = "대전광역시 유성구 복용동로 35";
  const fieldCoordinate = { latitude: 36.3383978659341, longitude: 127.320332186123 };
  const targets = raw.targets.map((item: any) => target({
    id: item.targetId, code: item.businessCode, name: item.businessName,
    address: item.businessCode === "H0081" || item.businessCode === "H0084" ? fieldAddress : item.address,
    coordinate: item.businessCode === "H0081" || item.businessCode === "H0084" ? fieldCoordinate : item.coordinate,
    days: [{ date: "2026-10-15", collaboratorUserIds: item.measurementParticipantUserIds,
      reportWriterUserId: item.reportWriterUserId }],
    fixedAssignments: [],
  }));
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({
    users: raw.users.map((item: any) => ({ id: item.id, name: item.name, active: true,
      experienced: experienced.has(item.name), baseCode: item.surveyCode })),
    targets,
  }), { routes: { async between() {
    calls += 1;
    return { source: "vehicle", durationMinutes: 20, distanceKm: 1, sameRegion: true };
  } } });
  assert.equal(calls, resolved.requiredPairs);
  const automatic = resolved.snapshot.targets.flatMap((item) => item.fixedAssignments)
    .filter((item) => item.origin === "automatic");
  assert.equal(automatic.length, 9);
  assert.equal(new Set(automatic.map((item) => item.assigneeUserId)).size, 6);
  assert.equal(new Set(automatic.filter((item) => item.targetId === 470 || item.targetId === 559)
    .map((item) => item.assigneeUserId)).size, 2);
});

test("자동 측정자 Route provider가 AbortSignal을 무시해도 deadline 안에 확인 필요로 반환한다", async () => {
  const targets = Array.from({ length: 2 }, (_, index) => target({
    id: 10 + index,
    code: `H00${10 + index}`,
    address: `서로 다른 주소 ${index}`,
    coordinate: { latitude: 36.3 + index / 100, longitude: 127.3 + index / 100 },
    fixedAssignments: [],
  }));
  const startedAt = Date.now();
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({
    targets,
    users: [users[0]],
  }), {
    deadlineMs: 20,
    routes: { between: () => new Promise(() => undefined) },
  });
  assert.ok(Date.now() - startedAt < 1_000);
  assert.equal(resolved.snapshot.targets.find((item) => item.id === 11)?.automaticAssignmentIssue,
    "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED");
  assert.ok(resolved.routeEvidence.some((item) => item.provider === "route_deadline"));
});

test("route pair 예산을 넘으면 route-free 정상안으로 조용히 확정하지 않는다", async () => {
  const targets = Array.from({ length: 8 }, (_, index) => target({
    id: 300 + index,
    code: `Q${300 + index}`,
    address: `pair budget 주소 ${index}`,
    coordinate: { latitude: 36.4 + index / 100, longitude: 127.4 + index / 100 },
    fixedAssignments: [],
  }));
  let calls = 0;
  const resolved = await resolveAutomaticMeasurementAssignments(fixture({ targets }), {
    maxPairs: 1,
    routes: { async between() {
      calls += 1;
      return { source: "vehicle", durationMinutes: 10, distanceKm: 1, sameRegion: true };
    } },
  });
  assert.ok(resolved.requiredPairs > 1);
  assert.equal(calls, 0);
  assert.equal(resolved.snapshot.targets.flatMap((item) => item.fixedAssignments).length, 0);
  assert.ok(resolved.snapshot.targets.every((item) =>
    item.automaticAssignmentIssue === "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED"));
});

test("자동 3건째는 target 단위 MANUAL_REQUIRED이고 4건 이상 점유는 hard block 사유다", () => {
  const sameAddressTargets = Array.from({ length: 13 }, (_, index) => target({
    id: 10 + index,
    code: `H00${10 + index}`,
    address: "대전 동일주소",
    fixedAssignments: [],
  }));
  const third = withAutomaticMeasurementAssignments(fixture({ targets: sameAddressTargets }));
  assert.equal(third.targets.flatMap((item) => item.fixedAssignments).length, 12);
  assert.equal(third.targets.find((item) => item.id === 22)?.automaticAssignmentIssue,
    "MEASUREMENT_ASSIGNMENT_THIRD_REQUIRES_OVERRIDE");

  const existingPublicSampleAssignments = users.flatMap((user, userIndex) => [0, 1, 2].map((offset) => ({
    targetId: 100 + userIndex * 10 + offset,
    businessCode: `X${userIndex}${offset}`,
    measurementDate: "2026-09-16",
    assigneeUserId: user.id,
    surveyCode: user.baseCode!,
    publicSampleCode: user.baseCode!,
    protected: false,
    source: "persisted" as const,
    updatedAt: "2026-09-01T00:00:00.000Z",
  })));
  const fourth = withAutomaticMeasurementAssignments(fixture({
    targets: [target({ fixedAssignments: [] })],
    existingPublicSampleAssignments,
  }));
  assert.equal(fourth.targets[0].automaticAssignmentIssue, "MEASUREMENT_ASSIGNMENT_CAPACITY_EXCEEDED");
});

test("동일 target/date의 fixed와 persisted는 한 번만 세고 outside persisted 측정자를 실제팀에 포함한다", () => {
  const rawTargets = [
    { id: 10, code: "H0010", business_name: "계산 대상", address: "대전 A", measurement_date: "2026-09-16",
      measurer_id: 1, collaborators: "강종구", daily_staff: null, business_type: "existing" },
    { id: 20, code: "H0020", business_name: "외부 대상", address: "대전 B", measurement_date: "2026-09-16",
      measurer_id: 1, collaborators: "강종구", daily_staff: null, business_type: "existing" },
  ];
  const rawUsers = users.map((user) => ({ id: user.id, name: user.name, is_active: user.active,
    is_preliminary_survey_experienced: user.experienced, survey_code: user.baseCode }));
  const plans = [{ id: "p20", measurement_target_business_id: 20, recommended_date: "2026-08-20",
    survey_method: "phone", participant_user_ids: [2, 1], responsible_user_id: 1,
    experienced_reviewer_id: 2, updated_at: "2026-09-01T00:00:00.000Z" }];
  const assignments = [{ plan_id: "p20", measurement_date: "2026-09-16", assignee_user_id: 3,
    survey_code: "F", public_sample_code: "F", updated_at: "2026-09-01T00:00:00.000Z" }];
  const withFixed = buildPlanningSnapshot({ targets: rawTargets, users: rawUsers,
    fixedAssignments: [{ measurement_target_business_id: 20, measurement_date: "2026-09-16",
      assignee_user_id: 1, confirmed_at: "x", updated_at: "2026-09-01T00:00:00.000Z", source_snapshot: {} }],
    plans, assignments, scheduleBlocks: [], planningTargetIds: [10] });
  assert.deepEqual(withFixed.existingPublicSampleAssignments.filter((item) => item.targetId === 20)
    .map((item) => [item.assigneeUserId, item.source]), [[1, "fixed"]]);
  assert.deepEqual(withFixed.actualMeasurementOccupancy.find((item) => item.targetId === 20)?.participantUserIds, [1]);

  const persistedOnly = buildPlanningSnapshot({ targets: rawTargets, users: rawUsers, fixedAssignments: [],
    plans, assignments, scheduleBlocks: [], planningTargetIds: [10] });
  assert.deepEqual(persistedOnly.actualMeasurementOccupancy.find((item) => item.targetId === 20)?.participantUserIds,
    [1, 3]);
});

test("fixed assignee가 빠지고 collaborator만 일치하면 자동 배정하지 않는다", () => {
  const input = fixture({ targets: [target({
    days: [{ date: "2026-09-16", collaboratorUserIds: [1], reportWriterUserId: 1 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 3, confirmedAt: "x", updatedAt: "x" }],
  })] });
  const candidate = {
    preliminaryDate: candidateDates("2026-09-16", "existing").primary[0], surveyMethod: "phone" as const,
    participantUserIds: [1, 2], responsibleUserId: 1, reviewerUserId: 2, writerUserId: 1,
    objective: [0, 0, 0, 0, 0, 0, 0, 0] as const, reasons: [],
  };
  assert.ok(validateCandidateHardRules(input, input.targets[0], candidate)
    .includes("MEASUREMENT_ASSIGNEE_INTERSECTION_REQUIRED"));
});

test("batch 밖 기존 유선 3건은 responsible capacity에 포함된다", () => {
  const blockedDate = candidateDates("2026-09-16", "existing").primary[0];
  const occupancy = [20, 21, 22].map((targetId) => ({ targetId, businessCode: `H${targetId}`, address: "대전",
    preliminaryDate: blockedDate, surveyMethod: "phone" as const, participantUserIds: [2, 1], responsibleUserId: 1,
    reviewerUserId: 2, writerUserId: 1, protected: false }));
  assert.notEqual(resultFor(fixture({ existingSurveyOccupancy: occupancy })).candidate?.preliminaryDate, blockedDate);
});

test("batch 밖 기존 유선 날짜 점유를 포함해 빈 날짜를 우선한다", () => {
  const usedDate = candidateDates("2026-09-16", "existing").primary[0];
  const occupancy = [{ targetId: 20, businessCode: "H0020", address: "대전", preliminaryDate: usedDate,
    surveyMethod: "phone" as const, participantUserIds: [5, 3], responsibleUserId: 3, reviewerUserId: 5,
    writerUserId: 3, protected: false }];
  assert.notEqual(resultFor(fixture({ existingSurveyOccupancy: occupancy })).candidate?.preliminaryDate, usedDate);
});

test("batch 안 SOURCE_INVALID target의 persisted plan도 고정 점유로 유지한다", () => {
  const usedDate = candidateDates("2026-09-16", "existing").primary[0];
  const invalid = target({ id: 11, code: "H0011",
    fixedAssignments: [{ targetId: 11, measurementDate: "2026-09-16", assigneeUserId: 999, confirmedAt: "x", updatedAt: "x" }] });
  const occupancy = [{ targetId: 11, businessCode: "H0011", address: "대전", preliminaryDate: usedDate,
    surveyMethod: "phone" as const, participantUserIds: [2, 1], responsibleUserId: 1, reviewerUserId: 2,
    writerUserId: 1, protected: false }];
  const input = fixture({ targets: [target(), invalid], existingSurveyOccupancy: occupancy });
  assert.equal(resultFor(input, 11).decision, "SOURCE_INVALID");
  assert.notEqual(resultFor(input).candidate?.preliminaryDate, usedDate);
});

test("batch 밖 방문 capacity는 공유 수행자별로 계산한다", () => {
  const fieldTarget = target({ businessType: "first_measurement",
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" }] });
  const blockedDate = candidateDates("2026-09-16", "first_measurement").primary[0];
  const occupancy = [20, 21].map((targetId) => ({ targetId, businessCode: `H${targetId}`, address: "대전",
    preliminaryDate: blockedDate, surveyMethod: "field" as const, participantUserIds: [2], responsibleUserId: 2,
    reviewerUserId: null, writerUserId: 2, protected: false }));
  assert.notEqual(resultFor(fixture({ targets: [fieldTarget], existingSurveyOccupancy: occupancy })).candidate?.preliminaryDate, blockedDate);
});

test("방문 수행자의 실제 측정 일정은 막고 기존업체 유선은 막지 않는다", () => {
  const conflictDate = candidateDates("2026-09-16", "first_measurement").primary[0];
  const actual = [{ targetId: 99, businessCode: "H0099", address: "대전", date: conflictDate, participantUserIds: [2] }];
  const field = target({ businessType: "first_measurement",
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" }] });
  assert.notEqual(resultFor(fixture({ targets: [field], actualMeasurementOccupancy: actual })).candidate?.preliminaryDate, conflictDate);
  const phoneConflict = candidateDates("2026-09-16", "existing").primary[0];
  const phoneActual = [{ ...actual[0], date: phoneConflict, participantUserIds: [1, 2] }];
  assert.equal(resultFor(fixture({ actualMeasurementOccupancy: phoneActual })).candidate?.preliminaryDate, phoneConflict);
});

test("primary가 Hard rule로 모두 막힌 뒤에만 fallback을 사용한다", () => {
  const dates = candidateDates("2026-09-16", "existing");
  const input = fixture({ scheduleBlocks: [{ userId: 1, startDate: dates.primary[0], endDate: dates.primary.at(-1)! }] });
  assert.ok(dates.fallback.includes(resultFor(input).candidate?.preliminaryDate ?? ""));
  assert.ok(dates.primary.includes(resultFor(fixture()).candidate?.preliminaryDate ?? ""));
});

test("타기관 신규·기존업체는 -15부터 -3을 우선하고 -20부터 -16만 fallback으로 둔다", () => {
  for (const businessType of ["external_new", "existing"] as const) {
    const dates = candidateDates("2026-09-16", businessType);
    const rows = workingDaysBefore("2026-09-16", 25);
    const distanceByDate = new Map(rows.map((row) => [row.date, row.workingDaysBefore]));
    assert.deepEqual(dates.primary.map((date) => distanceByDate.get(date)),
      Array.from({ length: 13 }, (_, index) => 15 - index));
    assert.deepEqual(dates.fallback.map((date) => distanceByDate.get(date)), [20, 19, 18, 17, 16]);
    assert.ok([...dates.primary, ...dates.fallback].every((date) => (distanceByDate.get(date) ?? 0) <= 20));
  }
  assert.deepEqual(candidateDates("2026-09-16", "first_measurement").primary.map((date) =>
    workingDaysBefore("2026-09-16", 20).find((row) => row.date === date)?.workingDaysBefore),
  Array.from({ length: 18 }, (_, index) => index + 3));
});

test("기존업체 유선은 유효한 빈 날짜에 먼저 분산하고 같은 건수면 -15부터 고른다", () => {
  const dates = candidateDates("2026-09-16", "existing");
  const sixTargets = Array.from({ length: 6 }, (_, index) => target({
    id: 100 + index,
    code: `H${String(100 + index).padStart(4, "0")}`,
    fixedAssignments: [{ targetId: 100 + index, measurementDate: "2026-09-16",
      assigneeUserId: 1, confirmedAt: "x", updatedAt: "x" }],
  }));
  const output = planPreliminarySurveyGivenFixedAssignments(fixture({ targets: sixTargets }));
  assert.deepEqual(output.results.map((result) => result.candidate?.preliminaryDate), dates.primary.slice(0, 6));

  const occupancy = dates.primary.map((date, index) => ({
    targetId: 200 + index, businessCode: `E${index}`, address: "대전 외부", preliminaryDate: date,
    surveyMethod: "phone" as const, participantUserIds: [2, 1], responsibleUserId: 1,
    reviewerUserId: 2, writerUserId: 1, protected: index === 0,
  }));
  assert.equal(resultFor(fixture({ existingSurveyOccupancy: occupancy.slice(0, 1) }))
    .candidate?.preliminaryDate, dates.primary[1]);
  assert.equal(resultFor(fixture({ existingSurveyOccupancy: occupancy }))
    .candidate?.preliminaryDate, dates.primary[0]);
});

test("새 범위 밖의 보호 plan은 재검토로 남고 관리자 지정 plan은 그대로 보존한다", () => {
  const outside = workingDaysBefore("2026-09-16", 21).at(-1)!.date;
  const base = rankedCandidatesForTarget(fixture(), target())[0];
  assert.ok(validateCandidateHardRules(fixture(), target(), { ...base, preliminaryDate: outside })
    .includes("PRELIMINARY_DATE_OUT_OF_RANGE"));
  const existingPlan = {
    id: "protected-old-date", preliminaryDate: outside, surveyMethod: "phone" as const,
    participantUserIds: [2, 1], responsibleUserId: 1, reviewerUserId: 2,
    protected: true, updatedAt: "x",
    assignments: [{ measurementDate: "2026-09-16", assigneeUserId: 1,
      surveyCode: "C", publicSampleCode: null }],
  };
  const protectedTarget = target({ protected: true, existingPlan });
  const review = resultFor(fixture({ targets: [protectedTarget] }));
  assert.equal(review.decision, "MANUAL_REQUIRED");
  assert.equal(review.mutation, "NONE");
  assert.equal(review.reason, "PROTECTED_PLAN_REQUIRES_REVIEW");
  const adminTarget = target({ protected: true, adminOverrideProtected: true, existingPlan });
  const kept = resultFor(fixture({ targets: [adminTarget] }));
  assert.equal(kept.decision, "ADMIN_OVERRIDE_KEPT");
  assert.equal(kept.candidate?.preliminaryDate, outside);
});

test("KEEP_EXISTING은 full validator를 통과하고 global objective에서 보존된다", () => {
  const input = fixture();
  const date = candidateDates("2026-09-16", "existing").primary[0];
  input.targets[0].existingPlan = { id: "plan", preliminaryDate: date, surveyMethod: "phone",
    participantUserIds: [2, 1], responsibleUserId: 1, reviewerUserId: 2, protected: false, updatedAt: "x",
    assignments: [{ measurementDate: "2026-09-16", assigneeUserId: 1, surveyCode: "C", publicSampleCode: null }] };
  assert.equal(resultFor(input).mutation, "KEEP_EXISTING");
  input.targets[0].existingPlan.reviewerUserId = null;
  assert.notEqual(resultFor(input).mutation, "KEEP_EXISTING");
});

test("target/user/query 순서를 바꿔도 fingerprint와 global optimum이 같다", () => {
  const second = target({ id: 11, code: "H0508",
    fixedAssignments: [{ targetId: 11, measurementDate: "2026-09-16", assigneeUserId: 3, confirmedAt: "x", updatedAt: "x" }] });
  const input = fixture({ targets: [target(), second] });
  const left = planPreliminarySurveyGivenFixedAssignments(input);
  const right = planPreliminarySurveyGivenFixedAssignments({ ...input, targets: [...input.targets].reverse(),
    users: [...input.users].reverse(), existingSurveyOccupancy: [...input.existingSurveyOccupancy].reverse() });
  assert.equal(left.sourceFingerprint, right.sourceFingerprint);
  assert.deepEqual(left.results, right.results);
});

test("작성업무 균등은 persisted counter와 batch 선택 writer를 함께 누적한다", () => {
  const sharedDays = [{ date: "2026-09-16", collaboratorUserIds: [1, 3], reportWriterUserId: null }];
  const first = target({ id: 10, code: "H0010", days: sharedDays,
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  const second = target({ id: 11, code: "H0011", days: sharedDays,
    fixedAssignments: [{ targetId: 11, measurementDate: "2026-09-16", assigneeUserId: 4, confirmedAt: "x", updatedAt: "x" }] });
  // 경력 측정자 단독이 유효하면 새 정책이 작성 균등보다 우선한다. 이 fixture는 단독 수행일을 막아
  // 두 비경력 작성 후보가 모두 유효할 때의 작성량 균등을 검증한다.
  const output = planPreliminarySurveyGivenFixedAssignments(fixture({ targets: [first, second],
    users: users.filter((user) => [1, 3, 4].includes(user.id)),
    scheduleBlocks: [{ userId: 4, startDate: "2026-08-01", endDate: "2026-09-15" }] }));
  assert.equal(new Set(output.results.map((result) => result.candidate?.writerUserId)).size, 2,
    JSON.stringify(output.results.map((result) => [result.code, result.reason, result.candidate?.preliminaryDate,
      result.candidate?.writerUserId, result.candidate?.objective])));
});

test("C/CC/CCC Preview는 batch 밖 persisted 그룹까지 natural sort한다", () => {
  const input = fixture({ targets: [target({ code: "H0002" })], existingPublicSampleAssignments: [{
    targetId: 20, businessCode: "H0001", measurementDate: "2026-09-16", assigneeUserId: 1,
    surveyCode: "C", publicSampleCode: "C", protected: false,
    source: "persisted", updatedAt: "2026-09-01T00:00:00.000Z",
  }] });
  assert.equal(resultFor(input).publicSampleAssignments[0].publicSampleCode, "CC");
  const direct = normalizePublicSampleCodes({ targets: [...input.targets].reverse(), users: [...users].reverse(),
    existingAssignments: [...input.existingPublicSampleAssignments].reverse() });
  assert.deepEqual(direct.map((item) => item.publicSampleCode), ["C", "CC"]);
});

test("batch 밖 fixed confirmation도 assignment 생성 전 공시료 그룹에 포함한다", () => {
  const snapshot = buildPlanningSnapshot({
    targets: [
      { id: 10, code: "H0002", business_name: "계산 대상", address: "대전", measurement_date: "2026-09-16",
        measurer_id: 1, collaborators: "강종구", daily_staff: null, business_type: "existing" },
      { id: 20, code: "H0001", business_name: "외부 fixed", address: "대전", measurement_date: "2026-09-16",
        measurer_id: 1, collaborators: "강종구", daily_staff: null, business_type: "existing" },
    ],
    users: users.map((user) => ({ id: user.id, name: user.name, is_active: user.active,
      is_preliminary_survey_experienced: user.experienced, survey_code: user.baseCode })),
    fixedAssignments: [10, 20].map((id) => ({ measurement_target_business_id: id, measurement_date: "2026-09-16",
      assignee_user_id: 1, confirmed_at: "x", updated_at: "x", source_snapshot: {} })),
    plans: [], assignments: [], scheduleBlocks: [], planningTargetIds: [10],
  });
  assert.ok(snapshot.existingPublicSampleAssignments.some((item) => item.targetId === 20));
  assert.equal(resultFor(snapshot).publicSampleAssignments[0].publicSampleCode, "CC");
});

test("보호 plan code group 자동변경은 MANUAL_REQUIRED다", () => {
  const input = fixture({ targets: [target({ code: "H0001" })], existingPublicSampleAssignments: [{
    targetId: 20, businessCode: "H0002", measurementDate: "2026-09-16", assigneeUserId: 1,
    surveyCode: "C", publicSampleCode: "C", protected: true,
    source: "persisted", updatedAt: "2026-09-01T00:00:00.000Z",
  }] });
  assert.equal(resultFor(input).reason, "PROTECTED_PLAN_REQUIRES_REVIEW");
});

test("다일 fixed assignee는 날짜별 독립이며 daily_staff 선택일 검색을 유지한다", () => {
  const input = fixture();
  input.targets[0].days.push({ date: "2026-09-17", collaboratorUserIds: [3], reportWriterUserId: 3 });
  input.targets[0].fixedAssignments.push({ targetId: 10, measurementDate: "2026-09-17", assigneeUserId: 3, confirmedAt: "x", updatedAt: "x" });
  assert.deepEqual(resultFor(input).fixedAssignments.map((item) => [item.measurementDate, item.assigneeUserId]),
    [["2026-09-16", 1], ["2026-09-17", 3]]);
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(route, /\.some\(\(day\) => day\.date === measurementDate\)/);
});

test("같은 실제 측정일 실제팀 이동 근거가 없으면 route required다", () => {
  const input = fixture({ actualMeasurementOccupancy: [{ targetId: 11, businessCode: "H0050", address: "대전 B",
    date: "2026-09-16", participantUserIds: [1] }] });
  assert.equal(resultFor(input).reason, "ROUTE_EVIDENCE_REQUIRED");
});

test("보고서 담당 null은 SOURCE_INVALID가 아니며 daily_staff 원천을 사용한다", () => {
  const snapshot = buildPlanningSnapshot({
    targets: [{ id: 10, code: "H0010", business_name: "사업장", address: "대전", measurement_date: "2026-09-16",
      measurer_id: null, collaborators: "강종구", daily_staff: null, business_type: "existing" }],
    users: users.map((user) => ({ id: user.id, name: user.name, is_active: user.active,
      is_preliminary_survey_experienced: user.experienced, survey_code: user.baseCode })),
    fixedAssignments: [{ measurement_target_business_id: 10, measurement_date: "2026-09-16", assignee_user_id: 1,
      confirmed_at: "x", updated_at: "x", source_snapshot: {} }],
    plans: [], assignments: [], scheduleBlocks: [], planningTargetIds: [10],
  });
  assert.notEqual(resultFor(snapshot).decision, "SOURCE_INVALID");
});

test("미존재 collaborator 또는 non-null 보고서 담당은 SOURCE_INVALID다", () => {
  for (const source of [
    { collaborators: "없는직원", measurer_id: null },
    { collaborators: "강종구", measurer_id: 999 },
  ]) {
    const snapshot = buildPlanningSnapshot({
      targets: [{ id: 10, code: "H0010", business_name: "사업장", address: "대전", measurement_date: "2026-09-16",
        daily_staff: null, business_type: "existing", ...source }],
      users: users.map((user) => ({ id: user.id, name: user.name, is_active: user.active,
        is_preliminary_survey_experienced: user.experienced, survey_code: user.baseCode })),
      fixedAssignments: [{ measurement_target_business_id: 10, measurement_date: "2026-09-16", assignee_user_id: 1,
        confirmed_at: "x", updated_at: "x", source_snapshot: {} }],
      plans: [], assignments: [], scheduleBlocks: [], planningTargetIds: [10],
    });
    assert.equal(resultFor(snapshot).decision, "SOURCE_INVALID");
    assert.equal(resultFor(snapshot).reason, "USER_NOT_FOUND");
  }
});

test("source 역할·external occupancy·fixed·route 변경은 fingerprint를 바꾼다", () => {
  const base = fixture();
  const fingerprint = planPreliminarySurveyGivenFixedAssignments(base).sourceFingerprint;
  const variants = [
    { ...fixture(), actualMeasurementOccupancy: [{ targetId: 99, businessCode: "H0099", address: "대전", date: "2026-08-27", participantUserIds: [2] }] },
    { ...fixture(), existingSurveyOccupancy: [{ targetId: 99, businessCode: "H0099", address: "대전", preliminaryDate: "2026-08-27",
      surveyMethod: "phone" as const, participantUserIds: [2, 1], responsibleUserId: 1, reviewerUserId: 2, writerUserId: 1, protected: false }] },
    { ...fixture(), routeEvidence: [{ date: "2026-08-27", leftTargetId: 10, rightTargetId: 99, sameAddress: false,
      durationMinutes: 20, provider: "vehicle", capturedAt: "x" }] },
  ];
  variants.forEach((variant) => assert.notEqual(planPreliminarySurveyGivenFixedAssignments(variant).sourceFingerprint, fingerprint));
});

test("8월 실제 측정대상과 8·9월 경계는 write 후보를 만들지 않고 9월 대상의 정상 8월 예비조사일은 허용한다", () => {
  const august = fixture();
  august.targets[0].days[0].date = "2026-08-31";
  august.targets[0].fixedAssignments[0].measurementDate = "2026-08-31";
  assert.equal(resultFor(august).reason, "TRANSITION_BOUNDARY_REVIEW_REQUIRED");
  assert.match(resultFor(fixture()).candidate?.preliminaryDate ?? "", /^2026-08-/);
});

test("legacy manual PATCH와 non-participant direct API 우회를 서버에서 차단한다", () => {
  const manualRoute = readFileSync("app/api/preliminary-survey-v2/[targetId]/route.ts", "utf8");
  const reverseRoute = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(manualRoute, /LEGACY_MANUAL_PLAN_WRITE_DISABLED/);
  assert.match(reverseRoute, /NON_PARTICIPANT_ASSIGNEE_CONFIRMATION_REQUIRED/);
  assert.match(reverseRoute, /body\.nonParticipantConfirmed !== true/);
});

test("관리자 override는 구체 violation 확인·manual origin·audit로 분리된다", () => {
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  const ui = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  const migration = readFileSync("supabase/migrations/20260902150000_harden_reverse_planner_v1_1.sql", "utf8");
  assert.match(route, /MANUAL_OVERRIDE_CONFIRMATION_REQUIRED/);
  assert.match(route, /validateCandidateForSave/);
  assert.match(route, /result\.decision === "SOURCE_INVALID"/);
  assert.match(route, /target\.protected \? \["PROTECTED_PLAN_REQUIRES_REVIEW"\]/);
  assert.match(route, /PUBLIC_SAMPLE_PREVIEW_MISMATCH[\s\S]*status: 409/);
  assert.match(ui, /확인할 위반사항/);
  assert.match(migration, /ELSE ''manual'' END/);
  assert.match(migration, /PUBLIC_SAMPLE_PREVIEW_MISMATCH/);
});

test("migration은 additive·service-only·보호 code trigger·backfill 0이다", () => {
  const migration = readFileSync("supabase/migrations/20260902150000_harden_reverse_planner_v1_1.sql", "utf8")
    + readFileSync("supabase/migrations/20260902170000_serialize_reverse_planner_v1_1_apply.sql", "utf8")
    + readFileSync("supabase/migrations/20260902180000_validate_reverse_planner_occupancy_baseline.sql", "utf8")
    + readFileSync("supabase/migrations/20260902190000_complete_reverse_planner_source_baseline.sql", "utf8")
    + readFileSync("supabase/migrations/20260902200000_lock_reverse_planner_user_fixed_sources.sql", "utf8")
    + readFileSync("supabase/migrations/20260902210000_fix_reverse_planner_lock_aliases.sql", "utf8")
    + readFileSync("supabase/migrations/20260902220000_fix_reverse_planner_lock_key_precedence.sql", "utf8")
    + readFileSync("supabase/migrations/20260902230000_lock_reverse_planner_protection_sources.sql", "utf8")
    + readFileSync("supabase/migrations/20260902240000_fix_reverse_planner_reentrant_lock_precedence.sql", "utf8")
    + readFileSync("supabase/migrations/20260902250000_order_reverse_planner_table_locks.sql", "utf8")
    + readFileSync("supabase/migrations/20260902260000_support_automatic_reverse_planner_assignments.sql", "utf8");
  assert.match(migration, /CREATE TRIGGER trg_protect_preliminary_survey_v2_public_sample_code/);
  assert.match(migration, /PROTECTED_PLAN_REQUIRES_REVIEW/);
  assert.match(migration, /REVOKE ALL ON FUNCTION/);
  assert.match(migration, /pg_advisory_xact_lock/);
  assert.match(migration, /OLD\.public_sample_code IS NULL/);
  assert.match(migration, /app\.preliminary_survey_admin_repair/);
  assert.match(migration, /source_actual_measurement_versions/);
  assert.match(migration, /source_users/);
  assert.match(migration, /source_fixed_versions/);
  assert.match(migration, /group_members AS/);
  assert.match(migration, /source_protected/);
  assert.match(migration, /SHARE ROW EXCLUSIVE MODE/);
  assert.match(migration, /assignment_origin/);
  assert.match(migration, /INVALID_ASSIGNMENT_ORIGIN/);
  assert.match(migration, /source_assignment_occupancy_versions/);
  assert.match(migration, /fixed\.measurement_target_business_id = assignment_plan\.measurement_target_business_id/);
  assert.ok(
    migration.lastIndexOf("LOCK TABLE public.measurement_target_business IN SHARE MODE")
      < migration.lastIndexOf("LOCK TABLE public.preliminary_survey_v2_plans IN SHARE ROW EXCLUSIVE MODE"),
    "target lifecycle writer와 동일하게 target을 plan보다 먼저 잠가야 한다",
  );
  assert.doesNotMatch(migration, /UPDATE public\.measurement_target_business|INSERT INTO public\.measurement_target_business/i);
});

test("automatic Apply 계약은 fixed row를 만들지 않고 confirmed만 fixed 존재를 요구한다", () => {
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  const migration = readFileSync("supabase/migrations/20260902260000_support_automatic_reverse_planner_assignments.sql", "utf8");
  assert.match(route, /assignment_origin: assignmentOrigin/);
  assert.match(route, /source_assignment_scope_keys/);
  assert.match(route, /source_assignment_occupancy_versions/);
  assert.match(migration, /item->>''assignment_origin'' = ''confirmed''[\s\S]*FIXED_ASSIGNEE_SOURCE_CHANGED/);
  assert.match(migration, /item->>''assignment_origin'' = ''automatic''[\s\S]*MESSAGE = ''SOURCE_CHANGED''/);
  assert.doesNotMatch(migration, /INSERT INTO public\.preliminary_survey_v2_fixed_assignments/i);
});


test("H0527 최초실시는 -3 → -20 후보순위를 보존해 2026-08-28을 먼저 선택한다", () => {
  const h0527 = target({
    businessType: "first_measurement",
    days: [{ date: "2026-09-02", collaboratorUserIds: [5], reportWriterUserId: 5 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-02", assigneeUserId: 5, confirmedAt: "x", updatedAt: "x" }],
  });
  const input = fixture({ targets: [h0527] });
  assert.equal(candidateDates("2026-09-02", "first_measurement").primary[0], "2026-08-28");
  const result = resultFor(input);
  assert.equal(result.decision, "AUTO_ASSIGNED");
  assert.equal(result.candidate?.preliminaryDate, "2026-08-28");
});

test("사용자 검토 수정안은 forced candidate로 batch 재계산되어 선택값을 보존한다", () => {
  const h0527 = target({
    businessType: "first_measurement",
    days: [{ date: "2026-09-02", collaboratorUserIds: [5], reportWriterUserId: 5 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-02", assigneeUserId: 5, confirmedAt: "x", updatedAt: "x" }],
  });
  const input = fixture({ targets: [h0527] });
  const base = resultFor(input).candidate!;
  const forced = { ...base, preliminaryDate: candidateDates("2026-09-02", "first_measurement").primary[1],
    objective: [0, 0, 0, 0, 0, 0, 0, 0] as const, reasons: ["USER_REVIEW_ADJUSTMENT"] };
  const output = planPreliminarySurveyGivenFixedAssignments(input, { forcedCandidates: new Map([[10, forced]]) });
  assert.equal(output.results[0].decision, "AUTO_ASSIGNED");
  assert.equal(output.results[0].candidate?.preliminaryDate, forced.preliminaryDate);
});

test("자동배정 UI는 정상 30분 이하 차량값을 숨기고 8개까지 내부 세로스크롤을 끈다", () => {
  const ui = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(ui, /item\.durationMinutes == null \|\| item\.durationMinutes > 30/);
  assert.match(ui, /동선 검토/);
  assert.match(ui, /동선 불가/);
  assert.doesNotMatch(ui, /item\.durationMinutes <= 30 \? `차량/);
  assert.match(ui, /snapshotTargetCount > 8 \? "enabled" : "disabled"/);
  assert.match(ui, /reviewAdjustments: \[\.\.\.reviewAdjustments\.values\(\)\]/);
  assert.match(ui, /배정 확정 전에는 저장되지 않습니다/);
  assert.match(route, /body\.action !== "validate_adjustment"/);
  assert.match(route, /USER_REVIEW_ADJUSTMENT/);
  assert.match(route, /forcedCandidates: parsedReview\.candidates/);
});

test("수정 패널의 동선 카드와 Preview 위치 문맥은 현재 추천 후보를 따라간다", () => {
  const ui = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  assert.match(ui, /aria-label="동선 정보"/);
  assert.match(ui, /xl:grid-cols-4/);
  assert.match(ui, /preview\.routeContext\?\.actualMeasurementOccupancy/);
  assert.match(ui, /preview\.routeContext\?\.sites/);
  assert.match(ui, /setOverrideDate\(suggestion\.preliminaryDate\)/);
  assert.match(ui, /분 · 검토 필요/);
  assert.match(ui, /실제 측정 ↔ 예비조사 방문/);
  assert.match(route, /routeContext: \{ sites: routeSites, actualMeasurementOccupancy:/);
});


test("H0527 수정 추천 pool은 최초실시 상위 3개 날짜를 -3 → -5 순으로 보존한다", () => {
  const h0527 = target({
    businessType: "first_measurement",
    days: [{ date: "2026-09-02", collaboratorUserIds: [5], reportWriterUserId: 5 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-02", assigneeUserId: 5, confirmedAt: "x", updatedAt: "x" }],
  });
  const input = fixture({ targets: [h0527] });
  const dates = [...new Set(rankedCandidatesForTarget(input, h0527).map((candidate) => candidate.preliminaryDate))].slice(0, 3);
  assert.deepEqual(dates, ["2026-08-28", "2026-08-27", "2026-08-26"]);
});

test("자동배정 검토 UI는 업체구분·출처·추천3안·route 환경진단·모달 무스크롤 계약을 가진다", () => {
  const ui = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  const modal = readFileSync("components/ui/Modal.tsx", "utf8");
  const env = readFileSync(".env.example", "utf8");
  assert.match(ui, /first_measurement: "최초실시"/);
  assert.match(ui, /candidate \? "자동계산"/);
  assert.match(ui, /action: "suggest_adjustments"/);
  assert.match(ui, /지침에 맞는 추천 후보/);
  assert.match(ui, /bodyScroll=\{false\}/);
  assert.match(ui, /collapseRouteWarnings/);
  assert.match(ui, /visibleRouteWarnings/);
  assert.match(route, /body\.action !== "suggest_adjustments"/);
  assert.match(route, /rankedCandidatesForTarget/);
  assert.match(route, /preferred\.slice\(0, 3\)/);
  assert.match(route, /routeProviderConfigured: Boolean\(process\.env\.KAKAO_REST_API_KEY\)/);
  assert.match(modal, /bodyScroll\?: boolean/);
  assert.match(modal, /bodyScroll \? "overflow-y-auto custom-scrollbar" : "overflow-hidden"/);
  assert.match(env, /Vercel Preview[\s\S]*KAKAO_REST_API_KEY/);
});

test("v1.1 정상 Apply만 재활성화하고 legacy manual write는 계속 차단한다", () => {
  const route = readFileSync("app/api/preliminary-survey-v2/reverse-planner/route.ts", "utf8");
  const ui = readFileSync("components/features/FixedAssigneeReversePlanner.tsx", "utf8");
  assert.doesNotMatch(route, /REVERSE_PLANNER_APPLY_TEMPORARILY_DISABLED/);
  assert.match(route, /body\.action !== "apply"/);
  assert.match(ui, /initialTargetId == null \? "배정 확정" : "수정 저장"/);
});


test("관리자 ADMIN_EXPLICIT_OVERRIDE plan을 식별한다", () => {
  assert.equal(isAdminExplicitOverridePlan({ plan_origin: "manual", recommendation_reason: { reason: ["ADMIN_EXPLICIT_OVERRIDE"] } }), true);
  assert.equal(isAdminExplicitOverridePlan({ plan_origin: "manual", recommendation_reason: { reason: ["USER_REVIEW_ADJUSTMENT"] } }), false);
});

test("관리자 지정 당시 핵심 원천이 같으면 유지하고 변경되면 stale로 판정한다", () => {
  const fixed = [{ measurement_target_business_id: 599, measurement_date: "2026-09-14", assignee_user_id: 5,
    updated_at: "2026-09-03T06:47:38.537Z", source_snapshot: { nonParticipantConfirmed: false } }];
  const targetSource = { id: 599, measurement_date: "2026-09-14", measurer_id: 5, collaborators: "이주형, 한기문",
    daily_staff: [{ date: "2026-09-14", measurer_id: 5, collaborators: ["이주형", "한기문"] }] };
  const audit = { source_measurement_date: "2026-09-14", source_report_writer_id: 5,
    source_collaborators: "이주형, 한기문", source_daily_staff: targetSource.daily_staff,
    source_fixed_versions: [{ measurementDate: "2026-09-14", assigneeUserId: 5,
      updatedAtMs: new Date("2026-09-03T06:47:38.537Z").getTime(), nonParticipantConfirmed: false }] };
  const plan = { plan_origin: "manual", source_measurement_date: "2026-09-14", source_responsible_user_id: 5 };
  assert.equal(adminOverrideSourceChanged({ target: targetSource, plan, fixedAssignments: fixed, auditAfterSnapshot: audit }), false);
  assert.equal(adminOverrideSourceChanged({ target: { ...targetSource, collaborators: "이주형" }, plan,
    fixedAssignments: fixed, auditAfterSnapshot: audit }), true);
});

test("관리자 명시 편성은 일반 hard rule 위반이어도 재계산에서 그대로 유지한다", () => {
  const input = fixture();
  const fixed = input.targets[0].fixedAssignments[0];
  input.targets[0] = target({ adminOverrideProtected: true, existingPlan: {
    id: "admin-plan", preliminaryDate: "2026-09-07", surveyMethod: "field",
    participantUserIds: users.map((user) => user.id), responsibleUserId: 5, reviewerUserId: 5,
    protected: false, updatedAt: "2026-09-03T00:00:00.000Z",
    assignments: [{ measurementDate: fixed.measurementDate, assigneeUserId: fixed.assigneeUserId,
      surveyCode: "C", publicSampleCode: "C" }],
  } });
  const result = resultFor(input);
  assert.equal(result.decision, "ADMIN_OVERRIDE_KEPT");
  assert.equal(result.mutation, "KEEP_EXISTING");
  assert.equal(result.candidate?.preliminaryDate, "2026-09-07");
  assert.equal(result.candidate?.surveyMethod, "field");
  assert.deepEqual(result.candidate?.participantUserIds, users.map((user) => user.id));
});

test("관리자 지정 편성은 같은 batch의 다른 자동배정에 기존 점유로 반영된다", () => {
  const usedDate = candidateDates("2026-09-16", "first_measurement").primary[0];
  const admin = target({ id: 10, code: "ADMIN", adminOverrideProtected: true,
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 10, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" }],
    existingPlan: { id: "admin-plan", preliminaryDate: usedDate, surveyMethod: "field", participantUserIds: [2],
      responsibleUserId: 2, reviewerUserId: null, protected: false, updatedAt: "x",
      assignments: [{ measurementDate: "2026-09-16", assigneeUserId: 2, surveyCode: "A", publicSampleCode: "A" }] } });
  const automatic = target({ id: 11, code: "AUTO", businessType: "first_measurement",
    days: [{ date: "2026-09-16", collaboratorUserIds: [2], reportWriterUserId: 2 }],
    fixedAssignments: [{ targetId: 11, measurementDate: "2026-09-16", assigneeUserId: 2, confirmedAt: "x", updatedAt: "x" }] });
  const occupancy = [{ targetId: 10, businessCode: "ADMIN", address: "대전 A", preliminaryDate: usedDate,
    surveyMethod: "field" as const, participantUserIds: [2], responsibleUserId: 2, reviewerUserId: null,
    writerUserId: 2, protected: false }];
  const input = fixture({ targets: [admin, automatic], existingSurveyOccupancy: occupancy });
  assert.equal(resultFor(input, 10).decision, "ADMIN_OVERRIDE_KEPT");
  assert.notEqual(resultFor(input, 11).candidate?.preliminaryDate, usedDate);
});

test("관리자 지정 후 핵심 원천이 바뀌면 자동 덮어쓰기 대신 재검토가 필요하다", () => {
  const input = fixture();
  const fixed = input.targets[0].fixedAssignments[0];
  input.targets[0] = target({ adminOverrideProtected: true, adminOverrideSourceChanged: true,
    existingPlan: { id: "admin-plan", preliminaryDate: "2026-09-07", surveyMethod: "field", participantUserIds: [2],
      responsibleUserId: 2, reviewerUserId: null, protected: false, updatedAt: "x",
      assignments: [{ measurementDate: fixed.measurementDate, assigneeUserId: fixed.assigneeUserId,
        surveyCode: "C", publicSampleCode: "C" }] } });
  const result = resultFor(input);
  assert.equal(result.decision, "MANUAL_REQUIRED");
  assert.equal(result.mutation, "NONE");
  assert.equal(result.reason, "ADMIN_OVERRIDE_SOURCE_CHANGED");
});
