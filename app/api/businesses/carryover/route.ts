import { NextRequest, NextResponse } from "next/server";
import { checkPermission } from "@/lib/auth/check-permission";
import { createAdminClient } from "@/lib/supabase/admin";
import {
  isCarryoverPeriod,
  isValidCarryoverDestination,
  type CarryoverResult,
  type CarryoverTarget,
} from "@/lib/business/target-carryover";

function parseTarget(value: unknown): CarryoverTarget | null {
  if (!value || typeof value !== "object" || !("id" in value && "code" in value && "year" in value && "period" in value)) {
    return null;
  }
  const { id, code, year, period } = value;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1
    || typeof year !== "number" || !Number.isInteger(year) || year < 1900 || year > 9999
    || typeof code !== "string" || !code.trim() || code.length > 50
    || !isCarryoverPeriod(period)) return null;
  return { id, code, year, period };
}

export async function POST(request: NextRequest) {
  try {
    await checkPermission("journal:write");
  } catch (error) {
    if (error instanceof Error && error.message === "Unauthorized") {
      return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
    }
    return NextResponse.json({ error: "사업장 수정 권한이 필요합니다." }, { status: 403 });
  }

  const body = await request.json().catch(() => null);
  const { year, period, mode, targets } = body ?? {};
  if (typeof year !== "number" || !isCarryoverPeriod(period)
    || !isValidCarryoverDestination({ year, period })
    || (mode !== "preview" && mode !== "apply")
    || !Array.isArray(targets) || !targets.length || targets.length > 100) {
    return NextResponse.json({ error: "이월 대상과 현재보다 이후인 목적 주기를 확인해 주세요." }, { status: 400 });
  }
  const parsed: (CarryoverTarget | null)[] = targets.map(parseTarget);
  const valid = parsed.filter((target): target is CarryoverTarget => target !== null);
  if (valid.length !== targets.length || new Set(valid.map(target => target.id)).size !== valid.length) {
    return NextResponse.json({ error: "이월 대상의 사업장 정보가 누락되었거나 중복되었습니다." }, { status: 400 });
  }

  // App-level journal permission is required before using the privileged RPC.
  try {
    const { data, error } = await createAdminClient().rpc("carry_measurement_targets", {
      p_targets: valid,
      p_year: year,
      p_period: period,
      p_apply: mode === "apply",
    });
    if (error) {
      console.error("사업장 이월 처리 오류", error.code);
      if (error.code === "22023") {
        return NextResponse.json({ error: "목적 주기를 다시 선택해 주세요." }, { status: 400 });
      }
      return NextResponse.json({ error: "사업장 이월 처리 결과를 확인할 수 없습니다." }, { status: 500 });
    }
    if (!Array.isArray(data) || data.length !== valid.length) {
      return NextResponse.json({ error: "사업장 이월 응답이 불완전합니다." }, { status: 500 });
    }
    const results: CarryoverResult[] = data;
    return NextResponse.json({ results });
  } catch (error) {
    console.error("사업장 이월 요청 오류", error);
    return NextResponse.json({ error: "사업장 이월 처리 결과를 확인할 수 없습니다." }, { status: 500 });
  }
}
