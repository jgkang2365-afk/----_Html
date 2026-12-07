import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { checkPermission } from "@/lib/auth/check-permission";
import { getUser } from "@/lib/auth/get-user";
import { normalizeContactName } from "@/lib/utils/data-utils";
import { resolveNationalSupportRepresentative } from "@/lib/national-support/representative";
import { hasNationalSupportApplicationInformation, isConfirmedNationalSupportStatus, normalizeElevenDigitNumber } from "@/lib/national-support/eligibility";
import { nationalSupportIdempotencyKey } from "@/lib/automation/jobs";
import { createAdminClient } from "@/lib/supabase/admin";
import { readNationalSupportExecutionDecision } from "@/lib/national-support/automation-contract";
import { matchesNationalSupportTargetKey, NATIONAL_SUPPORT_TARGET_KEY_MISMATCH } from "@/lib/national-support/apply-boundaries";

/**
 * 건강디딤돌 자동 신청 API
 * POST /api/businesses/national-support/apply
 */
function confirmedSkip() {
  return NextResponse.json({
    success: true,
    resultCode: "CONFIRMED_SKIP",
    message: "국고지원 여부가 확정되었습니다. 다시 조회하려면 상세에서 수동 수정으로 '선택'을 저장해 주세요.",
  });
}

