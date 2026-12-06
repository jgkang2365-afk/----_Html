import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  FIELD_HWPX_FIELDS,
  GENERAL_HWPX_FIELDS,
  XLSM_TARGET_CELLS,
  buildBusinessYearPeriodLabel,
  buildDocumentFilename,
  buildDocumentOutputPath,
  buildManagerContact,
  formatBusinessNumber,
  normalizeMeasurementPeriod,
  sanitizeWindowsFilename,
} from "../lib/document-generation/constants";

test("측정주기는 상반기 별칭만 정확히 정규화한다", () => {
  assert.equal(normalizeMeasurementPeriod("상반기"), "상반기");
  assert.equal(normalizeMeasurementPeriod("1"), "상반기");
  assert.equal(normalizeMeasurementPeriod("상"), "상반기");
});

test("측정주기는 하반기 별칭만 정확히 정규화한다", () => {
  assert.equal(normalizeMeasurementPeriod("하반기"), "하반기");
  assert.equal(normalizeMeasurementPeriod("2"), "하반기");
  assert.equal(normalizeMeasurementPeriod("하"), "하반기");
  assert.equal(normalizeMeasurementPeriod("상반기(수시)"), null);
});

test("H0507 출력 경로에 연도·주기·미확정 폴더가 포함된다", () => {
  assert.equal(
    buildDocumentOutputPath(
      "Z:\\data\\측정팀\\측정보고서",
      2026,
      "하반기",
      "H0507 통합검증 사업장",
      "H0507"
    ),
    "Z:\\data\\측정팀\\측정보고서\\2026년\\하반기\\(((미확정 사업장)))\\H0507 통합검증 사업장"
  );
});

test("Windows 금지문자와 끝 마침표를 안전하게 정리한다", () => {
  assert.equal(sanitizeWindowsFilename('회사:/\\*?"<>|.  '), "회사_________");
});

test("세 문서 파일명은 26하 규칙을 사용한다", () => {
  assert.equal(
    buildDocumentFilename("GENERAL_PRELIMINARY_SURVEY", "회사", 2026, "하반기"),
    "회사(예비조사표-26하).hwpx"
  );
  assert.equal(
    buildDocumentFilename("FIELD_PRELIMINARY_SURVEY", "회사", 2026, "하반기"),
    "회사(현장 예비조사표-26하).hwpx"
  );
  assert.equal(
    buildDocumentFilename("MEASUREMENT_PLAN_XLSM", "회사", 2026, "하반기"),
    "★ 회사(26하)_화학물질입력 및 측정계획(V2.0).xlsm"
  );
});

test("사업자번호는 10자리일 때만 표준 형식으로 바꾼다", () => {
  assert.equal(formatBusinessNumber("1234567890"), "123-45-67890");
  assert.equal(formatBusinessNumber("123-45-67890"), "123-45-67890");
  assert.equal(formatBusinessNumber("1234"), "1234");
});

test("담당자 연락처는 휴대전화, 유선전화 순서다", () => {
  assert.equal(buildManagerContact("010-1234-5678", "041-123-4567"), "010-1234-5678");
  assert.equal(buildManagerContact("", "041-123-4567"), "041-123-4567");
  assert.equal(buildManagerContact("", ""), "");
});

test("사업장명·연도·주기 조합 문자열이 정확하다", () => {
  assert.equal(
    buildBusinessYearPeriodLabel("주식회사 한결산업", 2026, "하반기"),
    "주식회사 한결산업(2026년 하반기)"
  );
});

test("실제 샘플에서 검증한 HWPX 필드 집합을 유지한다", () => {
  assert.equal(GENERAL_HWPX_FIELDS.length, 16);
  assert.equal(FIELD_HWPX_FIELDS.length, 13);
  assert.ok(GENERAL_HWPX_FIELDS.includes("preliminary_surveyor"));
  assert.ok(!(FIELD_HWPX_FIELDS as readonly string[]).includes("preliminary_surveyor"));
});

