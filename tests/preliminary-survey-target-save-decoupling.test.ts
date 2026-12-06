import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server";
import type { SessionData } from "../lib/auth/session";
import { stubModule } from "./preliminary-survey-test-stubs";

const root = process.cwd();
const read = (file: string) => readFileSync(path.join(root, file), "utf8");
const businessesRoute = read("app/api/businesses/route.ts");
const createRoute = read("app/api/businesses/create/route.ts");
const service = read("lib/preliminary-survey-v2/service.ts");
const policy = read("lib/preliminary-survey-v2/policy.ts");
const uiSource = read("components/features/MeasurementTargetBusinessManagement.tsx");
const targetFormSource = read("components/features/MeasurementTargetBusinessFormSections.tsx");
const adminRepairRoute = read("app/api/preliminary-survey-v2/admin-repair/route.ts");
const legacyUpsertMigration = read("supabase/migrations/20260819_preliminary_survey_unique.sql");
const excelSync = read("lib/sync/excel-sync.ts");

// ===== 측정대상사업장 저장 ↔ V2 자동 생성/재추천 결합 제거 =====
test("PATCH는 ensureV2PlanForTarget/reconcileV2AfterTargetChange를 호출하지 않는다", () => {
  assert.doesNotMatch(businessesRoute, /ensureV2PlanForTarget/);
  assert.doesNotMatch(businessesRoute, /reconcileV2AfterTargetChange/);
});

test("create는 ensureV2PlanForTarget을 호출하지 않는다", () => {
  assert.doesNotMatch(createRoute, /ensureV2PlanForTarget/);
});

test("저장(PATCH/create) 응답에 preliminarySurveyV2Plan/Notice 자동생성 의존이 없다", () => {
  assert.doesNotMatch(businessesRoute, /preliminarySurveyV2Notice/);
  // 저장(PATCH) 응답 본문에 preliminarySurveyV2Plan 자동생성 결과가 없다.
  // (GET 조회용 preliminary_survey_v2_plan 필드는 유지되므로 전체 부정은 금지)
  const patchResponseBlock = businessesRoute.match(/Decoupled[\s\S]*?return NextResponse\.json\(\{[\s\S]*?\}\);/);
  assert.ok(patchResponseBlock, "Decoupled 저장 응답 블록이 존재해야 한다");
  assert.doesNotMatch(patchResponseBlock[0], /preliminarySurveyV2Plan/);
  assert.doesNotMatch(createRoute, /preliminarySurveyV2Notice/);
  assert.doesNotMatch(createRoute, /preliminarySurveyV2Plan/);
});

test("UI는 저장 응답의 V2 plan으로 수정 모달을 즉시 갱신하지 않는다", () => {
  // 저장(PATCH) 응답의 preliminarySurveyV2Plan 기반 갱신이 제거됨
  assert.doesNotMatch(uiSource, /result\.preliminarySurveyV2Plan/);
  assert.doesNotMatch(uiSource, /result\.preliminarySurveyV2Notice/);
});

test("UI에 자동생성 전제 문구가 없다", () => {
  assert.doesNotMatch(uiSource, /예비조사 계획 생성 대기/);
  assert.doesNotMatch(uiSource, /자동 생성됩니다/);
  assert.doesNotMatch(uiSource, /저장 시 자동으로 예비조사 계획/);
});

test("수정 모달에 예비조사 정보(표시) 섹션이 없다 (Phase A UI 정리)", () => {
  // 사업장 상세 수정 모달 내부의 "예비조사 정보" 표시 섹션을 전체 제거
  assert.doesNotMatch(uiSource, />예비조사 정보</);
  assert.doesNotMatch(uiSource, /예비조사 자동추천 중지/);
  assert.doesNotMatch(uiSource, /아직 예비조사 계획이 없습니다/);
  assert.doesNotMatch(uiSource, /예비조사 자동추천 중지 상태/);
  // "예비조사 연결 확인 필요" 표시 배지도 예비조사 정보 섹션에 속하므로 제거됨
  assert.doesNotMatch(uiSource, />예비조사 연결 확인 필요</);
});

test("수정 모달에 구형 V2 편집 UI가 없다 (추천일/예비조사자/수정 저장)", () => {
  // "예비조사 자동추천 V2" 카드(추천일 입력·예비조사자 체크박스·수정 저장 버튼) 전체 제거
  assert.doesNotMatch(uiSource, />예비조사 자동추천 V2</);
  assert.doesNotMatch(uiSource, /예비조사 계획 수정 저장/);
  assert.doesNotMatch(uiSource, /예비조사자\(복수선택 가능\)/);
  assert.doesNotMatch(uiSource, /handleManualV2PlanChange/);
  // 구형 V2 편집: 추천일 onChange로 V2 plan 값을 직접 수정하는 코드 제거
  assert.doesNotMatch(uiSource, /preliminary_survey_v2_plan, recommended_date: event\.target\.value/);
});