export async function POST(request: NextRequest) {
  const correlationId = randomUUID();
  try {
    // 권한 검증
    await checkPermission("journal:write");

    const user = await getUser();
    if (!user) {
      return NextResponse.json(
        { error: "로그인이 필요합니다." },
        { status: 401 }
      );
    }

    const body = await request.json();
    const requestId = request.headers.get("Idempotency-Key")?.trim() || String(body.request_id || "").trim() || randomUUID();
    const {
      target_id,
      period: requestedPeriod,
      code: requestedCode,
      year: requestedYear,
      mode = "lookup_only",
      intent: requestedIntent,
    } = body;

    if (mode === "final_lookup") {
      return NextResponse.json({
        error: "최종 결과 조회는 내부 후속 작업으로만 실행할 수 있습니다.",
        errorCode: "NATIONAL_SUPPORT_FINAL_LOOKUP_INTERNAL_ONLY",
      }, { status: 400 });
    }

    let jobMode: "apply_if_missing" | "lookup_only" = mode === "apply_if_missing"
      ? mode
      : "lookup_only";
    if (requestedIntent === "automatic") {
      return NextResponse.json({ error: "자동 조회는 저장된 측정예정일에 따라 예약됩니다.",
        errorCode: "NATIONAL_SUPPORT_AUTOMATIC_SCHEDULE_ONLY" }, { status: 409 });
    }
    const intent = "direct" as const;

    // 필수 입력값 검증 (담당자명 및 연락처는 결과 조회 시 필수 항목이 아니므로 제외)
    if (!target_id || !requestedPeriod || !requestedCode || !requestedYear) {
      return NextResponse.json(
        { error: "필수 요청 항목이 누락되었습니다." },
        { status: 400 }
      );
    }

    const { data: canonicalTarget, error: targetError } = await createAdminClient()
      .from("measurement_target_business")
      .select("id, code, year, period, representative_name, industrial_accident_number, commencement_number, manager_name, manager_mobile, is_registered, national_support_status")
      .eq("id", target_id).maybeSingle();
    if (targetError) throw targetError;
    if (!canonicalTarget) {
      return NextResponse.json({ error: "대상 사업장 정보를 찾을 수 없습니다." }, { status: 404 });
    }
    if (!matchesNationalSupportTargetKey(
      { code: requestedCode, year: requestedYear, period: requestedPeriod }, canonicalTarget,
    )) {
      return NextResponse.json({
        error: "요청한 사업장 코드·연도·주기가 대상 사업장과 일치하지 않습니다.",
        errorCode: NATIONAL_SUPPORT_TARGET_KEY_MISMATCH,
      }, { status: 409 });
    }
    if (isConfirmedNationalSupportStatus(canonicalTarget.national_support_status)) return confirmedSkip();

    const { id: canonicalTargetId, code, year, period } = canonicalTarget;
    const executionTarget = {
      target_id: canonicalTargetId, code: String(code), year: Number(year), period: String(period),
    };
    const executionDecision = await readNationalSupportExecutionDecision(
      createAdminClient(), executionTarget, { intent, mode: jobMode },
    );
    if (executionDecision.action === "skip") {
      return NextResponse.json({ success: true, resultCode: executionDecision.resultCode,
        message: executionDecision.resultCode === "JOURNAL_REGISTERED_SKIP"
          ? "측정일지가 등록되어 자동 조회·신청을 시작하지 않았습니다. 직접 결과 조회는 가능합니다."
          : "거래종료 또는 활성 상태가 아닌 사업장은 건강디딤돌 조회·신청에서 제외됩니다." });
    }
    let lookupOnlyReason: string | undefined;
    if (jobMode === "apply_if_missing" && executionDecision.mode === "lookup_only") {
      lookupOnlyReason = "JOURNAL_REGISTERED";
      jobMode = "lookup_only";
    }
    const { data: businessInfo, error: businessInfoError } = await createAdminClient()
      .from("business_info")
      .select("representative_name, national_support_representative_name")
      .eq("code", code)
      .maybeSingle();
    if (businessInfoError) throw businessInfoError;
    const effectiveRepresentative = resolveNationalSupportRepresentative(
      businessInfo?.national_support_representative_name,
      businessInfo?.representative_name || canonicalTarget.representative_name,
    );
    if (!effectiveRepresentative) {
      return NextResponse.json({ error: "신청 대표자 정보가 없습니다." }, { status: 400 });
    }

    const normalizedSanjae = normalizeElevenDigitNumber(canonicalTarget.industrial_accident_number);
    const normalizedCommencement = normalizeElevenDigitNumber(canonicalTarget.commencement_number);
    if (!normalizedSanjae || !normalizedCommencement) {
      return NextResponse.json(
        { error: "저장된 산재관리번호와 사업개시번호가 각각 정확한 11자리여야 합니다. 상세에서 저장한 뒤 조회해 주세요." },
        { status: 400 },
      );
    }

    if (jobMode === "apply_if_missing" && !hasNationalSupportApplicationInformation({
      industrial_accident_number: normalizedSanjae,
      commencement_number: normalizedCommencement,
      representative_name: effectiveRepresentative,
      manager_name: canonicalTarget.manager_name,
      manager_mobile: canonicalTarget.manager_mobile,
    })) {
      lookupOnlyReason = "MISSING_APPLICATION_INFORMATION";
      jobMode = "lookup_only";
    }

    const jobPayload = {
      target_id: canonicalTargetId,
      sanjae: normalizedSanjae,
      commencement: normalizedCommencement,
      representative: effectiveRepresentative,
      contact_name: normalizeContactName(canonicalTarget.manager_name) || "",
      contact_phone: canonicalTarget.manager_mobile || "",
      period,
      code,
      year,
      requested_by: user.id,
      intent,
      mode: jobMode,
      lookup_only_reason: lookupOnlyReason,
    };

    const { data: automationJob, error: enqueueError } = await createAdminClient()
      .rpc("enqueue_direct_national_support_job", {
        p_key: nationalSupportIdempotencyKey(jobMode === "apply_if_missing" ? "apply" : "lookup",
          String(code), year, period, requestId),
        p_payload: jobPayload,
        p_requested_by: Number(user.id),
      });
    if (enqueueError?.message === "NATIONAL_SUPPORT_PORTAL_PAUSED") {
      return NextResponse.json({ error: "공단 접근이 중단되었습니다. 관리자 확인 후 조회를 재개할 수 있습니다.",
        errorCode: enqueueError.message }, { status: 503 });
    }
    if (enqueueError?.message === "NATIONAL_SUPPORT_CONFIRMED_SKIP") return confirmedSkip();
    if (enqueueError?.message === "NATIONAL_SUPPORT_TARGET_STATUS_SKIP") {
      return NextResponse.json({ success: true, resultCode: "TARGET_STATUS_SKIP",
        message: "거래종료 또는 활성 상태가 아닌 사업장은 건강디딤돌 조회·신청에서 제외됩니다." });
    }
    if (enqueueError?.message === NATIONAL_SUPPORT_TARGET_KEY_MISMATCH) {
      return NextResponse.json({ error: "대상 사업장의 코드·연도·주기가 변경되었습니다.",
        errorCode: NATIONAL_SUPPORT_TARGET_KEY_MISMATCH }, { status: 409 });
    }
    if (enqueueError) throw enqueueError;

    // The target lane may return another user's or a scheduled active job.
    // Neither its identifier nor its payload belongs in this response.
    if (automationJob.requested_by !== Number(user.id)) {
      return NextResponse.json({
        error: "다른 건강디딤돌 작업이 진행 중입니다.",
        errorCode: "NATIONAL_SUPPORT_ALREADY_RUNNING",
      }, { status: 409 });
    }

    const queuedMode = automationJob.request_payload?.mode ?? jobMode;
    const reason = automationJob.request_payload?.lookup_only_reason;
    const lookupOnlyMessage = reason === "JOURNAL_REGISTERED"
      ? "이미 측정일지가 등록되어 조회만 진행합니다."
      : reason === "APPLICATION_HISTORY"
        ? "기존 신청 또는 처리 이력이 있어 조회만 진행합니다."
        : reason === "MISSING_APPLICATION_INFORMATION"
          ? "단일 신청 대표자, 실제 담당자명 또는 010 휴대전화 확인이 필요해 조회만 진행합니다."
          : undefined;
    return NextResponse.json({
      success: true,
      message: queuedMode === "apply_if_missing"
        ? "건강디딤돌 조회 및 자동 신청 작업이 백그라운드 작업자에 전달되었습니다."
        : "건강디딤돌 조회 작업이 백그라운드 작업자에 전달되었습니다. 결과는 잠시 후 반영됩니다.",
      jobId: automationJob.id,
      mode: queuedMode,
      lookupOnlyMessage,
    });

  } catch (error: any) {
    console.error("[NationalSupportQueue] API 처리 오류", {
      correlationId,
      errorCode: "NATIONAL_SUPPORT_API_FAILED",
      code: error?.code || null,
      message: error?.message || null,
    });
    return NextResponse.json(
      {
        error: "자동 신청 기동 중 내부 오류가 발생했습니다.",
        errorCode: "NATIONAL_SUPPORT_API_FAILED",
        correlationId,
      },
      { status: 500 },
    );
  }
}