test("XLSM 수정 대상은 B1 G1 C2 F2 I2뿐이다", () => {
  assert.deepEqual(Object.keys(XLSM_TARGET_CELLS).sort(), ["B1", "C2", "F2", "G1", "I2"]);
  assert.ok(!("J2" in XLSM_TARGET_CELLS));
  assert.ok(!("O2" in XLSM_TARGET_CELLS));
});

test("신규 등록 API는 사업장 코드의 과거 존재와 무관하게 대상 행에 자격을 저장한다", () => {
  const source = readFileSync("app/api/businesses/route.ts", "utf8");
  assert.match(source, /document_generation_enabled: true/);
  assert.doesNotMatch(source, /register_new_business_document_eligibility/);
});

test("자격이 없거나 실제 측정일지가 있으면 버튼 컴포넌트가 렌더링되지 않는다", () => {
  const source = readFileSync("components/features/NewBusinessDocumentGeneration.tsx", "utf8");
  assert.match(source, /!context\?\.eligible/);
  assert.match(source, /context\.hasActualMeasurementJournal/);
});

test("작업 요청은 선택 문서와 템플릿 버전을 payload에 고정한다", () => {
  const source = readFileSync("app/api/document-generation/route.ts", "utf8");
  assert.match(source, /template_id: template\.id/);
  assert.match(source, /version: template\.version/);
  assert.match(source, /selected_documents: selected/);
});

test("템플릿 조회는 같은 연도의 정확 주기와 annual 후보로 제한한다", () => {
  const source = readFileSync("app/api/document-generation/route.ts", "utf8");
  const migration = readFileSync(
    "supabase/migrations/20260824090000_atomic_hwpx_registration_and_definition_soft_delete.sql",
    "utf8"
  );
  assert.match(source, /get_document_generation_catalog/);
  assert.match(source, /p_measurement_year: target\.year/);
  assert.match(migration, /candidate\.measurement_year = p_measurement_year/);
  assert.match(migration, /candidate\.measurement_period IN \(p_measurement_period, 'annual'\)/);
});

test("Worker API는 Bearer token 인증을 사용한다", () => {
  const source = readFileSync("lib/document-generation/worker-auth.ts", "utf8");
  assert.match(source, /DOCUMENT_WORKER_TOKEN/);
  assert.match(source, /timingSafeEqual/);
});

test("DB는 활성 템플릿 하나와 원자적 SKIP LOCKED 선점을 보장한다", () => {
  const migration = readFileSync(
    "supabase/migrations/20260719_add_new_business_document_generation.sql",
    "utf8"
  );
  assert.match(migration, /uq_document_templates_one_active/);
  assert.match(migration, /FOR UPDATE SKIP LOCKED/);
  assert.match(migration, /'PENDING', 'PROCESSING'/);
});

test("문서 작업 취소 migration은 상태와 감사 시각을 추가하고 취소된 PENDING을 선점하지 않는다", () => {
  const migration = readFileSync(
    "supabase/migrations/20260825100000_document_generation_job_cancellation.sql",
    "utf8"
  );
  assert.match(migration, /cancel_requested_at TIMESTAMPTZ/);
  assert.match(migration, /cancel_requested_by BIGINT REFERENCES public\.users\(id\)/);
  assert.match(migration, /cancelled_at TIMESTAMPTZ/);
  assert.match(migration, /worker_lease_id UUID/);
  assert.match(migration, /worker_heartbeat_at TIMESTAMPTZ/);
  assert.match(migration, /worker_lease_expires_at TIMESTAMPTZ/);
  assert.match(migration, /'CANCELLED'/);
  assert.match(migration, /FOR UPDATE SKIP LOCKED/);
  assert.match(
    migration,
    /candidate\.status = 'PENDING'\s+AND candidate\.cancel_requested_at IS NULL/
  );
  assert.match(migration, /p_worker_lease_id UUID/);
});