test("목록 화면에 예비조사 추천/묶음 추천 UI가 없다 (Phase A 목록 정리)", () => {
  // 목록 상단/행별 예비조사 추천 버튼, 묶음 추천 버튼·모달, 행별 V2 plan 표시 전체 제거
  assert.doesNotMatch(uiSource, /선택 사업장 예비조사 추천/);
  assert.doesNotMatch(uiSource, /예비조사 일정 추천 \(묶음\)/);
  assert.doesNotMatch(uiSource, /handlePreliminarySurveyRecommendation/);
  assert.doesNotMatch(uiSource, /openGroupRecommendation/);
  assert.doesNotMatch(uiSource, /handleGroupConfirm/);
  assert.doesNotMatch(uiSource, /groupModalOpen/);
  assert.doesNotMatch(uiSource, /recommendingTargetIds/);
  assert.doesNotMatch(uiSource, /automationEnabled/);
  // 목록 헤더의 "예비조사 추천" 컬럼과 행별 V2 plan 표시 제거
  assert.doesNotMatch(uiSource, />예비조사 추천</);
});

test("관리자 예비조사 정비(repair) UI가 측정대상사업장관리에서 제거됐다", () => {
  // 관리자용 "예비조사 연결 정비" state/handler/modal 전체 제거
  assert.doesNotMatch(uiSource, /openRepairModal/);
  assert.doesNotMatch(uiSource, /handleRepairSave/);
  assert.doesNotMatch(uiSource, /repairOpen/);
  assert.doesNotMatch(uiSource, /repairContext/);
  assert.doesNotMatch(uiSource, /repairParticipantIds/);
  assert.doesNotMatch(uiSource, /repairLinkMeasurerId/);
  assert.doesNotMatch(uiSource, /repairReason/);
  assert.doesNotMatch(uiSource, /repairLoading/);
  assert.doesNotMatch(uiSource, /repairSaving/);
  assert.doesNotMatch(uiSource, /repairError/);
  assert.doesNotMatch(uiSource, /repairTargetId/);
  assert.doesNotMatch(uiSource, /toggleRepairParticipant/);
  assert.doesNotMatch(uiSource, /repairLinkCandidatesForContext/);
  assert.doesNotMatch(uiSource, /AdminRepairContext/);
  assert.doesNotMatch(uiSource, /예비조사 연결 정비/);
  // admin-repair API 호출이 UI에 없음
  assert.doesNotMatch(uiSource, /preliminary-survey-v2\/admin-repair/);
});

test("admin-repair API/service/audit/legacy sync는 보존된다 (예비조사 전용 자산)", () => {
  // admin-repair API 파일은 존재
  assert.match(adminRepairRoute, /preliminary_survey_v2_plans/);
  assert.match(adminRepairRoute, /preliminary_survey_exception_log|link_measurer_id/);
  // V2 service 함수 유지
  assert.match(service, /export async function ensureV2PlanForTarget/);
  assert.match(service, /export async function reconcileV2AfterTargetChange/);
  // legacy Integrated Sync 유지
  assert.match(businessesRoute, /Integrated Sync Logic/);
  assert.match(businessesRoute, /onConflict: "code,year,period,measurement_date"/);
});

test("수정 모달의 측정 정보 입력 UI는 공통 일자 카드로 유지된다", () => {
  assert.match(targetFormSource, /측정일/);
  assert.match(targetFormSource, /보고서 담당자/);
  assert.match(targetFormSource, /측정 참여자/);
  assert.match(targetFormSource, /MeasurementDayAssignmentCard/);
  assert.match(targetFormSource, /일자 추가/);
});

// ===== legacy Integrated Sync 유지 =====
test("legacy Integrated Sync는 여전히 존재한다 (V2와 분리되어 유지)", () => {
  assert.match(businessesRoute, /Integrated Sync Logic/);
  assert.match(businessesRoute, /\.from\("preliminary_survey"\)/);
  assert.match(businessesRoute, /syncBusinessToCalendar/);
});

test("PR #34 legacy UNIQUE/UPSERT 방어는 유지된다", () => {
  assert.match(businessesRoute, /onConflict: "code,year,period,measurement_date"/);
  assert.match(businessesRoute, /isLegacySurveyUniqueConflict/);
  assert.match(legacyUpsertMigration, /ADD CONSTRAINT uq_preliminary_survey_code_year_period_measurement_date/);
  assert.doesNotMatch(legacyUpsertMigration, /DROP CONSTRAINT/);
});

