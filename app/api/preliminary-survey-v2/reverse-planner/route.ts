import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasAdminEditProof } from "@/lib/auth/admin-edit-proof";
import { createClient } from "@/lib/supabase/server";
import { canManagePreliminarySurvey } from "@/lib/preliminary-survey-v2/access";
import { measurementDayFormsFrom } from "@/lib/business/measurement-day-form";
import { currentMeasurementDates, postSeptemberMeasurementDates } from "@/lib/preliminary-survey-v2/current-measurement";
import {
  resolveAutomaticMeasurementAssignments,
  withAutomaticMeasurementAssignments,
} from "@/lib/preliminary-survey-v2/reverse-planner/automatic-measurement-assignment";
import { createRouteMetrics } from "@/lib/preliminary-survey-v2/route-metrics";
import { candidateDates, earliestMeasurementDate } from "@/lib/preliminary-survey-v2/reverse-planner/candidate-dates";
import { sourceFingerprint } from "@/lib/preliminary-survey-v2/reverse-planner/fingerprint";
import { resolveLazyRouteEvidence } from "@/lib/preliminary-survey-v2/reverse-planner/lazy-route";
import { createPreviewToken, verifyPreviewToken } from "@/lib/preliminary-survey-v2/reverse-planner/preview-token";
import { buildPlanningSnapshot } from "@/lib/preliminary-survey-v2/reverse-planner/snapshot";
import { adminOverrideSourceChanged, isAdminExplicitOverridePlan } from "@/lib/preliminary-survey-v2/reverse-planner/admin-override-protection";
import { prepareAdminMeasurementEdit } from "@/lib/preliminary-survey-v2/reverse-planner/admin-measurement-edit";
import { planPreliminarySurveyGivenFixedAssignments, rankedCandidatesForTarget, validateCandidateForSave, validateCandidateHardRules } from "@/lib/preliminary-survey-v2/reverse-planner/solver";
import type { PlannerCandidate, PlanningSnapshot } from "@/lib/preliminary-survey-v2/reverse-planner/types";

export const dynamic = "force-dynamic";
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ADMIN_EVIDENCE_REQUIRED = new Set(["ROUTE_EVIDENCE_REQUIRED", "MEASUREMENT_ASSIGNMENT_ROUTE_REQUIRED"]);

