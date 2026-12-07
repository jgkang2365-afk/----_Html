import assert from "node:assert/strict";
import test from "node:test";
import { NextRequest } from "next/server";
import { handleManualNationalSupportStatus } from "../lib/national-support/manual-status-handler";

function request(body: Record<string, unknown>) {
  return new NextRequest("http://localhost/api/businesses/national-support/manual-status", {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

const identity = { id: 10, code: "SYNTHETIC", year: 2026, period: "하반기" };

function fixture(role: "관리자" | "사용자" | null, rpcError?: string) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const database = {
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ name, args });
      return rpcError ? { data: null, error: { message: rpcError } } :
        { data: { id: 10, national_support_status: args.p_status === "RESET" ? null : args.p_status }, error: null };
    },
  };
  const dependencies = {
    getUser: async () => role ? { id: "1", role } : null,
    createAdminClient: () => database,
  } as unknown as Parameters<typeof handleManualNationalSupportStatus>[1];
  return { calls, dependencies };
}

for (const role of ["사용자", "관리자"] as const) {
  test(role + "는 기존 사업장의 확정값과 명시적 해제를 저장한다", async () => {
    const { calls, dependencies } = fixture(role);
    for (const status of ["대상", "비대상", "RESET"]) {
      const response = await handleManualNationalSupportStatus(request({ ...identity, national_support_status: status }), dependencies);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).data.national_support_status, status === "RESET" ? null : status);
    }
    assert.deepEqual(calls[2], { name: "set_manual_national_support_status", args: {
      p_target_id: 10, p_status: "RESET", p_code: "SYNTHETIC", p_year: 2026, p_period: "하반기",
    } });
  });
}

test("미로그인 사용자는 401이며 RPC를 호출하지 않는다", async () => {
  const { calls, dependencies } = fixture(null);
  const response = await handleManualNationalSupportStatus(request({ ...identity, national_support_status: "RESET" }), dependencies);
  assert.equal(response.status, 401);
  assert.equal(calls.length, 0);
});

test("명시적 해제 대신 누락·잘못된 값·불완전한 키가 오면 400이다", async () => {
  const { calls, dependencies } = fixture("사용자");
  for (const body of [identity, { ...identity, national_support_status: null },
    { ...identity, national_support_status: "clear" }, { ...identity, year: null, national_support_status: "RESET" }]) {
    assert.equal((await handleManualNationalSupportStatus(request(body), dependencies)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("수시 주기의 해제와 대상 지정은 RPC 전에 거부한다", async () => {
  const { calls, dependencies } = fixture("사용자");
  for (const status of ["RESET", "대상"]) {
    const response = await handleManualNationalSupportStatus(request({ ...identity, period: "하반기(수시)", national_support_status: status }), dependencies);
    assert.equal(response.status, 400);
  }
  assert.equal(calls.length, 0);
});

test("원천키 불일치와 진행 중인 외부 작업에는 충돌 응답을 반환한다", async () => {
  for (const error of ["NATIONAL_SUPPORT_TARGET_KEY_MISMATCH", "NATIONAL_SUPPORT_MANUAL_JOB_ACTIVE"]) {
    const { dependencies } = fixture("관리자", error);
    const response = await handleManualNationalSupportStatus(request({ ...identity, national_support_status: "RESET" }), dependencies);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).errorCode, error);
  }
});