test("PROCESSING orphan recovery는 취소 요청과 확인 가능한 lease 만료를 모두 요구한다", () => {
  const migration = readFileSync(
    "supabase/migrations/20260825100000_document_generation_job_cancellation.sql",
    "utf8"
  );
  const recovery = migration.slice(
    migration.indexOf(
      "CREATE OR REPLACE FUNCTION public.recover_cancelled_document_generation_jobs"
    )
  );
  assert.match(recovery, /job\.status = 'PROCESSING'/);
  assert.match(recovery, /job\.cancel_requested_at IS NOT NULL/);
  assert.match(recovery, /job\.worker_lease_id IS NOT NULL/);
  assert.match(recovery, /job\.worker_lease_expires_at IS NOT NULL/);
  assert.match(recovery, /job\.worker_lease_expires_at <= CURRENT_TIMESTAMP/);
  assert.doesNotMatch(recovery, /started_at\s*[+<>=]/);
  assert.doesNotMatch(recovery, /updated_at\s*[+<>=].*INTERVAL/);
});

test("orphan recovery는 게시 완료 checkpoint가 있으면 PARTIAL_SUCCESS를 보존한다", () => {
  const migration = readFileSync(
    "supabase/migrations/20260825100000_document_generation_job_cancellation.sql",
    "utf8"
  );
  assert.match(migration, /jsonb_array_elements\(job\.result_files\)/);
  assert.match(migration, /result->>'status' = 'COMPLETED'/);
  assert.match(migration, /THEN 'PARTIAL_SUCCESS'\s+ELSE 'CANCELLED'/);
});

