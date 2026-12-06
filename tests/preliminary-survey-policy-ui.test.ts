import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { NextRequest } from "next/server";
import type { SessionData } from "../lib/auth/session";
import { stubModule } from "./preliminary-survey-test-stubs";

const read = (path: string) => readFileSync(path, "utf8");

test("PC·모바일 관리 메뉴와 관리 페이지에는 지정한계만 있고 폐기된 정책 UI는 없다", () => {
  const quotaPage = read("app/admin/quotas/page.tsx");
  for (const file of ["components/layout/Sidebar.tsx", "components/layout/Header.tsx"]) {
    const menu = read(file);
    assert.match(menu, /href: "\/admin\/quotas", label: "지정한계", [^}\n]*adminOnly: true/);
    assert.doesNotMatch(menu, /label: "[^"\n]*정책[^"\n]*"|preliminary-survey-policy/);
  }
  assert.match(quotaPage, /<h1[^>]*>지정한계<\/h1>/);
  assert.doesNotMatch(quotaPage, /PreliminarySurveyPolicyPanel|preliminary-survey-policy|>\s*정책\s*</);
});

test("정책 API는 관리자만 접근하고 ON 시작값 누락과 잘못된 날짜를 DB 접근 전에 거부한다", async (t) => {
  let session: SessionData | null = null;
  let dbCalls = 0;
  let saved: Record<string, unknown> | undefined;
  t.after(stubModule("../lib/auth/session", { getSession: async () => session }));
  t.after(stubModule("../lib/supabase/server", {
    async createClient() {
      dbCalls++;
      return {
        from(table: string) {
          assert.equal(table, "preliminary_survey_policy_settings");
          return {
            update(value: Record<string, unknown>) { saved = value; return this; },
            eq(column: string, key: string) {
              assert.equal(column, "policy_key");
              assert.equal(key, "process_changed_preliminary_survey");
              return this;
            },
            select() { return this; },
            async single() { return { data: saved ?? { enabled: false }, error: null }; },
          };
        },
      };
    },
  }));
  const { GET, PATCH } = require("../app/api/admin/preliminary-survey-policy/route") as
    typeof import("../app/api/admin/preliminary-survey-policy/route");
  const patch = (body: object) => PATCH(new NextRequest("http://localhost/api/admin/preliminary-survey-policy", {
    method: "PATCH", body: JSON.stringify(body),
  }));
  assert.equal((await GET()).status, 401);
  assert.equal((await patch({ enabled: false })).status, 401);
  session = { userId: 8, name: "일반 사용자", role: "사용자" };
  assert.equal((await GET()).status, 403);
  assert.equal((await patch({ enabled: false })).status, 403);

  session = { userId: 9, name: "테스트 관리자", role: "관리자" };
  const start = {
    enabled: true, effective_start_year: 2028, effective_start_period: "상반기",
    effective_start_measurement_date: "2028-02-29",
  };
  for (const invalid of [
    { enabled: "true" }, { effective_start_year: null }, { effective_start_year: 1999 },
    { effective_start_period: null }, { effective_start_period: "수시" },
    { effective_start_measurement_date: null }, { effective_start_measurement_date: "2028-02-30" },
  ]) {
    assert.equal((await patch({ ...start, ...invalid })).status, 400, JSON.stringify(invalid));
  }
  assert.equal(dbCalls, 0);
  const readBefore = await GET();
  assert.equal(readBefore.status, 200);
  assert.deepEqual(await readBefore.json(), { policy: { enabled: false } });
  assert.equal((await patch(start)).status, 200);
  assert.equal(saved?.effective_start_measurement_date, "2028-02-29");
  assert.equal(saved?.updated_by, 9);
  assert.equal((await patch({ enabled: false })).status, 200);
  assert.equal(saved?.enabled, false);
  assert.equal(saved?.effective_start_measurement_date, null);
});

test("기존 지정한계 API와 저장 흐름은 같은 경로를 유지한다", () => {
  const quotaPage = read("app/admin/quotas/page.tsx");

  assert.match(quotaPage, /fetch\(`\/api\/admin\/quotas\?year=\$\{year\}`\)/);
  assert.match(quotaPage, /fetch\("\/api\/admin\/quotas", \{/);
  assert.match(quotaPage, /change_reason: changeReason/);
});
