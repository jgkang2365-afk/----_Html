import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const flowSource = readFileSync(
  path.join(root, "scratch", "national_support_flow_cli.py"),
  "utf8",
);
const lookupSource = readFileSync(
  path.join(root, "scratch", "apply_national_support_cli.py"),
  "utf8",
);
const workerSource = readFileSync(
  path.join(root, "lib", "automation", "national-support-worker.ts"),
  "utf8",
);
const applyApiSource = readFileSync(
  path.join(root, "app", "api", "businesses", "national-support", "apply", "route.ts"),
  "utf8",
);
const targetManagementSource = readFileSync(
  path.join(root, "components", "features", "MeasurementTargetBusinessManagement.tsx"),
  "utf8",
);
const migrationSource = readFileSync(
  path.join(
    root,
    "supabase",
    "migrations",
    "20260718_limit_national_support_worker_concurrency.sql",
  ),
  "utf8",
);

test("업체 단위 통합 CLI는 WebDriver 하나를 조회와 신청에 재사용한다", () => {
  const executeFlow = flowSource.slice(flowSource.indexOf("def execute_flow("));
  assert.equal((executeFlow.match(/driver = create_driver\(\)/g) || []).length, 1);
  assert.match(executeFlow, /lookup_with_driver\(\s*driver,/);
  assert.match(executeFlow, /if lookup_result == "NO_RESULT" and not lookup_only:/);
  assert.match(executeFlow, /apply_with_driver\(\s*driver,/);
  assert.match(executeFlow, /finally:[\s\S]*driver\.quit\(\)/);
});

test("신청은 통합 CLI를 사용하고 개별·일괄·후속 결과 조회는 조회 전용 CLI를 사용한다", () => {
  assert.match(workerSource, /runCrawler[\s\S]*?"national_support_flow_cli\.py"[\s\S]*?"--lookup-only"/);
  assert.match(workerSource, /runIntegratedFlow[\s\S]*?"national_support_flow_cli\.py"/);
  assert.match(workerSource, /if \(mode === "apply_if_missing"\)[\s\S]*runIntegratedFlow\(payload, options\.onWorkerEvent\)/);
  assert.match(workerSource, /const lookupResult = resultCode\([\s\S]*await runCrawler\(payload, options\.onWorkerEvent\)/);
  assert.match(workerSource, /if \(mode === "final_lookup"\)/);
  assert.match(lookupSource, /health-support\/step-stone\/cont\/sub1/);
  assert.match(lookupSource, /classify_lookup_candidates/);
  assert.match(targetManagementSource, /mode: "lookup_only" \| "apply_if_missing" = "lookup_only"/);
  assert.match(targetManagementSource, /handleCheckResult\(editingItem, "apply_if_missing"\)/);
  assert.match(applyApiSource, /NATIONAL_SUPPORT_FINAL_LOOKUP_INTERNAL_ONLY/);
  assert.doesNotMatch(applyApiSource, /const jobMode = mode === "apply_if_missing" \|\| mode === "final_lookup"/);
});

test("DB는 건강디딤돌 processing 작업을 한 건으로 제한한다", () => {
  assert.match(
    migrationSource,
    /CREATE UNIQUE INDEX IF NOT EXISTS uq_background_jobs_one_processing_national_support/,
  );
  assert.match(migrationSource, /job_type = 'national_support'/);
  assert.match(migrationSource, /status = 'processing'/);
});

test("측정대상 목록은 focus/visibility 복귀 시 상태를 한 번 복구한다", () => {
  assert.match(targetManagementSource, /cache: "no-store"/);
  assert.match(targetManagementSource, /"신청중", "조회중", "신청완료대기"/);
  assert.doesNotMatch(targetManagementSource, /hasPendingNationalSupport \? 3000 : 15000/);
  assert.match(targetManagementSource, /window\.addEventListener\("focus", refreshWhenVisible\)/);
  assert.match(targetManagementSource, /document\.addEventListener\("visibilitychange", refreshWhenVisible\)/);
});
