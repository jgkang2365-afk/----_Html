import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (...parts: string[]) => fs.readFileSync(path.join(root, ...parts), "utf8");

test("수동 상태는 confirmed 결과에도 현재 내부 상태 원천으로 갱신된다", () => {
  const migration = read("supabase/migrations/20260915090000_add_national_support_representative.sql");
  const terminal = migration.slice(
    migration.indexOf("CREATE OR REPLACE FUNCTION public.complete_national_support_automation_job"),
    migration.indexOf("CREATE OR REPLACE FUNCTION public.sync_manual_national_support_application"),
  );
  const manual = migration.slice(migration.indexOf("CREATE OR REPLACE FUNCTION public.sync_manual_national_support_application"));

  assert.match(migration, /ADD COLUMN IF NOT EXISTS status_source text NULL/);
  assert.match(migration, /status_source IN \('manual_internal', 'confirmed_result'\)/);
  assert.match(terminal, /'confirmed_result'/);
  assert.match(terminal, /status_source=EXCLUDED\.status_source/);
  assert.match(manual, /'manual_internal'/);
  assert.match(manual, /SET national_support_status = EXCLUDED\.national_support_status,[\s\S]*status_source = EXCLUDED\.status_source,[\s\S]*updated_at = CURRENT_TIMESTAMP;/);
  assert.doesNotMatch(manual, /WHERE public\.national_support_application\.status_source IS DISTINCT FROM 'confirmed_result'/);
  assert.doesNotMatch(manual, /application_status\s*=\s*EXCLUDED\.|result\s*=\s*EXCLUDED\.|representative_name\s*=\s*EXCLUDED\./);
});

test("명시적 신청은 확정 원천이 있으면 조회 전용으로 제한하고 실제 재조회가 가능하다", () => {
  const route = read("app/api/businesses/national-support/apply/route.ts");
  assert.match(route, /application\?\.status_source === "confirmed_result"/);
  assert.match(route, /application\?\.result === "SUPPORT" \|\| application\?\.result === "NON_SUPPORT"/);
  assert.match(route, /jobMode = "lookup_only"/);
  assert.match(route, /enqueue_direct_national_support_job/);
  assert.doesNotMatch(route, /instantSync: true/);
});

test("업로드와 명시적 결과 등록/수정은 실제 확정 원천으로 저장한다", () => {
  for (const relativePath of [
    "app/api/businesses/national-support/upload/route.ts",
    "app/api/businesses/national-support/route.ts",
    "app/api/businesses/national-support/[id]/route.ts",
  ]) {
    assert.match(read(relativePath), /status_source: "confirmed_result"/);
  }
});
