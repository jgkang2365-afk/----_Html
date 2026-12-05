import { NextRequest, NextResponse } from "next/server";
import { checkPermission } from "@/lib/auth/check-permission";
import { createClient } from "@/lib/supabase/server";
import {
  buildPersonAssignmentRows,
  filterPersonAssignmentRows,
  type PersonAssignmentRole,
} from "@/lib/preliminary-survey-v2/person-assignment-view";

export const dynamic = "force-dynamic";
const PLAN_BATCH_SIZE = 100; // Keep UUID IN filters below the local gateway URL limit.

function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

export async function GET(request: NextRequest) {
  try {
    await checkPermission("survey:read");
    const params = new URL(request.url).searchParams;
    const startDate = params.get("startDate") ?? "";
    const endDate = params.get("endDate") ?? "";
    if (!isDateOnly(startDate) || !isDateOnly(endDate) || startDate > endDate) {
      return NextResponse.json({ error: "조회 기간이 올바르지 않습니다." }, { status: 400 });
    }
    const employeeId = Number(params.get("employeeId") || 0) || null;
    const roleParam = params.get("role") ?? "";
    const role: PersonAssignmentRole | "" = roleParam === "measurement_assignee" || roleParam === "preliminary_surveyor"
      ? roleParam : "";
    const search = params.get("search") ?? "";
    const supabase = await createClient();

    const userResult = await supabase.from("users").select("id, name, is_active").eq("job", "측정");
    if (userResult.error) throw userResult.error;
    const rowsByKey = new Map<string, ReturnType<typeof buildPersonAssignmentRows>[number]>();
    let afterId: string | null = null;
    while (true) {
      const candidates: { data: Array<{ plan_id: string }> | null; error: Error | null } = await supabase.rpc("preliminary_survey_v2_person_candidate_plan_ids", {
        p_start_date: startDate, p_end_date: endDate, p_after_id: afterId, p_limit: PLAN_BATCH_SIZE,
      });
      if (candidates.error) throw candidates.error;
      const planIds: string[] = (candidates.data ?? []).map((item) => String(item.plan_id));
      if (!planIds.length) break;
      const planResult = await supabase.from("preliminary_survey_v2_plans")
        .select("id, measurement_target_business_id, recommended_date, participant_user_ids, participant_names, survey_method")
        .in("id", planIds);
      if (planResult.error) throw planResult.error;
      const plans = planResult.data ?? [];
      const targetIds = [...new Set(plans.map((plan: any) => Number(plan.measurement_target_business_id)))];
      const [assignmentResult, targetResult, fixedResult] = await Promise.all([
        supabase.from("preliminary_survey_v2_measurement_assignments")
          .select("plan_id, measurement_date, assignee_user_id, public_sample_code").in("plan_id", planIds),
        supabase.from("measurement_target_business")
          .select("id, code, business_name, address, measurement_date, daily_staff, measurer_id, collaborators")
          .in("id", targetIds),
        supabase.from("preliminary_survey_v2_fixed_assignments")
          .select("measurement_target_business_id, measurement_date, assignee_user_id").in("measurement_target_business_id", targetIds),
      ]);
      if (assignmentResult.error || targetResult.error || fixedResult.error) {
        throw assignmentResult.error || targetResult.error || fixedResult.error;
      }
      for (const row of buildPersonAssignmentRows({
        targets: (targetResult.data ?? []) as any,
        plans: plans as any,
        assignments: (assignmentResult.data ?? []) as any,
        fixedAssignments: (fixedResult.data ?? []) as any,
        users: (userResult.data ?? []) as any,
      })) rowsByKey.set(row.key, row);
      afterId = planIds[planIds.length - 1];
      if (planIds.length < PLAN_BATCH_SIZE) break;
    }
    const rows = filterPersonAssignmentRows([...rowsByKey.values()],
      { startDate, endDate, employeeId, role, search });
    return NextResponse.json({
      rows,
      users: (userResult.data ?? []).map((user: any) => ({ id: Number(user.id), name: String(user.name ?? "") })),
    }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const status = message === "Unauthorized" ? 401 : message === "Forbidden" ? 403 : 500;
    if (status === 500) console.error("Person assignments request failed", error);
    return NextResponse.json({ error: status === 401 ? "로그인이 필요합니다."
      : status === 403 ? "조회 권한이 없습니다." : "개인별 배정 현황을 조회하지 못했습니다." }, { status });
  }
}