test("사용자 취소 API는 공통·레거시 원자 RPC만 호출한다", () => {
  const route = readFileSync("app/api/document-generation/jobs/[jobId]/cancel/route.ts", "utf8");
  const migration = readFileSync("supabase/migrations/20260911025729_automation_jobs_common_v1.sql", "utf8");
  assert.match(route, /checkPermission\("journal:write"\)/);
  assert.match(route, /rpc\("cancel_document_automation_job"/);
  assert.match(route, /recover_cancelled_document_generation_jobs/);
  assert.doesNotMatch(route, /\.update\(/);
  assert.match(migration, /DOCUMENT_AUTOMATION_CANCEL_STATE_MISMATCH/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.cancel_document_automation_job\(UUID,BIGINT\)/);
});

test("Worker heartbeat는 common/legacy lease를 하나의 ownership RPC로 갱신한다", () => {
  const route = readFileSync("app/api/document-worker/jobs/[id]/cancel-status/route.ts", "utf8");
  const migration = readFileSync("supabase/migrations/20260911025729_automation_jobs_common_v1.sql", "utf8");
  assert.match(route, /isAuthorizedDocumentWorker/);
  assert.match(route, /renew_document_automation_job_lease/);
  assert.match(route, /p_automation_job_id: automationJobId/);
  assert.match(route, /p_worker_lease_id: workerLeaseId/);
  assert.match(route, /p_result_files: Array\.isArray\(body\.result_files\)/);
  assert.match(migration, /CREATE OR REPLACE FUNCTION public\.renew_document_automation_job_lease/);
  assert.match(migration, /job\.worker_id = p_worker_id/);
  assert.match(migration, /job\.worker_lease_id = p_worker_lease_id/);
  assert.match(migration, /job\.status IN \('RUNNING', 'CANCEL_REQUESTED'\)/);
});

test("Worker 완료 API는 common/legacy terminal을 원자적으로 기록하고 stale overwrite를 막는다", () => {
  const route = readFileSync("app/api/document-worker/jobs/[id]/complete/route.ts", "utf8");
  const migration = readFileSync("supabase/migrations/20260911025729_automation_jobs_common_v1.sql", "utf8");
  assert.match(route, /"CANCELLED"/);
  assert.match(route, /complete_document_automation_job/);
  assert.match(route, /p_effect_uncertain: effectUncertain/);
  assert.match(migration, /DOCUMENT_LEGACY_TERMINAL_NOT_OWNED/);
  assert.match(migration, /DOCUMENT_AUTOMATION_TERMINAL_NOT_OWNED/);
  assert.match(migration, /worker_id = p_worker_id AND worker_lease_id = p_worker_lease_id/);
  assert.match(migration, /status IN \('RUNNING', 'CANCEL_REQUESTED'\)/);
});

test("부분 publish는 legacy PARTIAL_SUCCESS와 common CONFIRM_REQUIRED를 분리한다", () => {
  const migration = readFileSync("supabase/migrations/20260911025729_automation_jobs_common_v1.sql", "utf8");
  const fnStart = migration.indexOf("CREATE OR REPLACE FUNCTION public.complete_document_automation_job");
  const fnEnd = migration.indexOf("CREATE OR REPLACE FUNCTION public.mark_document_automation_effect_started", fnStart);
  const fn = migration.slice(fnStart, fnEnd);
  assert.match(fn, /confirmed_effect BOOLEAN/);
  assert.match(fn, /file->>'status' = 'COMPLETED'/);
  assert.match(fn, /WHEN p_effect_uncertain THEN 'CONFIRM_REQUIRED'[\s\S]*WHEN safe_complete THEN 'COMPLETED'[\s\S]*WHEN confirmed_effect THEN 'CONFIRM_REQUIRED'[\s\S]*WHEN p_legacy_status = 'CANCELLED' THEN 'CANCELLED'/);
  assert.match(fn, /result_code = CASE WHEN safe_complete THEN 'DOCUMENT_FILES_CONFIRMED'[\s\S]*WHEN common_status = 'CONFIRM_REQUIRED' THEN 'DOCUMENT_EFFECT_UNCERTAIN'/);
});

test("claim과 orphan recovery API는 Worker token 경계와 atomic Document claim RPC를 유지한다", () => {
  const claim = readFileSync("app/api/document-worker/jobs/claim/route.ts", "utf8");
  const recovery = readFileSync("app/api/document-worker/jobs/recover-cancelled/route.ts", "utf8");
  assert.match(claim, /isAuthorizedDocumentWorker/);
  assert.match(claim, /claim_next_document_automation_job/);
  assert.match(claim, /claim_next_document_automation_job/);
  assert.match(recovery, /isAuthorizedDocumentWorker/);
  assert.match(recovery, /recover_cancelled_document_generation_jobs/);
});

test("CANCELLED는 running 작업이 아니며 새 queue를 차단하지 않는다", () => {
  const polling = readFileSync("lib/document-generation/polling.ts", "utf8");
  const queueMigration = readFileSync(
    "supabase/migrations/20260824135437_preliminary_survey_document_policy.sql",
    "utf8"
  );
  assert.match(polling, /CANCELLED: "다시 생성"/);
  assert.match(queueMigration, /status IN \('PENDING', 'PROCESSING'\)/);
  assert.doesNotMatch(queueMigration, /status IN \('PENDING', 'PROCESSING', 'CANCELLED'\)/);
});

test("manager_email과 invoice_email은 서로 다른 스냅샷 필드다", () => {
  const source = readFileSync("lib/document-generation/snapshot.ts", "utf8");
  assert.match(source, /manager_email: normalizeText\(target\.manager_email\)/);
  assert.match(source, /invoice_email: normalizeText\(businessInfo\?\.invoice_email\)/);
});

test("Windows Worker는 원본을 복사하고 COM을 finally에서 종료한다", () => {
  const source = readFileSync("document_worker.py", "utf8");
  assert.match(source, /shutil\.copy2\(template_file, working_file\)/);
  assert.match(source, /hwp\.Save\(True\)/);
  assert.match(source, /HWPX \{stage\} 단계 실패/);
  assert.match(source, /hwp\.Quit\(\)/);
  assert.match(source, /excel\.Quit\(\)/);
  assert.match(source, /DispatchEx\("Excel\.Application"\)/);
  assert.match(source, /def publish_file/);
  assert.match(source, /except PermissionError/);
});
test("템플릿 업로드는 배포 런타임의 전역 File 객체에 의존하지 않는다", () => {
  const source = readFileSync("app/api/document-templates/route.ts", "utf8");
  assert.match(source, /function isUploadedFile/);
  assert.doesNotMatch(source, /instanceof File/);
  assert.match(source, /correlationId/);
  assert.match(source, /DOCUMENT_TEMPLATE_/);
});
test("Storage 내부 경로는 한글 원본 파일명 대신 ASCII 키를 사용한다", () => {
  const source = readFileSync("app/api/document-templates/route.ts", "utf8");
  const constants = readFileSync("lib/document-generation/constants.ts", "utf8");
  assert.match(constants, /"first-half"/);
  assert.match(constants, /"second-half"/);
  assert.match(constants, /"annual"/);
  assert.match(source, /templateMeasurementPeriodStorageSegment/);
  assert.doesNotMatch(source, /uploadedPath = .*file\.name/);
  assert.match(source, /original_filename: file\.name/);
});
test("한글 Worker는 Boolean 저장 인수와 단계별 오류를 사용한다", () => {
  const source = readFileSync("document_worker.py", "utf8");
  assert.match(source, /hwp\.Save\(True\)/);
  assert.match(source, /HWPX \{stage\} 단계 실패/);
});
test("Worker 템플릿 다운로드는 로컬 API가 파일 바이트를 직접 전달한다", () => {
  const route = readFileSync(
    "app/api/document-worker/jobs/[id]/templates/[templateId]/route.ts",
    "utf8"
  );
  const worker = readFileSync("document_worker.py", "utf8");
  assert.match(route, /\.download\(template\.storage_path\)/);
  assert.match(route, /new NextResponse\(bytes/);
  assert.doesNotMatch(route, /createSignedUrl|NextResponse\.redirect/);
  assert.match(worker, /destination\.write_bytes/);
  assert.match(worker, /템플릿 다운로드 실패 \(HTTP/);
  assert.doesNotMatch(worker, /payload\.get\("signedUrl"\)/);
});
test("Worker 템플릿 API는 선택 문서와 연도·주기로 다운로드 권한을 검증한다", () => {
  const route = readFileSync(
    "app/api/document-worker/jobs/[id]/templates/[templateId]/route.ts",
    "utf8"
  );
  assert.match(route, /selected_documents, measurement_year, measurement_period/);
  assert.match(route, /selectedDocuments\.includes\(template\.document_type\)/);
  assert.match(route, /isTemplatePeriodApplicable/);
  assert.doesNotMatch(route, /payload\.templates|payloadTemplateIds/);
});
test("실패 재시도 선택창은 실제 실패한 문서만 기본 선택한다", () => {
  const source = readFileSync("components/features/NewBusinessDocumentGeneration.tsx", "utf8");
  assert.match(source, /\["PARTIAL_SUCCESS", "FAILED"\]\.includes/);
  assert.match(source, /file\.status !== "COMPLETED"/);
});
test("문서 Worker는 Realtime 신호와 6시간 안전 확인을 사용한다", () => {
  const worker = readFileSync("document_worker.py", "utf8");
  const runtime = readFileSync("document_worker_realtime.py", "utf8");
  assert.match(worker, /DOCUMENT_WORKER_RECOVERY_POLL_SECONDS/);
  assert.match(worker, /PENDING queue 안전 확인 주기/);
  assert.match(worker, /DOCUMENT_WORKER_REALTIME_ENABLED/);
  assert.match(worker, /Global\\MeasurementJournalDocumentWorker/);
  assert.match(worker, /이미 실행 중인 문서 Worker가 있어 중복 프로세스를 종료합니다/);
  assert.ok(runtime.includes("DEFAULT_RECOVERY_POLL_SECONDS = 6 * 60 * 60"));
  assert.ok(runtime.includes("max(DEFAULT_RECOVERY_POLL_SECONDS, configured)"));
  assert.ok(runtime.includes("REALTIME_DEBOUNCE_SECONDS = 0.75"));
  assert.ok(runtime.includes("REALTIME_EMPTY_RETRY_DELAYS = (2, 3)"));
  assert.ok(runtime.includes('await self.coordinator.wake("startup")'));
  assert.ok(runtime.includes('await self.coordinator.wake("realtime-connected")'));
  assert.ok(runtime.includes("asyncio.Lock()"));
  assert.ok(runtime.includes("while processed < self.max_drain_jobs"));
  assert.match(worker, /CancelledJobRecoveryMonitor/);
  assert.match(worker, /DOCUMENT_WORKER_ORPHAN_RECOVERY_SECONDS = 5 \* 60/);
  assert.match(worker, /DOCUMENT_WORKER_HEARTBEAT_SECONDS = 15/);
  assert.doesNotMatch(worker, /taskkill|TerminateProcess|hwp\.exe.*kill|Excel.*kill/i);
});

test("Node WorkerDaemon은 background_jobs adaptive backoff를 사용하고 건강디딤돌·문서는 별도 실행한다", () => {
  const source = readFileSync("lib/automation/worker-daemon.ts", "utf8");
  assert.match(source, /background_jobs 전용 작업기/);
  assert.match(source, /문서 생성 Worker와 별도 실행/);
  assert.match(source, /nextWorkerPollingState/);
  assert.match(source, /\.neq\(.job_type., .national_support.\)/);
  assert.doesNotMatch(source, /runStaleNationalSupportWatchdog/);
  assert.doesNotMatch(source, /setInterval\(\(\) => this\.poll\(\), 5000\)/);
  assert.doesNotMatch(source, /document-worker\/jobs\/claim/);
});

test("Realtime은 개인정보 없는 common signal을 구독하고 common claim API를 유지한다", () => {
  const runtime = readFileSync("document_worker_realtime.py", "utf8");
  const migration = readFileSync("supabase/migrations/20260911025729_automation_jobs_common_v1.sql", "utf8");
  const claimRoute = readFileSync("app/api/document-worker/jobs/claim/route.ts", "utf8");
  assert.match(runtime, /event="INSERT"/);
  assert.match(runtime, /filter=REALTIME_FILTER/);
  assert.match(runtime, /automation_job_signals/);
  assert.match(migration, /AFTER INSERT ON public.document_generation_jobs/);
  assert.match(migration, /CREATE TABLE IF NOT EXISTS public.automation_job_signals/);
  assert.doesNotMatch(migration, /realtime.send/);
  assert.doesNotMatch(migration, /ADD TABLE public.document_generation_jobs/);
  assert.match(claimRoute, /claim_next_document_automation_job/);
});

test("Worker 로그와 Realtime 설정은 비밀값을 출력하지 않는다", () => {
  const worker = readFileSync("document_worker.py", "utf8");
  const runtime = readFileSync("document_worker_realtime.py", "utf8");
  assert.match(worker, /masked_supabase_url\(supabase_url\)/);
  assert.doesNotMatch(worker, /LOGGER\.[a-z]+\([^\n]*realtime_key/);
  assert.doesNotMatch(runtime, /LOGGER\.[a-z]+\([^\n]*apikey/);
});
test("트레이는 문서 Worker 전용 가상환경을 우선 사용한다", () => {
  const source = readFileSync("server-tray.ps1", "utf8");
  assert.match(source, /\.venv-document-worker\\Scripts\\python\.exe/);
  assert.match(source, /if \(-not \(Test-Path -LiteralPath \$workerPython\)\)/);
});
test("Windows 트레이는 서버와 Python Worker 로그를 UTF-8로 실행하고 읽는다", () => {
  const source = readFileSync("server-tray.ps1", "utf8");
  assert.match(source, /\[Console\]::InputEncoding = \$utf8NoBom/);
  assert.match(source, /\[Console\]::OutputEncoding = \$utf8NoBom/);
  assert.match(source, /\$env:PYTHONUTF8 = "1"/);
  assert.match(source, /\$env:PYTHONIOENCODING = "utf-8"/);
  assert.match(source, /chcp 65001 > nul && npm run dev:turbo/);
  assert.match(source, /Get-Content -Path .* -Encoding UTF8 -Tail 120 -Wait/);
});
test("Python 3.14 Worker는 충돌을 피한 전용 websockets 의존성을 사용한다", () => {
  const requirements = readFileSync("requirements-document-worker.in", "utf8");
  assert.match(requirements, /^websockets==16\.1\.1$/m);
  assert.doesNotMatch(requirements, /^realtime[=<>]/m);
});