function validDate(value: string) {
  if (!DATE_ONLY.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function targetAssignmentBaseline(target: PlanningSnapshot["targets"][number]) {
  return (target.existingPlan?.assignments ?? []).map((assignment) => ({
    measurementDate: assignment.measurementDate,
    assigneeUserId: assignment.assigneeUserId,
    surveyCode: assignment.surveyCode,
    publicSampleCode: assignment.publicSampleCode,
    updatedAtMs: new Date(assignment.updatedAt ?? "").getTime(),
  }));
}

function schemaMissing(error: any) {
  return ["42P01", "42703", "PGRST202", "PGRST205"].includes(String(error?.code ?? ""))
    || (String(error?.code ?? "") === "42883"
      && /apply_preliminary_survey_v2_reverse_planner|confirm_preliminary_survey_v2_fixed_assignment|release_preliminary_survey_v2_fixed_assignment/i
        .test(String(error?.message ?? "")));
}

async function loadJournalRows(supabase: any, codes: string[]) {
  const rows: any[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.from("measurement_journal")
      .select("id, code, measurement_year, measurement_period").in("code", codes)
      .order("id").range(offset, offset + pageSize - 1);
    if (error) return { data: [], error };
    rows.push(...(data ?? []));
    if ((data ?? []).length < pageSize) return { data: rows, error: null };
  }
}

async function loadSnapshot(supabase: any, measurementDate: string, mode: "display" | "calculation" = "calculation") {
  const year = Number(measurementDate.slice(0, 4));
  const candidates: any[] = [];
  const pageSize = 1000;
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase.from("measurement_target_business")
      .select("id, code, year, period, business_name, address, measurement_date, measurement_end_date, daily_staff, collaborators, measurer_id, business_type, preliminary_survey_rule_type, updated_at")
      .in("year", [year - 1, year, year + 1]).or("is_registered.is.null,is_registered.neq.이월").order("id")
      .range(offset, offset + pageSize - 1);
    if (error) throw error;
    candidates.push(...(data ?? []));
    if ((data ?? []).length < pageSize) break;
  }
  const measurementDays = (target: any) => measurementDayFormsFrom({
      dailyStaff: target.daily_staff,
      measurementDate: target.measurement_date,
      measurerId: target.measurer_id,
      collaborators: target.collaborators,
    });
  const planningTargets = (candidates ?? []).filter((target: any) =>
    measurementDays(target).some((day) => day.date === measurementDate));
  const planningTargetIds = planningTargets.map((target: any) => Number(target.id));
  const planningDates = [...new Set<string>(planningTargets.flatMap((target: any) => measurementDays(target).map((day) => String(day.date))))].sort();
  const latestMeasurementDate = planningDates.at(-1) ?? measurementDate;
  const candidateRangeStart = planningTargets.flatMap((target: any) => {
    const firstDate = earliestMeasurementDate(
      measurementDays(target).map((day) => day.date),
      measurementDate,
    );
    const type = target.business_type === "first_measurement" ? "first_measurement"
      : target.business_type === "external_new" ? "external_new" : "existing";
    const range = candidateDates(firstDate, type);
    return [...range.primary, ...range.fallback];
  }).sort()[0] ?? measurementDate;
  const occupancyTargets = mode === "display" ? planningTargets : (candidates ?? []).filter((target: any) => measurementDays(target)
    .some((day) => day.date >= candidateRangeStart && day.date <= latestMeasurementDate));
  const occupancyTargetIds = occupancyTargets.map((target: any) => Number(target.id));
  const codes = [...new Set((mode === "display" ? planningTargets : (candidates ?? []))
    .map((target: any) => String(target.code)))];
  const [{ data: users, error: userError }, fixedResult, rangePlanResult, planningPlanResult, scheduleResult, journalResult, publicGroupResult] = await Promise.all([
    supabase.from("users").select("id, name, is_active, is_preliminary_survey_experienced, survey_code").eq("job", "측정"),
    occupancyTargetIds.length
      ? supabase.from("preliminary_survey_v2_fixed_assignments").select("*").in("measurement_target_business_id", occupancyTargetIds)
      : Promise.resolve({ data: [], error: null }),
    mode === "calculation"
      ? supabase.from("preliminary_survey_v2_plans").select("*")
        .gte("recommended_date", candidateRangeStart).lte("recommended_date", latestMeasurementDate)
      : Promise.resolve({ data: [], error: null }),
    planningTargetIds.length
      ? supabase.from("preliminary_survey_v2_plans").select("*").in("measurement_target_business_id", planningTargetIds)
      : Promise.resolve({ data: [], error: null }),
    mode === "calculation"
      ? supabase.from("user_schedule_blocks").select("user_id, start_date, end_date")
        .lte("start_date", latestMeasurementDate).gte("end_date", candidateRangeStart)
      : Promise.resolve({ data: [], error: null }),
    codes.length ? loadJournalRows(supabase, codes) : Promise.resolve({ data: [], error: null }),
    mode === "calculation" && planningDates.length
      ? supabase.from("preliminary_survey_v2_measurement_assignments")
        .select("id, plan_id, measurement_date, assignee_user_id, survey_code, public_sample_code, updated_at").in("measurement_date", planningDates)
      : Promise.resolve({ data: [], error: null }),
  ]);
  const firstError = userError || fixedResult.error || rangePlanResult.error || planningPlanResult.error
    || scheduleResult.error || journalResult.error || publicGroupResult.error;
  if (firstError) throw firstError;
  const preliminaryPlans = [...(rangePlanResult.data ?? []), ...(planningPlanResult.data ?? [])];
  const publicGroupPlanIds = [...new Set<string>((publicGroupResult.data ?? []).map((assignment: any) => String(assignment.plan_id)))];
  const knownPlanIds = new Set(preliminaryPlans.map((plan: any) => String(plan.id)));
  const missingPlanIds = publicGroupPlanIds.filter((id) => !knownPlanIds.has(id));
  const missingPlanResult = missingPlanIds.length
    ? await supabase.from("preliminary_survey_v2_plans").select("*").in("id", missingPlanIds)
    : { data: [], error: null };
  if (missingPlanResult.error) throw missingPlanResult.error;
  const plans = [...new Map([...preliminaryPlans, ...(missingPlanResult.data ?? [])]
    .map((plan: any) => [String(plan.id), plan])).values()];
  const planTargetIds = new Set(plans.map((plan: any) => Number(plan.measurement_target_business_id)));
  const snapshotTargets = [...new Map([
    ...occupancyTargets,
    ...(candidates ?? []).filter((target: any) => planTargetIds.has(Number(target.id))),
  ].map((target: any) => [Number(target.id), target])).values()];
  const locationCodes = [...new Set(snapshotTargets.map((target: any) => String(target.code)))];
  const locationResult = locationCodes.length
    ? await supabase.from("business_info").select("code, latitude, longitude").in("code", locationCodes)
    : { data: [], error: null };
  if (locationResult.error) throw locationResult.error;
  const coordinateByCode = new Map<string, { latitude: number; longitude: number }>((locationResult.data ?? []).flatMap((row: any) => {
    const latitude = Number(row.latitude);
    const longitude = Number(row.longitude);
    return row.latitude != null && row.longitude != null && latitude >= 33 && latitude <= 39
      && longitude >= 124 && longitude <= 132
      ? [[String(row.code), { latitude, longitude }] as const] : [];
  }));
  const planIds = plans.map((plan: any) => String(plan.id));
  const { data: planAssignments, error: assignmentError } = planIds.length
    ? await supabase.from("preliminary_survey_v2_measurement_assignments")
      .select("id, plan_id, measurement_date, assignee_user_id, survey_code, public_sample_code, updated_at").in("plan_id", planIds)
    : { data: [], error: null };
  if (assignmentError) throw assignmentError;
  const assignments = [...new Map([...(planAssignments ?? []), ...(publicGroupResult.data ?? [])]
    .map((assignment: any) => [`${assignment.plan_id}|${assignment.measurement_date}`, assignment])).values()];
  const [reconciliationResult, historyResult, invalidatedResult] = planIds.length ? await Promise.all([
    supabase.from("preliminary_survey_v2_legacy_reconciliation").select("applied_plan_id").in("applied_plan_id", planIds),
    supabase.from("preliminary_survey_v2_history_recovery_audit").select("created_plan_id").in("created_plan_id", planIds),
    supabase.rpc("preliminary_survey_v2_invalidated_assignees", { p_plan_ids: planIds }),
  ]) : [{ data: [], error: null }, { data: [], error: null }, { data: [], error: null }];
  if (reconciliationResult.error || historyResult.error || invalidatedResult.error) throw reconciliationResult.error || historyResult.error || invalidatedResult.error;
  const protectedPlanIds = new Set([
    ...(reconciliationResult.data ?? []).map((row: any) => String(row.applied_plan_id)),
    ...(historyResult.data ?? []).map((row: any) => String(row.created_plan_id)),
  ]);

  // 관리자 명시 override는 true-confirmed와 별도의 보호 계층이다.
  const adminOverridePlans = plans.filter((plan: any) => isAdminExplicitOverridePlan(plan));
  const adminOverrideTargetIds = new Set<number>(adminOverridePlans
    .map((plan: any) => Number(plan.measurement_target_business_id)));
  const adminOverrideAuditResult = adminOverrideTargetIds.size
    ? await supabase.from("preliminary_survey_v2_planner_audit")
      .select("target_id, after_snapshot, created_at")
      .eq("event_type", "MANUAL_OVERRIDE")
      .in("target_id", [...adminOverrideTargetIds])
      .order("created_at", { ascending: false })
    : { data: [], error: null };
  if (adminOverrideAuditResult.error) throw adminOverrideAuditResult.error;
  const latestAdminOverrideAudit = new Map<number, any>();
  for (const row of adminOverrideAuditResult.data ?? []) {
    const targetId = Number((row as any).target_id);
    if (!latestAdminOverrideAudit.has(targetId)) latestAdminOverrideAudit.set(targetId, row);
  }
  const adminOverrideStaleTargetIds = new Set<number>();
  for (const target of snapshotTargets) {
    const targetId = Number((target as any).id);
    if (!adminOverrideTargetIds.has(targetId)) continue;
    const plan = adminOverridePlans.find((item: any) => Number(item.measurement_target_business_id) === targetId);
    if (!plan) continue;
    if (adminOverrideSourceChanged({
      target,
      plan,
      fixedAssignments: fixedResult.data ?? [],
      auditAfterSnapshot: latestAdminOverrideAudit.get(targetId)?.after_snapshot,
    })) adminOverrideStaleTargetIds.add(targetId);
  }

  const normalizedPeriod = (value: unknown) => String(value ?? "").trim().replace("(수시)", "");
  const journalKeys = new Set((journalResult.data ?? []).map((row: any) =>
    `${row.code}|${row.measurement_year}|${normalizedPeriod(row.measurement_period)}`
  ));
  const journalTargetIds = snapshotTargets.filter((target: any) =>
    journalKeys.has(`${target.code}|${target.year}|${normalizedPeriod(target.period)}`)
  ).map((target: any) => Number(target.id));
  const historicalProtectedTargetIds = plans.filter((plan: any) => protectedPlanIds.has(String(plan.id)))
    .map((plan: any) => Number(plan.measurement_target_business_id));
  const protectedTargetIds = snapshotTargets.filter((target: any) =>
    journalKeys.has(`${target.code}|${target.year}|${normalizedPeriod(target.period)}`)
    || protectedPlanIds.has(String(plans.find((plan: any) => Number(plan.measurement_target_business_id) === Number(target.id))?.id ?? ""))
  ).map((target: any) => Number(target.id));
  const targetById = new Map(snapshotTargets.map((target: any) => [Number(target.id), target]));
  const planById = new Map(plans.map((plan: any) => [String(plan.id), plan]));
  const currentAssignments = assignments.filter((assignment: any) => {
    const plan: any = planById.get(String(assignment.plan_id));
    const target: any = targetById.get(Number(plan?.measurement_target_business_id));
    if (!target || postSeptemberMeasurementDates(target).length === 0) return true;
    // Preserve protected rows in storage, but an old date is not current occupancy.
    return currentMeasurementDates(target).includes(String(assignment.measurement_date));
  });
  const snapshot = buildPlanningSnapshot({
      historicalAssignments: assignments.filter((assignment: any) => !currentAssignments.includes(assignment)),
      invalidatedAssignees: invalidatedResult.data ?? [],
      targets: snapshotTargets.map((target: any) => ({ ...target,
        latitude: coordinateByCode.get(String(target.code))?.latitude ?? target.latitude ?? null,
        longitude: coordinateByCode.get(String(target.code))?.longitude ?? target.longitude ?? null,
      })),
      users: users ?? [],
      fixedAssignments: fixedResult.data ?? [],
      plans,
      assignments: currentAssignments,
      scheduleBlocks: scheduleResult.data ?? [],
      routeEvidence: [],
      trueConfirmedTargetIds: protectedTargetIds,
      journalTargetIds,
      historicalProtectedTargetIds,
      adminOverrideTargetIds: [...adminOverrideTargetIds],
      adminOverrideStaleTargetIds: [...adminOverrideStaleTargetIds],
      planningTargetIds,
    });
  return {
    snapshot,
    rawTargets: planningTargets,
    routeSites: snapshotTargets.map((target: any) => ({ targetId: Number(target.id),
      code: String(target.code), name: String(target.business_name), address: target.address == null ? null : String(target.address),
      coordinate: coordinateByCode.get(String(target.code)) ?? (target.latitude != null && target.longitude != null
        ? { latitude: Number(target.latitude), longitude: Number(target.longitude) } : null) })),
  };
}

function occupancyBaseline(snapshot: PlanningSnapshot, excludedTargetIds: Set<number>, candidate: PlannerCandidate) {
  return snapshot.existingSurveyOccupancy
    .filter((item) => !excludedTargetIds.has(item.targetId)
      && item.preliminaryDate === candidate.preliminaryDate
      && (candidate.surveyMethod === "phone"
        ? item.surveyMethod === "phone" && item.responsibleUserId === candidate.responsibleUserId
        : item.surveyMethod === "field"
          && item.participantUserIds.some((id) => candidate.participantUserIds.includes(id))))
    .map((item) => ({ targetId: item.targetId, planId: item.planId,
      updatedAtMs: item.updatedAt ? new Date(item.updatedAt).getTime() : null }))
    .sort((left, right) => left.targetId - right.targetId);
}

function scheduleBaseline(snapshot: PlanningSnapshot, candidate: PlannerCandidate) {
  const workerIds = new Set(candidate.surveyMethod === "phone"
    ? [candidate.responsibleUserId] : candidate.participantUserIds);
  return snapshot.scheduleBlocks.filter((block) => workerIds.has(block.userId)
      && block.startDate <= candidate.preliminaryDate && block.endDate >= candidate.preliminaryDate)
    .map((block) => ({ userId: block.userId, startDate: block.startDate, endDate: block.endDate }))
    .sort((left, right) => left.userId - right.userId || left.startDate.localeCompare(right.startDate)
      || left.endDate.localeCompare(right.endDate));
}

function actualMeasurementBaseline(snapshot: PlanningSnapshot, excludedTargetIds: Set<number>, candidate: PlannerCandidate) {
  if (candidate.surveyMethod !== "field") return [];
  return snapshot.actualMeasurementOccupancy
    .filter((item) => item.date === candidate.preliminaryDate && !excludedTargetIds.has(item.targetId))
    .map((item) => ({
      targetId: item.targetId,
      targetUpdatedAtMs: item.targetUpdatedAt ? new Date(item.targetUpdatedAt).getTime() : null,
      fixedUpdatedAtMs: (item.fixedUpdatedAts ?? []).map((value) => new Date(value).getTime()).sort((a, b) => a - b),
    }))
    .sort((left, right) => left.targetId - right.targetId);
}

function userBaseline(snapshot: PlanningSnapshot) {
  return [...snapshot.users].sort((left, right) => left.id - right.id).map((user) => ({
    id: user.id, active: user.active, experienced: user.experienced, baseCode: user.baseCode,
  }));
}

function fixedBaseline(target: PlanningSnapshot["targets"][number]) {
  return target.fixedAssignments.filter((fixed) => fixed.origin !== "automatic").map((fixed) => ({
    measurementDate: fixed.measurementDate,
    assigneeUserId: fixed.assigneeUserId,
    updatedAtMs: new Date(fixed.updatedAt).getTime(),
    nonParticipantConfirmed: fixed.nonParticipantConfirmed === true,
  })).sort((left, right) => left.measurementDate.localeCompare(right.measurementDate));
}

function measurementAssignmentScope(snapshot: PlanningSnapshot) {
  return snapshot.targets.flatMap((target) => target.days.map((day) => ({
    targetId: target.id,
    measurementDate: day.date,
  }))).sort((left, right) => left.measurementDate.localeCompare(right.measurementDate)
    || left.targetId - right.targetId);
}

function measurementAssignmentBaseline(snapshot: PlanningSnapshot) {
  const scope = measurementAssignmentScope(snapshot);
  const scopeKeys = new Set(scope.map((item) => `${item.targetId}|${item.measurementDate}`));
  const scopeDates = new Set(scope.map((item) => item.measurementDate));
  return snapshot.existingPublicSampleAssignments
    .filter((item) => item.source === "persisted"
      && scopeDates.has(item.measurementDate)
      && !scopeKeys.has(`${item.targetId}|${item.measurementDate}`))
    .map((item) => ({
      targetId: item.targetId,
      measurementDate: item.measurementDate,
      assigneeUserId: item.assigneeUserId,
      updatedAtMs: new Date(item.updatedAt).getTime(),
    }))
    .sort((left, right) => left.measurementDate.localeCompare(right.measurementDate)
      || left.targetId - right.targetId || left.assigneeUserId - right.assigneeUserId);
}

function assignmentOrigin(target: PlanningSnapshot["targets"][number], measurementDate: string) {
  return target.fixedAssignments.find((fixed) => fixed.measurementDate === measurementDate)?.origin === "automatic"
    ? "automatic" as const : "confirmed" as const;
}

type ReviewAdjustmentPayload = {
  targetId: number;
  preliminaryDate: string;
  participantUserIds: number[];
};

function sameReviewCandidate(left: PlannerCandidate | null, right: PlannerCandidate) {
  return Boolean(left
    && left.preliminaryDate === right.preliminaryDate
    && left.surveyMethod === right.surveyMethod
    && left.responsibleUserId === right.responsibleUserId
    && left.reviewerUserId === right.reviewerUserId
    && JSON.stringify([...left.participantUserIds].sort((a, b) => a - b))
      === JSON.stringify([...right.participantUserIds].sort((a, b) => a - b)));
}

function parseReviewAdjustments(snapshot: PlanningSnapshot, value: unknown) {
  const candidates = new Map<number, PlannerCandidate>();
  const violations = new Map<number, string[]>();
  if (value == null) return { candidates, violations };
  if (!Array.isArray(value)) {
    violations.set(-1, ["INVALID_REVIEW_ADJUSTMENT_PAYLOAD"]);
    return { candidates, violations };
  }
  const seen = new Set<number>();
  for (const raw of value as Array<Partial<ReviewAdjustmentPayload>>) {
    const targetId = Number(raw?.targetId);
    const preliminaryDate = String(raw?.preliminaryDate ?? "");
    const participantUserIds = Array.isArray(raw?.participantUserIds)
      ? [...new Set(raw.participantUserIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
      : [];
    const target = snapshot.targets.find((item) => item.id === targetId);
    const localViolations: string[] = [];
    if (!Number.isInteger(targetId) || seen.has(targetId) || !target || !DATE_ONLY.test(preliminaryDate)) {
      localViolations.push("INVALID_REVIEW_ADJUSTMENT_PAYLOAD");
    }
    seen.add(targetId);
    if (!target) {
      violations.set(targetId || -1, localViolations);
      continue;
    }
    const participantUsers = participantUserIds.map((id) => snapshot.users.find((user) => user.id === id));
    if (!participantUserIds.length || participantUsers.some((user) => !user?.active)) localViolations.push("USER_NOT_FOUND");
    const validUsers = participantUsers.filter((user): user is NonNullable<typeof user> => Boolean(user?.active));
    const experienced = validUsers.filter((user) => user.experienced);
    const novices = validUsers.filter((user) => !user.experienced);
    let responsibleUserId: number | null = null;
    let reviewerUserId: number | null = null;
    let writerUserId: number | null = null;
    if (validUsers.length === 1 && experienced.length === 1) {
      responsibleUserId = experienced[0].id;
      writerUserId = experienced[0].id;
    } else if (validUsers.length === 2 && experienced.length === 1 && novices.length === 1) {
      responsibleUserId = novices[0].id;
      reviewerUserId = experienced[0].id;
      writerUserId = novices[0].id;
    } else {
      localViolations.push("INVALID_SURVEYOR_ROLE_COMBINATION");
    }
    if (target.fixedAssignments.length !== target.days.length) localViolations.push("FIXED_ASSIGNEE_NOT_CONFIRMED");
    if (target.protected) localViolations.push("PROTECTED_PLAN_REQUIRES_REVIEW");
    if (target.adminOverrideProtected) localViolations.push("ADMIN_OVERRIDE_REQUIRES_ADMIN");
    if (target.days.some((day) => day.date.startsWith("2026-08-"))) localViolations.push("TRANSITION_BOUNDARY_REVIEW_REQUIRED");
    if (responsibleUserId != null && writerUserId != null) {
      const candidate: PlannerCandidate = {
        preliminaryDate,
        surveyMethod: target.businessType === "existing" ? "phone" : "field",
        participantUserIds,
        responsibleUserId,
        reviewerUserId,
        writerUserId,
        objective: [0, 0, 0, 0, 0, 0, 0, 0] as const,
        reasons: ["USER_REVIEW_ADJUSTMENT"],
      };
      localViolations.push(...validateCandidateHardRules(snapshot, target, candidate));
      if (!localViolations.length) candidates.set(targetId, candidate);
    }
    if (localViolations.length) violations.set(targetId, [...new Set(localViolations)].sort());
  }
  return { candidates, violations };
}

function reviewAdjustmentConflictTargets(
  output: ReturnType<typeof planPreliminarySurveyGivenFixedAssignments>,
  forced: Map<number, PlannerCandidate>,
) {
  return [...forced.entries()].flatMap(([targetId, candidate]) => {
    const result = output.results.find((item) => item.targetId === targetId);
    return result?.decision === "AUTO_ASSIGNED" && sameReviewCandidate(result.candidate, candidate) ? [] : [targetId];
  });
}

async function authorize() {
  const session = await getSession();
  if (!session) throw new Error("UNAUTHORIZED");
  const supabase = await createClient();
  const { data: actor, error } = await supabase.from("users")
    .select("id, role, is_active, is_preliminary_survey_manager")
    .eq("id", session.userId).maybeSingle();
  if (error || !actor || actor.is_active === false) throw new Error("FORBIDDEN");
  const verifiedSession = { ...session, role: actor.role === "관리자" ? "관리자" as const : "사용자" as const };
  if (!await canManagePreliminarySurvey(supabase, verifiedSession)) throw new Error("FORBIDDEN");
  const adminProofValid = verifiedSession.role === "관리자" && await hasAdminEditProof(verifiedSession.userId);
  return { session: verifiedSession, supabase, adminProofValid };
}

function responseError(error: unknown) {
  const value = error as any;
  const message = value instanceof Error ? value.message : String(value?.message ?? value);
  if (message === "UNAUTHORIZED") return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  if (message === "FORBIDDEN") return NextResponse.json({ error: "예비조사 담당자 또는 관리자만 사용할 수 있습니다." }, { status: 403 });
  if (/PLANNER_MANAGER_REQUIRED|ADMIN_OVERRIDE_REQUIRED/.test(message)) return NextResponse.json({
    error: "이 작업은 관리자 권한과 재로그인이 필요합니다. 저장하지 않았습니다.",
    code: "ADMIN_PERMISSION_REQUIRED", appliedCount: 0,
  }, { status: 403 });
  if (schemaMissing(value)) return NextResponse.json({ error: "역산 플래너 DB migration이 필요합니다.", code: "PLANNER_SCHEMA_REQUIRED" }, { status: 503 });
  if (/SOURCE_CHANGED/.test(message)) return NextResponse.json({ error: "원천이 변경되어 저장하지 않았습니다.",
    code: "SOURCE_CHANGED", appliedCount: 0 }, { status: 409 });
  if (/INVALID_PREVIEW_TOKEN|PREVIEW_TOKEN_SECRET_UNAVAILABLE/.test(message)) return NextResponse.json({
    error: "Preview 근거가 만료되었거나 유효하지 않습니다. Preview를 다시 실행해 주세요.",
    code: "SOURCE_CHANGED", appliedCount: 0,
  }, { status: 409 });
  if (/PUBLIC_SAMPLE_PREVIEW_MISMATCH/.test(message)) return NextResponse.json({ error: "공시료 Preview와 저장 결과가 달라 저장하지 않았습니다.",
    code: "PUBLIC_SAMPLE_PREVIEW_MISMATCH", appliedCount: 0 }, { status: 409 });
  if (/PROTECTED_PUBLIC_SAMPLE_IMPACT|PROTECTED_STALE_MEASUREMENT_ASSIGNMENT/.test(message)) {
    const code = /PROTECTED_STALE_MEASUREMENT_ASSIGNMENT/.test(message)
      ? "PROTECTED_STALE_MEASUREMENT_ASSIGNMENT" : "PROTECTED_PUBLIC_SAMPLE_IMPACT";
    let detail: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(String(value?.details ?? ""));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) detail = parsed;
    } catch { /* Database detail is optional. */ }
    const businessCode = typeof detail?.businessCode === "string" && /^[A-Za-z0-9_-]{1,30}$/.test(detail.businessCode)
      ? detail.businessCode : null;
    const date = typeof detail?.measurementDate === "string" && DATE_ONLY.test(detail.measurementDate)
      ? detail.measurementDate : null;
    const evidence = [businessCode, date].filter(Boolean).join(" · ");
    const prefix = evidence ? `${evidence}: ` : "";
    const safeCode = (field: string) => typeof detail?.[field] === "string" && /^[A-Za-z0-9_-]{1,30}$/.test(detail[field])
      ? detail[field] as string : null;
    const safeUserId = (field: string) => Number.isInteger(detail?.[field]) && Number(detail?.[field]) > 0
      ? Number(detail?.[field]) : null;
    const beforeCode = safeCode("beforeCode");
    const afterCode = safeCode("afterCode");
    const beforeAssignee = safeUserId("beforeAssigneeUserId");
    const afterAssignee = safeUserId("afterAssigneeUserId");
    const changes = [beforeCode && afterCode && beforeCode !== afterCode ? `공시료 ${beforeCode} → ${afterCode}` : null,
      beforeAssignee && afterAssignee && beforeAssignee !== afterAssignee
        ? `측정자 ID ${beforeAssignee} → ${afterAssignee}` : null]
      .filter(Boolean).join(", ");
    const changeEvidence = changes ? ` (${changes})` : "";
    const errorText = code === "PROTECTED_STALE_MEASUREMENT_ASSIGNMENT"
      ? `${prefix}보호된 이전 측정자 배정이 있어 저장하지 않았습니다${changeEvidence}. 해당 배정과 실제 측정일을 확인해 주세요.`
      : `${prefix}보호된 측정 배정이 변경되어 저장하지 않았습니다${changeEvidence}. 영향 내역을 확인하고 Preview를 다시 실행해 주세요.`;
    return NextResponse.json({ error: errorText, code, appliedCount: 0 }, { status: 409 });
  }
  if (/INVALID_PRELIMINARY_ONLY_OVERRIDE|INVALID_PRELIMINARY_USER/.test(message)) return NextResponse.json({
    error: "관리자 수정 원천 또는 직원 정보가 유효하지 않아 저장하지 않았습니다.", code: "STRUCTURAL_ERROR", appliedCount: 0,
  }, { status: 409 });
  if (/FIXED_ASSIGNEE_SOURCE_CHANGED|FIXED_ASSIGNEE_NOT_CONFIRMED/.test(message)) return NextResponse.json({
    error: "측정자 확정 상태가 변경되었거나 확인되지 않아 저장하지 않았습니다. 현재 배정을 확인하고 Preview를 다시 실행해 주세요.",
    code: "FIXED_ASSIGNEE_CONFLICT", appliedCount: 0,
  }, { status: 409 });
  if (/INVALID_PUBLIC_SAMPLE_ADMIN_EDIT|TRANSITION_BOUNDARY_REVIEW_REQUIRED|MANUAL_DECISION_NOT_APPLICABLE/.test(message)) return NextResponse.json({
    error: "이 대상은 현재 관리자 수정 조건에 맞지 않아 저장하지 않았습니다. 확정 상태와 날짜를 확인해 주세요.",
    code: "ADMIN_EDIT_NOT_APPLICABLE", appliedCount: 0,
  }, { status: 409 });
  if (/INVALID_REVERSE_PLANNER_PAYLOAD|INVALID_MUTATION_INTENT|INVALID_ASSIGNMENT_ORIGIN|TARGET_NOT_FOUND/.test(message)) return NextResponse.json({
    error: "저장 요청의 대상 또는 배정 정보가 유효하지 않습니다. 다시 조회해 주세요.",
    code: "STRUCTURAL_ERROR", appliedCount: 0,
  }, { status: 409 });
  console.error("Reverse planner request failed", value?.code ?? "UNKNOWN");
  return NextResponse.json({ error: "저장 중 오류가 발생했습니다. 저장 여부를 확인한 뒤 관리자에게 문의해 주세요.",
    code: "REVERSE_PLANNER_FAILED", appliedCount: 0 }, { status: 500 });
}

export async function GET(request: NextRequest) {
  try {
    const measurementDate = new URL(request.url).searchParams.get("measurementDate") ?? "";
    if (!DATE_ONLY.test(measurementDate)) return NextResponse.json({ error: "실제 측정일이 필요합니다." }, { status: 400 });
    const { session, supabase, adminProofValid } = await authorize();
    const { snapshot } = await loadSnapshot(supabase, measurementDate, "display");
    return NextResponse.json({ snapshot, sourceFingerprint: sourceFingerprint(snapshot), canOverride: adminProofValid });
  } catch (error) {
    return responseError(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const { session, supabase, adminProofValid } = await authorize();
    const body = await request.json();
    const measurementDate = String(body.measurementDate ?? "");
    if (!DATE_ONLY.test(measurementDate)) return NextResponse.json({ error: "실제 측정일이 필요합니다." }, { status: 400 });
    let { snapshot, routeSites } = await loadSnapshot(supabase, measurementDate,
      body.action === "confirm_fixed" || body.action === "release_fixed" ? "display" : "calculation");

    if (body.action === "confirm_fixed") {
      const targetId = Number(body.targetId);
      const fixedDate = String(body.fixedDate ?? "");
      const assigneeUserId = Number(body.assigneeUserId);
      if (!Number.isInteger(targetId) || !DATE_ONLY.test(fixedDate) || !Number.isInteger(assigneeUserId)) {
        return NextResponse.json({ error: "고정 측정자 확정값이 올바르지 않습니다." }, { status: 400 });
      }
      const target = snapshot.targets.find((item) => item.id === targetId);
      const day = target?.days.find((item) => item.date === fixedDate);
      if (!target || !day) {
        return NextResponse.json({ error: "해당 사업장의 실제 측정일이 아닙니다." }, { status: 400 });
      }
      if (target.days.some((day) => day.date.startsWith("2026-08-"))) {
        return NextResponse.json({ error: "2026년 8월 실제 측정자료는 새 플래너로 확정하지 않습니다.", code: "TRANSITION_BOUNDARY_REVIEW_REQUIRED" }, { status: 409 });
      }
      const nonParticipant = !day.collaboratorUserIds.includes(assigneeUserId);
      if (nonParticipant && body.nonParticipantConfirmed !== true) {
        return NextResponse.json({
          error: "측정 참여자에 포함되지 않은 측정자입니다. 명시 확인 후 다시 요청해 주세요.",
          code: "NON_PARTICIPANT_ASSIGNEE_CONFIRMATION_REQUIRED",
        }, { status: 409 });
      }
      const fingerprint = sourceFingerprint(snapshot);
      const { data, error } = await supabase.rpc("confirm_preliminary_survey_v2_fixed_assignment", {
        p_target_id: targetId,
        p_measurement_date: fixedDate,
        p_assignee_user_id: assigneeUserId,
        p_actor_user_id: session.userId,
        p_confirmation_path: "planner_ui",
        p_source_fingerprint: fingerprint,
        p_source_snapshot: { ...target, nonParticipantConfirmed: nonParticipant && body.nonParticipantConfirmed === true },
      });
      if (error) throw error;
      return NextResponse.json({ success: true, fixedAssignment: Array.isArray(data) ? data[0] : data });
    }

    if (body.action === "release_fixed") {
      const targetId = Number(body.targetId);
      const fixedDate = String(body.fixedDate ?? "");
      if (!Number.isInteger(targetId) || !DATE_ONLY.test(fixedDate)) {
        return NextResponse.json({ error: "고정 측정자 해제값이 올바르지 않습니다." }, { status: 400 });
      }
      const target = snapshot.targets.find((item) => item.id === targetId);
      const day = target?.days.find((item) => item.date === fixedDate);
      const fixed = target?.fixedAssignments.find((item) => item.measurementDate === fixedDate && item.origin !== "automatic");
      if (!target || !day) {
        return NextResponse.json({ error: "해당 사업장의 실제 측정일이 아닙니다." }, { status: 400 });
      }
      if (!fixed) {
        return NextResponse.json({ success: true, released: false, alreadyAutomatic: true });
      }
      if (target.days.some((entry) => entry.date.startsWith("2026-08-"))) {
        return NextResponse.json({ error: "2026년 8월 실제 측정자료는 새 플래너에서 변경하지 않습니다.", code: "TRANSITION_BOUNDARY_REVIEW_REQUIRED" }, { status: 409 });
      }
      const { data, error } = await supabase.rpc("release_preliminary_survey_v2_fixed_assignment", {
        p_target_id: targetId,
        p_measurement_date: fixedDate,
        p_actor_user_id: session.userId,
        p_expected_assignee_user_id: fixed.assigneeUserId,
        p_expected_updated_at: fixed.updatedAt,
      });
      if (error) throw error;
      return NextResponse.json({ success: true, released: Boolean(data?.released), release: data });
    }

    if (body.action === "preview") {
      const routes = createRouteMetrics();
      const loadCoordinates = async (businessCodes: string[]) => {
          if (!businessCodes.length) return new Map();
          const { data, error } = await supabase.from("business_info")
            .select("code, latitude, longitude").in("code", businessCodes);
          if (error) throw error;
          return new Map((data ?? []).flatMap((row: any) => {
            const latitude = Number(row.latitude);
            const longitude = Number(row.longitude);
            return Number.isFinite(latitude) && Number.isFinite(longitude)
              ? [[String(row.code), { latitude, longitude }] as const]
              : [];
          }));
        };
      const automatic = await resolveAutomaticMeasurementAssignments(snapshot, {
        routes,
        loadCoordinates,
      });
      const resolved = await resolveLazyRouteEvidence(automatic.snapshot, {
        routes,
        loadCoordinates,
      });
      const output = planPreliminarySurveyGivenFixedAssignments(resolved.snapshot,
        resolved.solverTimedOut ? { deadlineAt: Date.now() } : {});
      const effectiveMeasurementAssignments = output.results.flatMap((result) => result.publicSampleAssignments.map((assignment) => ({
        targetId: assignment.targetId,
        measurementDate: assignment.measurementDate,
        assigneeUserId: assignment.assigneeUserId,
        assignmentOrigin: assignmentOrigin(snapshot.targets.find((target) => target.id === assignment.targetId)!, assignment.measurementDate),
        surveyCode: assignment.surveyCode,
        publicSampleCode: assignment.publicSampleCode,
      })));
      const previewToken = createPreviewToken({
        actorUserId: session.userId,
        measurementDate,
        sourceFingerprint: output.sourceFingerprint,
        routeEvidence: resolved.snapshot.routeEvidence,
        effectiveMeasurementAssignments,
      });
      console.info("[reverse-planner] route stats", {
        planningTargetCount: resolved.stats.planningTargetCount,
        snapshotTargetCount: resolved.stats.snapshotTargetCount,
        requiredPairCount: resolved.stats.requiredPairs,
        directionalRequestCount: resolved.stats.directionalRequests,
        externalCallCount: resolved.stats.externalCalls,
        cacheHitCount: resolved.stats.cacheHits,
        sameAddressCount: resolved.stats.sameAddressResolved,
        guardedPairCount: resolved.stats.guardedPairs,
        deadlinePairCount: resolved.stats.deadlinePairs,
        successCount: resolved.stats.routeSuccess,
        failureCount: resolved.stats.routeFailure,
        automaticMeasurementRequiredPairCount: automatic.requiredPairs,
      });
      return NextResponse.json({ ...output, routeStats: resolved.stats,
        routeEvidence: resolved.snapshot.routeEvidence, previewToken,
        routeContext: { sites: routeSites, actualMeasurementOccupancy: resolved.snapshot.actualMeasurementOccupancy,
          existingSurveyOccupancy: resolved.snapshot.existingSurveyOccupancy },
        routeProviderConfigured: Boolean(process.env.KAKAO_REST_API_KEY) });
    }
    if (body.action !== "apply" && body.action !== "override" && body.action !== "validate_adjustment"
        && body.action !== "validate_admin_edit" && body.action !== "save_admin_edit"
        && body.action !== "suggest_adjustments") {
      return NextResponse.json({ error: "지원하지 않는 작업입니다." }, { status: 400 });
    }
    const preview = verifyPreviewToken(String(body.previewToken ?? ""), session.userId, measurementDate);
    snapshot = withAutomaticMeasurementAssignments(snapshot, preview.routeEvidence);
    const frozenSnapshot = { ...snapshot, routeEvidence: preview.routeEvidence };
    let output = planPreliminarySurveyGivenFixedAssignments(frozenSnapshot);
    if (preview.sourceFingerprint !== output.sourceFingerprint) throw new Error("SOURCE_CHANGED");

    if (body.action === "validate_admin_edit" || body.action === "save_admin_edit") {
      if (session.role !== "관리자" || !adminProofValid) return NextResponse.json({ error: "관리자 재로그인 후 수정할 수 있습니다." }, { status: 403 });
      if (String(body.sourceFingerprint ?? "") !== output.sourceFingerprint) throw new Error("SOURCE_CHANGED");
      const targetId = Number(body.targetId);
      const target = frozenSnapshot.targets.find((item) => item.id === targetId);
      if (!Number.isInteger(targetId) || !target?.trueConfirmed || !target.existingPlan) {
        return NextResponse.json({ error: "찐확정 예비조사 계획을 찾지 못했습니다.", category: "structural" }, { status: 409 });
      }
      if (target.historicalProtected || target.days.some((day) => day.date < "2026-09-01")) {
        return NextResponse.json({ error: "역사 보호 또는 전환기간 자료는 이번 관리자 수정 대상이 아닙니다.", category: "structural" }, { status: 409 });
      }
      if (target.days.some((day) => day.invalidCollaboratorNames?.length || day.invalidReportWriterUserId != null)) {
        return NextResponse.json({ error: "실제 측정 원천정보를 확인해야 합니다.", category: "structural" }, { status: 409 });
      }
      const preliminaryDate = String(body.preliminaryDate ?? "");
      const surveyMethod = body.surveyMethod;
      const participantUserIds = body.participantUserIds;
      const responsibleUserId = Number(body.responsibleUserId);
      const reviewerUserId = body.reviewerUserId == null || body.reviewerUserId === "" ? null : Number(body.reviewerUserId);
      const active = new Set(frozenSnapshot.users.filter((user) => user.active).map((user) => user.id));
      if (!validDate(preliminaryDate) || !["field", "phone"].includes(surveyMethod)
        || !Array.isArray(participantUserIds) || participantUserIds.length < 1
        || !participantUserIds.every((id: unknown) => Number.isInteger(id) && active.has(Number(id)))
        || new Set(participantUserIds).size !== participantUserIds.length
        || !active.has(responsibleUserId) || !participantUserIds.includes(responsibleUserId)
        || (reviewerUserId != null && (!active.has(reviewerUserId) || !participantUserIds.includes(reviewerUserId)))) {
        return NextResponse.json({ error: "날짜·방식·직원 입력값이 유효하지 않습니다.", category: "structural" }, { status: 400 });
      }
      const assignmentDates = new Set(target.existingPlan.assignments.map((item) => item.measurementDate));
      if (target.days.some((day) => !assignmentDates.has(day.date))) {
        return NextResponse.json({ error: "기존 측정자 배정 원천이 부족해 예비조사자 관계를 확인할 수 없습니다.",
          category: "evidence_required" }, { status: 409 });
      }
      const requestedAssignments = body.measurementAssignments ?? target.existingPlan.assignments.map((item) => ({
        measurementDate: item.measurementDate, assigneeUserId: item.assigneeUserId,
      }));
      const measurementEdit = prepareAdminMeasurementEdit(snapshot, target, requestedAssignments);
      if ("error" in measurementEdit) return NextResponse.json({ error: measurementEdit.error,
        category: "structural" }, { status: 409 });
      const chosenByDate = new Map(measurementEdit.selected.map((item) => [item.measurementDate, item.assigneeUserId]));
      const effectiveTarget = { ...target, fixedAssignments: target.days.map((day) => ({
        targetId, measurementDate: day.date, assigneeUserId: chosenByDate.get(day.date)!,
        confirmedAt: "admin-validation", updatedAt: "admin-validation", origin: "automatic" as const,
      })) };
      const validationSnapshot = { ...frozenSnapshot, actualMeasurementOccupancy: frozenSnapshot.actualMeasurementOccupancy
        .map((item) => item.targetId !== targetId ? item : {
          ...item, participantUserIds: [...new Set([
            ...(target.days.find((day) => day.date === item.date)?.collaboratorUserIds ?? []),
            chosenByDate.get(item.date)!,
          ])].sort((a, b) => a - b),
        }) };
      const candidate: PlannerCandidate = {
        preliminaryDate, surveyMethod, participantUserIds, responsibleUserId, reviewerUserId,
        writerUserId: responsibleUserId, objective: [0, 0, 0, 0, 0, 0, 0, 0] as const,
        reasons: ["ADMIN_EXPLICIT_OVERRIDE"],
      };
      const violations = [...new Set([
        ...validateCandidateForSave(validationSnapshot, effectiveTarget, candidate),
        ...measurementEdit.violations,
      ])].sort();
      const evidenceRequired = [...new Set([...violations.filter((item) => ADMIN_EVIDENCE_REQUIRED.has(item)),
        ...measurementEdit.evidenceRequired])].sort();
      const policyViolations = violations.filter((item) => !ADMIN_EVIDENCE_REQUIRED.has(item));
      const existingWarnings = [...new Set([
        ...(target.existingPlan.warnings ?? []),
        ...(output.results.find((item) => item.targetId === targetId)?.warnings ?? []),
        ...(target.automaticAssignmentIssue ? [target.automaticAssignmentIssue] : []),
      ])];
      const validation = { success: true, category: evidenceRequired.length ? "evidence_required"
        : policyViolations.length ? "policy_exception" : "normal",
        violations: policyViolations, evidenceRequired, existingWarnings,
        before: target.existingPlan, sourceFingerprint: output.sourceFingerprint,
        publicCodeImpacts: measurementEdit.impacts,
        measurementAssignments: measurementEdit.selected,
        measurementChangedDates: measurementEdit.changedDates };
      if (body.action === "validate_admin_edit") return NextResponse.json(validation);
      if (evidenceRequired.length) return NextResponse.json({ ...validation,
        error: "동선 등 검증 근거가 부족해 저장하지 않았습니다." }, { status: 409 });
      const reason = String(body.overrideReason ?? "").trim();
      const acknowledged = Array.isArray(body.acknowledgedViolations)
        ? [...new Set(body.acknowledgedViolations.map(String))].sort() : [];
      const acknowledgedImpacts = Array.isArray(body.acknowledgedPublicCodeImpacts)
        ? body.acknowledgedPublicCodeImpacts : [];
      if (!reason || body.adminConfirmed !== true
        || JSON.stringify(acknowledged) !== JSON.stringify(policyViolations)
        || JSON.stringify(acknowledgedImpacts) !== JSON.stringify(measurementEdit.impacts)) {
        return NextResponse.json({ ...validation, error: "변경 사유와 위반사항 확인이 필요합니다.",
          code: "MANUAL_OVERRIDE_CONFIRMATION_REQUIRED" }, { status: 409 });
      }
      const before = target.existingPlan;
      const plan = {
        target_id: target.id, decision: "MANUAL_OVERRIDE", mutation: "REPLACE", preliminary_only: true,
        measurement_edit: measurementEdit.changedDates.length > 0,
        measurement_changed_dates: measurementEdit.changedDates,
        measurement_assignments: measurementEdit.selected,
        public_code_impacts: measurementEdit.impacts,
        source_public_assignment_versions: measurementEdit.sourceAssignments,
        source_public_fixed_versions: measurementEdit.sourceFixed,
        preliminary_date: preliminaryDate, survey_method: surveyMethod,
        responsible_user_id: responsibleUserId, reviewer_user_id: reviewerUserId,
        participant_user_ids: participantUserIds,
        participant_names: participantUserIds.map((id: number) => frozenSnapshot.users.find((user) => user.id === id)!.name),
        source_measurement_date: target.sourceMeasurementDate,
        source_report_writer_id: target.sourceReportWriterUserId,
        source_collaborators: target.sourceCollaborators ?? null,
        source_daily_staff: target.sourceDailyStaff ?? null,
        source_rule_type: target.businessType === "existing" ? "existing" : "new",
        reasons: ["ADMIN_EXPLICIT_OVERRIDE"], warnings: [...new Set([...existingWarnings, ...policyViolations])],
        route_evidence: frozenSnapshot.routeEvidence.filter((item) => item.leftTargetId === target.id || item.rightTargetId === target.id),
        before_snapshot: before, source_target_assignments: targetAssignmentBaseline(target),
        source_occupancy_versions: occupancyBaseline(snapshot, new Set([target.id]), candidate),
        source_schedule_blocks: scheduleBaseline(snapshot, candidate),
        source_actual_measurement_versions: actualMeasurementBaseline(snapshot, new Set([target.id]), candidate),
        source_users: userBaseline(snapshot), source_fixed_versions: fixedBaseline(target),
        source_assignment_scope_keys: measurementAssignmentScope(snapshot),
        source_assignment_occupancy_versions: measurementAssignmentBaseline(snapshot),
        source_protected: target.protected === true,
        actual_measurement_team: target.days, fixed_assignments: target.fixedAssignments,
        acknowledged_violations: policyViolations,
      };
      const plannerRunId = String(body.requestId ?? "");
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(plannerRunId)) {
        return NextResponse.json({ error: "저장 요청 식별자가 올바르지 않습니다." }, { status: 400 });
      }
      const { data, error } = await supabase.rpc("apply_preliminary_survey_v2_reverse_planner", {
        p_planner_run_id: plannerRunId, p_source_fingerprint: output.sourceFingerprint,
        p_canonical_sha: output.canonicalSha, p_planner_version: output.plannerVersion,
        p_plans: [plan], p_assignments: measurementEdit.assignments,
        p_actor_user_id: session.userId, p_override_reason: reason,
      });
      if (error) throw error;
      const persisted = await loadSnapshot(supabase, measurementDate, "display");
      return NextResponse.json({ ...validation, saved: true, ...data,
        persisted: persisted.snapshot.targets.find((item) => item.id === targetId)?.existingPlan ?? null });
    }

    if (body.action === "validate_adjustment") {
      const parsed = parseReviewAdjustments(frozenSnapshot, body.reviewAdjustments);
      if (parsed.violations.size) {
        return NextResponse.json({
          success: true,
          valid: false,
          violations: Object.fromEntries(parsed.violations),
          conflictTargetIds: [...parsed.violations.keys()].filter((id) => id > 0),
        });
      }
      const adjustedOutput = planPreliminarySurveyGivenFixedAssignments(frozenSnapshot, {
        forcedCandidates: parsed.candidates,
      });
      const conflictTargetIds = reviewAdjustmentConflictTargets(adjustedOutput, parsed.candidates);
      if (conflictTargetIds.length) {
        return NextResponse.json({
          success: true,
          valid: false,
          violations: Object.fromEntries(conflictTargetIds.map((id) => [id, ["REVIEW_ADJUSTMENT_BATCH_CONFLICT"]])),
          conflictTargetIds,
        });
      }
      return NextResponse.json({
        success: true,
        valid: true,
        results: adjustedOutput.results,
        sourceFingerprint: adjustedOutput.sourceFingerprint,
        routeEvidence: preview.routeEvidence,
      });
    }


    if (body.action === "suggest_adjustments") {
      const targetId = Number(body.targetId);
      const target = frozenSnapshot.targets.find((item) => item.id === targetId);
      if (!Number.isInteger(targetId) || !target) {
        return NextResponse.json({ error: "추천 후보 대상 사업장을 확인해 주세요." }, { status: 400 });
      }
      if (target.protected || target.adminOverrideProtected) return NextResponse.json({ success: true, suggestions: [] });
      const parsed = parseReviewAdjustments(frozenSnapshot, body.reviewAdjustments);
      parsed.candidates.delete(targetId);
      parsed.violations.delete(targetId);
      if (parsed.violations.size) {
        return NextResponse.json({
          error: "이미 반영한 다른 수정안을 먼저 확인해 주세요.",
          code: "REVIEW_ADJUSTMENT_REQUIRES_OVERRIDE",
          violations: Object.fromEntries(parsed.violations),
        }, { status: 409 });
      }
      const current = output.results.find((item) => item.targetId === targetId)?.candidate ?? null;
      const pool = [...(current ? [current] : []), ...rankedCandidatesForTarget(frozenSnapshot, target)];
      const uniquePool: PlannerCandidate[] = [];
      const candidateKeys = new Set<string>();
      for (const candidate of pool) {
        const key = `${candidate.preliminaryDate}|${candidate.surveyMethod}|${[...candidate.participantUserIds].sort((a, b) => a - b).join(",")}`;
        if (candidateKeys.has(key)) continue;
        candidateKeys.add(key);
        uniquePool.push(candidate);
      }
      const preferred: Array<Record<string, unknown>> = [];
      const alternates: Array<Record<string, unknown>> = [];
      const preferredDates = new Set<string>();
      let attempts = 0;
      for (const candidate of uniquePool) {
        if (attempts >= 80 || preferred.length >= 3) break;
        attempts += 1;
        const forced = new Map(parsed.candidates);
        forced.set(targetId, candidate);
        const adjusted = planPreliminarySurveyGivenFixedAssignments(frozenSnapshot, { forcedCandidates: forced });
        if (reviewAdjustmentConflictTargets(adjusted, forced).length) continue;
        const selected = adjusted.results.find((item) => item.targetId === targetId)?.candidate ?? null;
        if (!sameReviewCandidate(selected, candidate)) continue;
        const suggestion = {
          targetId,
          preliminaryDate: candidate.preliminaryDate,
          surveyMethod: candidate.surveyMethod,
          participantUserIds: candidate.participantUserIds,
          reasons: candidate.reasons,
        };
        if (!preferredDates.has(candidate.preliminaryDate)) {
          preferredDates.add(candidate.preliminaryDate);
          preferred.push(suggestion);
        } else {
          alternates.push(suggestion);
        }
      }
      while (preferred.length < 3 && alternates.length) preferred.push(alternates.shift()!);
      return NextResponse.json({ success: true, suggestions: preferred.slice(0, 3) });
    }

    if (body.action === "override") {
      if (session.role !== "관리자" || !adminProofValid) {
        return NextResponse.json({ error: "관리자만 예외 저장할 수 있습니다." }, { status: 403 });
      }
      if (String(body.sourceFingerprint ?? "") !== output.sourceFingerprint) {
        return NextResponse.json({ error: "원천이 변경되어 저장하지 않았습니다.", code: "SOURCE_CHANGED", appliedCount: 0 }, { status: 409 });
      }
      const targetId = Number(body.targetId);
      const target = snapshot.targets.find((item) => item.id === targetId);
      const preliminaryDate = String(body.preliminaryDate ?? "");
      const participantUserIds = Array.isArray(body.participantUserIds)
        ? [...new Set<number>(body.participantUserIds.map(Number).filter((id: number) => Number.isInteger(id) && id > 0))]
        : [];
      const responsibleUserId = Number(body.responsibleUserId);
      const reviewerUserId = body.reviewerUserId == null || body.reviewerUserId === "" ? null : Number(body.reviewerUserId);
      const surveyMethod = body.surveyMethod === "phone" ? "phone" : body.surveyMethod === "field" ? "field" : null;
      const overrideReason = String(body.overrideReason ?? "").trim();
      const activeUserIds = new Set(snapshot.users.filter((user) => user.active).map((user) => user.id));
      if (!target || !DATE_ONLY.test(preliminaryDate) || !surveyMethod || !overrideReason
          || !participantUserIds.length || !participantUserIds.every((id) => activeUserIds.has(id))
          || !participantUserIds.includes(responsibleUserId)
          || (reviewerUserId != null && !participantUserIds.includes(reviewerUserId))
          || target.fixedAssignments.length !== target.days.length) {
        return NextResponse.json({ error: "관리자 override 입력 또는 원천 구조가 올바르지 않습니다." }, { status: 400 });
      }
      const result = output.results.find((item) => item.targetId === targetId)!;
      if (result.decision === "SOURCE_INVALID") {
        return NextResponse.json({ error: "구조적으로 유효하지 않은 원천은 관리자도 저장할 수 없습니다.",
          code: result.reason ?? "SOURCE_INVALID", appliedCount: 0 }, { status: 409 });
      }
      const userById = new Map(snapshot.users.map((user) => [user.id, user]));
      const overrideWriter = snapshot.users.find((user) => participantUserIds.includes(user.id) && !user.experienced)
        ?? snapshot.users.find((user) => participantUserIds.includes(user.id) && user.experienced);
      const overrideCandidate: PlannerCandidate = {
        preliminaryDate,
        surveyMethod,
        participantUserIds,
        responsibleUserId,
        reviewerUserId,
        writerUserId: overrideWriter?.id ?? responsibleUserId,
        objective: [0, 0, 0, 0, 0, 0, 0, 0] as const,
        reasons: ["ADMIN_EXPLICIT_OVERRIDE"],
      };
      const violations = [...new Set([
        ...(result.reason ? [result.reason] : []),
        ...(target.protected ? ["PROTECTED_PLAN_REQUIRES_REVIEW"] : []),
        ...validateCandidateForSave(frozenSnapshot, target, overrideCandidate),
      ])].sort();
      const acknowledgedViolations = Array.isArray(body.acknowledgedViolations)
        ? [...new Set(body.acknowledgedViolations.map(String))].sort()
        : [];
      if (JSON.stringify(acknowledgedViolations) !== JSON.stringify(violations)) {
        return NextResponse.json({
          error: "관리자 예외 위반사항을 확인해 주세요.",
          code: "MANUAL_OVERRIDE_CONFIRMATION_REQUIRED",
          violations,
          appliedCount: 0,
        }, { status: 409 });
      }
      const plannerRunId = crypto.randomUUID();
      const plan = {
        target_id: target.id,
        decision: "MANUAL_OVERRIDE",
        mutation: target.existingPlan ? "REPLACE" : "CREATE",
        preliminary_date: preliminaryDate,
        responsible_user_id: responsibleUserId,
        reviewer_user_id: reviewerUserId,
        participant_user_ids: participantUserIds,
        participant_names: participantUserIds.map((id) => userById.get(id)?.name).filter(Boolean),
        source_measurement_date: target.sourceMeasurementDate,
        source_report_writer_id: target.sourceReportWriterUserId,
        source_collaborators: target.sourceCollaborators ?? null,
        source_daily_staff: target.sourceDailyStaff ?? null,
        source_rule_type: target.businessType === "existing" ? "existing" : "new",
        survey_method: surveyMethod,
        reasons: ["ADMIN_EXPLICIT_OVERRIDE"],
        warnings: violations,
        route_evidence: frozenSnapshot.routeEvidence.filter((item) => item.leftTargetId === target.id || item.rightTargetId === target.id),
        before_snapshot: target.existingPlan ?? {},
        source_occupancy_versions: occupancyBaseline(snapshot, new Set([target.id]), overrideCandidate),
        source_schedule_blocks: scheduleBaseline(snapshot, overrideCandidate),
        source_actual_measurement_versions: actualMeasurementBaseline(snapshot, new Set([target.id]), overrideCandidate),
        source_users: userBaseline(snapshot),
        source_fixed_versions: fixedBaseline(target),
        source_assignment_scope_keys: measurementAssignmentScope(snapshot),
        source_assignment_occupancy_versions: measurementAssignmentBaseline(snapshot),
        source_protected: target.protected === true,
        actual_measurement_team: target.days,
        fixed_assignments: target.fixedAssignments,
      };
      const assignments = result.publicSampleAssignments.map((assignment) => ({
        target_id: assignment.targetId,
        measurement_date: assignment.measurementDate,
        assignee_user_id: assignment.assigneeUserId,
        survey_code: assignment.surveyCode,
        public_sample_code: assignment.publicSampleCode,
        assignment_origin: assignmentOrigin(target, assignment.measurementDate),
      }));
      const { data, error } = await supabase.rpc("apply_preliminary_survey_v2_reverse_planner", {
        p_planner_run_id: plannerRunId,
        p_source_fingerprint: output.sourceFingerprint,
        p_canonical_sha: output.canonicalSha,
        p_planner_version: output.plannerVersion,
        p_plans: [plan],
        p_assignments: assignments,
        p_actor_user_id: session.userId,
        p_override_reason: overrideReason,
      });
      if (error) throw error;
      return NextResponse.json({ success: true, ...data });
    }
    if (String(body.sourceFingerprint ?? "") !== output.sourceFingerprint) {
      return NextResponse.json({ error: "원천이 변경되어 적용하지 않았습니다.", code: "SOURCE_CHANGED", appliedCount: 0 }, { status: 409 });
    }
    const scopedTargetId = body.targetId == null ? null : Number(body.targetId);
    if (scopedTargetId != null) {
      const scopedTarget = snapshot.targets.find((item) => item.id === scopedTargetId);
      if (session.role !== "관리자") {
        return NextResponse.json({ error: "관리자만 가확정 계획을 수정할 수 있습니다." }, { status: 403 });
      }
      if (!Number.isInteger(scopedTargetId) || !scopedTarget?.existingPlan || scopedTarget.protected
          || scopedTarget.adminOverrideProtected) {
        return NextResponse.json({ error: "수정할 수 있는 가확정 계획을 찾지 못했습니다." }, { status: 409 });
      }
      if (!Array.isArray(body.reviewAdjustments) || body.reviewAdjustments.length !== 1
          || Number(body.reviewAdjustments[0]?.targetId) !== scopedTargetId) {
        return NextResponse.json({ error: "해당 사업장의 검증된 수정안 1건이 필요합니다." }, { status: 400 });
      }
    }
    const parsedReview = parseReviewAdjustments(frozenSnapshot, body.reviewAdjustments);
    if (parsedReview.violations.size) {
      return NextResponse.json({
        error: "수정안이 현재 운영지침을 통과하지 못했습니다. 다시 검토해 주세요.",
        code: "REVIEW_ADJUSTMENT_REQUIRES_OVERRIDE",
        violations: Object.fromEntries(parsedReview.violations),
        appliedCount: 0,
      }, { status: 409 });
    }
    if (parsedReview.candidates.size) {
      const adjustedOutput = planPreliminarySurveyGivenFixedAssignments(frozenSnapshot, {
        forcedCandidates: parsedReview.candidates,
      });
      const conflictTargetIds = reviewAdjustmentConflictTargets(adjustedOutput, parsedReview.candidates);
      if (conflictTargetIds.length) {
        return NextResponse.json({
          error: "수정안과 같은 batch의 다른 배정안 사이에 일정·용량·동선 충돌이 있습니다.",
          code: "REVIEW_ADJUSTMENT_BATCH_CONFLICT",
          targetIds: conflictTargetIds,
          appliedCount: 0,
        }, { status: 409 });
      }
      output = adjustedOutput;
    }
    const reviewAdjustedTargetIds = new Set(parsedReview.candidates.keys());
    const applicable = output.results.filter((result) => (scopedTargetId == null || result.targetId === scopedTargetId)
      && result.decision === "AUTO_ASSIGNED"
      && (result.mutation === "CREATE" || result.mutation === "REPLACE"));
    if (scopedTargetId != null && (applicable.length !== 1 || !reviewAdjustedTargetIds.has(scopedTargetId))) {
      return NextResponse.json({ error: "해당 사업장 수정안이 적용 가능한 상태가 아닙니다.", appliedCount: 0 }, { status: 409 });
    }
    const userById = new Map(snapshot.users.map((user) => [user.id, user]));
    const targetById = new Map(snapshot.targets.map((target) => [target.id, target]));
    const applicableTargetIds = new Set(applicable.map((result) => result.targetId));
    const plans = applicable.map((result) => {
      const target = targetById.get(result.targetId)!;
      const candidate = result.candidate!;
      return {
        target_id: target.id,
        decision: result.decision,
        mutation: result.mutation,
        preliminary_date: candidate.preliminaryDate,
        responsible_user_id: candidate.responsibleUserId,
        reviewer_user_id: candidate.reviewerUserId,
        participant_user_ids: candidate.participantUserIds,
        participant_names: candidate.participantUserIds.map((id) => userById.get(id)?.name).filter(Boolean),
        source_measurement_date: target.sourceMeasurementDate,
        source_report_writer_id: target.sourceReportWriterUserId,
        source_collaborators: target.sourceCollaborators ?? null,
        source_daily_staff: target.sourceDailyStaff ?? null,
        source_rule_type: target.businessType === "existing" ? "existing" : "new",
        survey_method: candidate.surveyMethod,
        reasons: reviewAdjustedTargetIds.has(target.id)
          ? [...new Set([...candidate.reasons, "USER_REVIEW_ADJUSTMENT"])]
          : candidate.reasons,
        warnings: result.warnings,
        route_evidence: frozenSnapshot.routeEvidence.filter((item) => item.leftTargetId === target.id || item.rightTargetId === target.id),
        before_snapshot: target.existingPlan ?? {},
        source_occupancy_versions: occupancyBaseline(snapshot, applicableTargetIds, candidate),
        source_schedule_blocks: scheduleBaseline(snapshot, candidate),
        source_actual_measurement_versions: actualMeasurementBaseline(snapshot, applicableTargetIds, candidate),
        source_users: userBaseline(snapshot),
        source_fixed_versions: fixedBaseline(target),
        source_assignment_scope_keys: measurementAssignmentScope(snapshot),
        source_assignment_occupancy_versions: measurementAssignmentBaseline(snapshot),
        source_protected: target.protected === true,
      };
    });
    const assignments = applicable.flatMap((result) => result.publicSampleAssignments.map((assignment) => ({
      target_id: assignment.targetId,
      measurement_date: assignment.measurementDate,
      assignee_user_id: assignment.assigneeUserId,
      survey_code: assignment.surveyCode,
      public_sample_code: assignment.publicSampleCode,
      assignment_origin: assignmentOrigin(targetById.get(assignment.targetId)!, assignment.measurementDate),
    })));
    const plannerRunId = crypto.randomUUID();
    const { data, error } = await supabase.rpc("apply_preliminary_survey_v2_reverse_planner", {
      p_planner_run_id: plannerRunId,
      p_source_fingerprint: output.sourceFingerprint,
      p_canonical_sha: output.canonicalSha,
      p_planner_version: output.plannerVersion,
      p_plans: plans,
      p_assignments: assignments,
      p_actor_user_id: session.userId,
      p_override_reason: null,
    });
    if (error) throw error;
    return NextResponse.json({ success: true, ...data, reviewAdjustedCount: reviewAdjustedTargetIds.size });
  } catch (error) {
    return responseError(error);
  }
}
