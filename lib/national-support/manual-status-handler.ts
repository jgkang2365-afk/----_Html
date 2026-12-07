import { NextRequest, NextResponse } from "next/server";
import type { createAdminClient } from "@/lib/supabase/admin";
import type { getUser } from "@/lib/auth/get-user";
import { isAdHocMeasurement } from "@/lib/national-support/eligibility";

type Dependencies = {
  getUser: typeof getUser;
  createAdminClient: typeof createAdminClient;
};

const rpcErrors: Record<string, { status: number; message: string }> = {
  NATIONAL_SUPPORT_TARGET_NOT_FOUND: { status: 404, message: "대상 사업장을 찾을 수 없습니다." },
  NATIONAL_SUPPORT_TARGET_KEY_MISMATCH: { status: 409, message: "사업장 코드·연도·주기가 변경되었습니다. 상세를 다시 열어 주세요." },
  NATIONAL_SUPPORT_MANUAL_JOB_ACTIVE: { status: 409, message: "조회 또는 신청 작업이 끝난 뒤 국고지원을 수정해 주세요." },
  NATIONAL_SUPPORT_MANUAL_STATUS_INVALID: { status: 400, message: "국고지원 상태를 다시 선택해 주세요." },
  NATIONAL_SUPPORT_MANUAL_AD_HOC: { status: 400, message: "수시 주기는 비대상만 저장할 수 있습니다." },
};

export async function handleManualNationalSupportStatus(
  request: NextRequest,
  { getUser, createAdminClient }: Dependencies,
) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  if (user.role !== "사용자" && user.role !== "관리자") {
    return NextResponse.json({ error: "국고지원 수동 수정 권한이 없습니다." }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const { id, code, year, period, national_support_status } = body ?? {};
  if (national_support_status !== "대상" && national_support_status !== "비대상" && national_support_status !== "RESET") {
    return NextResponse.json({ error: "국고지원 상태를 선택해 주세요." }, { status: 400 });
  }
  if ((typeof id !== "number" && typeof id !== "string") || !/^[1-9]\d*$/.test(String(id)) ||
      !Number.isSafeInteger(Number(id)) ||
      (typeof year !== "number" && typeof year !== "string") || !/^\d{4}$/.test(String(year)) ||
      typeof code !== "string" || !code.trim() || typeof period !== "string" || !period.trim()) {
    return NextResponse.json({ error: "대상 사업장 ID, 코드, 연도, 주기가 필요합니다." }, { status: 400 });
  }
  if (isAdHocMeasurement(period) && national_support_status !== "비대상") {
    return NextResponse.json({ error: rpcErrors.NATIONAL_SUPPORT_MANUAL_AD_HOC.message }, { status: 400 });
  }

  // The service-role RPC locks and verifies the exact current source key.
  const { data, error } = await createAdminClient().rpc("set_manual_national_support_status", {
    p_target_id: Number(id),
    p_status: national_support_status,
    p_code: code,
    p_year: Number(year),
    p_period: period,
  });
  if (error) {
    const known = rpcErrors[error.message];
    if (known) return NextResponse.json({ error: known.message, errorCode: error.message }, { status: known.status });
    console.error("[NationalSupport] 수동 상태 저장 실패", error.code);
    return NextResponse.json({ error: "국고지원 수동 수정에 실패했습니다." }, { status: 500 });
  }

  return NextResponse.json({ success: true, data });
}