test("excel-sync의 legacy 보정은 유지된다", () => {
  assert.match(excelSync, /onConflict: "code,year,period,measurement_date"/);
});

// ===== V2 서비스/전용 API 유지 =====
test("V2 서비스 함수는 삭제되지 않는다 (추후 예비조사 영역 재사용)", () => {
  assert.match(service, /export async function ensureV2PlanForTarget/);
  assert.match(service, /export async function reconcileV2AfterTargetChange/);
  assert.match(service, /export async function recommendAndPersistV2/);
});

test("V2 recommend는 PAUSE를 적용하고 구형 묶음 API는 권한 검사 뒤 데이터 접근 없이 410을 반환한다", async (t) => {
  let session: SessionData | null = null;
  let policyEnabled = false;
  let dbCalls = 0;
  t.after(stubModule("../lib/auth/session", { getSession: async () => session }));
  t.after(stubModule("../lib/supabase/server", {
    async createClient() {
      dbCalls++;
      return {
        from(table: string) {
          assert.equal(table, "preliminary_survey_policy_settings");
          return {
            select() { return this; },
            eq() { return this; },
            async maybeSingle() { return { data: { enabled: policyEnabled }, error: null }; },
          };
        },
      };
    },
  }));
  const { POST: recommend } = require("../app/api/preliminary-survey-v2/recommend/route") as
    typeof import("../app/api/preliminary-survey-v2/recommend/route");
  const { GET: groupRecommend } = require("../app/api/preliminary-survey-v2/group-recommend/route") as
    typeof import("../app/api/preliminary-survey-v2/group-recommend/route");
  const { POST: groupConfirm } = require("../app/api/preliminary-survey-v2/group-confirm/route") as
    typeof import("../app/api/preliminary-survey-v2/group-confirm/route");
  const request = new NextRequest("http://localhost/api/preliminary-survey-v2/recommend", { method: "POST" });

  assert.equal((await recommend(request)).status, 401);
  assert.equal((await groupRecommend()).status, 401);
  assert.equal((await groupConfirm()).status, 401);
  session = { userId: 8, name: "일반 사용자", role: "사용자" };
  assert.equal((await recommend(request)).status, 403);
  assert.equal((await groupRecommend()).status, 410); // Ordinary users have survey:read.
  assert.equal((await groupConfirm()).status, 403);
  session = { userId: 9, name: "테스트 관리자", role: "관리자" };
  for (const enabled of [false, true]) {
    policyEnabled = enabled;
    const disabledRead = await groupRecommend();
    assert.equal(disabledRead.status, 410);
    const result = await disabledRead.json();
    assert.equal(result.code, "LEGACY_WORKBENCH_DISABLED");
    assert.equal(result.enabled, false);
    assert.deepEqual(result.groups, []);
    assert.deepEqual(result.blocked, []);
    assert.equal(result.targetCount, 0);
    const disabledWrite = await groupConfirm();
    assert.equal(disabledWrite.status, 410);
    assert.equal((await disabledWrite.json()).error, "LEGACY_WORKBENCH_DISABLED");
  }
  assert.equal(dbCalls, 0);
  policyEnabled = false;
  const paused = await recommend(request);
  assert.equal(paused.status, 403);
  assert.equal((await paused.json()).error, "PRELIMINARY_SURVEY_AUTOMATION_DISABLED");
  policyEnabled = true;
  const disabledPersist = await recommend(request);
  assert.equal(disabledPersist.status, 410);
  assert.equal((await disabledPersist.json()).error, "V2_LEGACY_PERSIST_DISABLED_USE_WORKBENCH");
  assert.equal(dbCalls, 2);
});

// ===== V2 정책 OFF 게이트 유지 =====
test("V2 자동추천 정책 게이트는 유지된다", () => {
  assert.match(policy, /if \(!policy\.enabled\) return false/);
  assert.match(businessesRoute, /isPreliminarySurveyV2AutomationEnabled/);
  assert.match(businessesRoute, /loadV2AutomationPolicy/);
});

test("측정대상 GET 응답의 V2 plan 조회(읽기)는 유지된다", () => {
  assert.match(businessesRoute, /preliminary_survey_v2_plan/);
  assert.match(businessesRoute, /preliminary_survey_v2_plans/);
});

// ===== 저장 경로가 V2 실패에 의존하지 않음 =====
test("저장 경로에 V2 plan 생성/추천 실패로 저장이 실패하는 경로가 없다", () => {
  assert.doesNotMatch(businessesRoute, /V2_PLAN_SAVE_FAILED/);
  assert.doesNotMatch(createRoute, /V2 자동 생성 실패/);
});
