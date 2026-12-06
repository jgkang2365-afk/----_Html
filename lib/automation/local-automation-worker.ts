import { randomUUID } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { updateAutomationJobOwned } from "@/lib/automation/jobs";
import { processNationalSupportJob, hydrateScheduledNationalSupport, NationalSupportPortalError, parsePortalRetryAfter, type NationalSupportJobPayload } from "@/lib/automation/national-support-worker";
import { isCurrentNationalSupportApplicationReady } from "@/lib/national-support/apply-readiness";
import { readNationalSupportExecutionDecision, nationalSupportCompatibilityProjection, type NationalSupportResultCode } from "@/lib/national-support/automation-contract";
import { syncToMasterTables } from "@/lib/sync/master-tables";

const NATIONAL_SUPPORT = "NATIONAL_SUPPORT";
const workerId = "local-automation-" + process.pid + "-" + randomUUID();

export function shouldRunNationalSupportJournalGuard(payload: Pick<NationalSupportJobPayload, "mode" | "intent">) {
  return payload.mode !== "final_lookup" && !(payload.intent === "direct" && payload.mode === "lookup_only");
}

export function terminalForNationalSupportResult(
  code: NationalSupportResultCode | "APPLICATION_UNCERTAIN" | null,
  effectStarted: boolean,
) {
  const uncertain = code === "APPLICATION_UNCERTAIN" && effectStarted;
  return {
    status: uncertain ? "CONFIRM_REQUIRED" as const : code === "APPLICATION_UNCERTAIN" ? "FAILED" as const : "COMPLETED" as const,
    resultCode: uncertain ? "APPLICATION_UNCERTAIN" as const : code === "APPLICATION_UNCERTAIN" ? null : code,
    uncertain,
  };
}

/** A malformed internal follow-up is post-effect by contract: never reopen it for replay. */
export function terminalForMalformedNationalSupportFinalLookup() {
  return {
    status: "CONFIRM_REQUIRED" as const,
    resultCode: "APPLICATION_UNCERTAIN" as const,
    uncertain: true,
  };
}

/**
 * Windows-local worker for jobs that must not be processed by the web UI.
 * It is event-driven: startup/reconnect drains once, then Realtime wakes it.
 */
export class LocalAutomationWorker {
  private static instance: LocalAutomationWorker | null = null;
  private started = false;
  private draining = false;
  private wakeRequested = false;
  private delayedWakeTimer: ReturnType<typeof setTimeout> | null = null;
  private delayedWakeAt: number | null = null;

  static getInstance() {
    return (this.instance ??= new LocalAutomationWorker());
  }

  start() {
    // Only the explicitly designated Windows worker may handle portal actions.
    if (this.started || !process.env.REPORT_STORAGE_ROOT ||
        process.env.NATIONAL_SUPPORT_WORKER_ENABLED !== "true") return;
    this.started = true;
    const supabase = createAdminClient();
    const wake = () => void this.drain().catch(error => console.error("[LocalAutomationWorker] 큐 오류", error));
    supabase.channel("local-automation-worker")
      .on("postgres_changes", {
        event: "*", schema: "public", table: "automation_job_signals", filter: "job_type=eq.NATIONAL_SUPPORT",
      }, (payload) => {
        const signal = payload.new as { status?: string; available_at?: string } | null;
        if (signal?.status === "PENDING" && signal.available_at) {
          this.scheduleDelayedWake(supabase, new Date(signal.available_at));
          if (new Date(signal.available_at).getTime() <= Date.now()) wake();
          return;
        }
        wake();
      })
      .subscribe((status) => {
        if (status === "SUBSCRIBED") wake();
      });
    wake(); // allowed one-time startup reconciliation
  }

  /**
   * Future jobs are durable in Postgres.  The timer merely turns their
   * available_at boundary into a one-time drain; it is never an idle poller.
   */
  private async scheduleEarliestFuture(supabase: ReturnType<typeof createAdminClient>) {
    const { data, error } = await supabase.from("automation_jobs")
      .select("available_at")
      .eq("job_type", NATIONAL_SUPPORT).eq("status", "PENDING")
      .gt("available_at", new Date().toISOString())
      .order("available_at", { ascending: true }).limit(1);
    if (error) throw error;
    const availableAt = data?.[0]?.available_at;
    if (!availableAt) {
      this.clearDelayedWake();
      return;
    }
    this.scheduleDelayedWake(supabase, new Date(availableAt));
  }

  private clearDelayedWake() {
    if (this.delayedWakeTimer) clearTimeout(this.delayedWakeTimer);
    this.delayedWakeTimer = null;
    this.delayedWakeAt = null;
  }

  private scheduleDelayedWake(supabase: ReturnType<typeof createAdminClient>, availableAt: Date) {
    const at = availableAt.getTime();
    if (!Number.isFinite(at)) return;
    // A later signal cannot displace an earlier pending job.  An earlier
    // signal replaces the old one-shot timer exactly once.
    if (this.delayedWakeAt !== null && this.delayedWakeAt <= at) return;
    this.clearDelayedWake();
    const delay = Math.max(0, Math.min(at - Date.now(), 2_147_483_647));
    this.delayedWakeAt = at;
    this.delayedWakeTimer = setTimeout(() => {
      this.delayedWakeTimer = null;
      this.delayedWakeAt = null;
      void this.drain().catch(() => undefined);
    }, delay);
  }

  private async completeTerminal(
    jobId: string, payload: NationalSupportJobPayload,
    status: "COMPLETED" | "FAILED" | "CONFIRM_REQUIRED",
    code: NationalSupportResultCode | null, error: string | null = null,
    effectConfirmed = false,
    explanation: string | null = null,
  ) {
    const { data, error: rpcError } = await createAdminClient().rpc("complete_national_support_portal_job", {
      p_job_id: jobId, p_worker_id: workerId, p_status: status, p_result_code: code,
      p_result_payload: code ? { result_code: code } : null,
      p_error_code: error ? "NATIONAL_SUPPORT_WORKER_ERROR" : null,
      p_error_message: error, p_target_id: Number(payload.target_id),
      p_sync_status: status === "FAILED" ? "실패"
        : payload.schedule === "d2" && code === "LOOKUP_NO_RESULT" ? "확인대기"
        : nationalSupportCompatibilityProjection(code!).sync_status,
      p_sync_error_message: error ?? explanation,
      p_effect_confirmed: effectConfirmed,
    });
    if (rpcError) throw rpcError;
    return data?.result_code === "SUPPORT" || data?.result_code === "NON_SUPPORT";
  }

  /** Secondary master projection follows the authoritative terminal commit. */
  private async projectFinalMaster(payload: NationalSupportJobPayload) {
    try {
      const admin = createAdminClient();
      const { data: target, error } = await admin.from("measurement_target_business")
        .select("business_name, representative_name").eq("id", payload.target_id).single();
      if (error) throw error;
      const { data: businessInfo, error: businessInfoError } = await admin.from("business_info")
        .select("representative_name").eq("code", payload.code).maybeSingle();
      if (businessInfoError) throw businessInfoError;
      await syncToMasterTables(admin, payload.code, Number(payload.year), payload.period,
        target?.business_name || "미등록 사업장", businessInfo?.representative_name || target?.representative_name || null,
        payload.sanjae || null, payload.commencement || null,
        { updateBusinessInfo: false });
    } catch (error) {
      // Do not turn a confirmed final result into FAILED or replay a portal action.
      console.error("[LocalAutomationWorker] 건강디딤돌 master 보조 반영 실패", error);
    }
  }

  private async projectRunning(payload: NationalSupportJobPayload) {
    const { error } = await createAdminClient().from("measurement_target_business").update({
      sync_status: "조회중", sync_error_message: null, updated_at: new Date().toISOString(),
    }).eq("id", payload.target_id).or("national_support_status.is.null,national_support_status.not.in.(대상,비대상)");
    if (error) throw error;
  }

  private async canStillApply(supabase: ReturnType<typeof createAdminClient>, jobId: string) {
    const { data, error } = await supabase.rpc("national_support_application_window", {
      p_job_id: jobId, p_worker_id: workerId,
    });
    if (error) throw error;
    return data === true;
  }

  private async drain() {
    if (this.draining) {
      this.wakeRequested = true;
      return;
    }
    this.draining = true;
    const supabase = createAdminClient();
    let gateWakeAt: Date | null = null;
    try {
      const { error: recoverError } = await supabase.rpc("recover_national_support_worker");
      if (recoverError) throw recoverError;
      for (;;) {
        const { data, error } = await supabase.rpc("claim_next_national_support_job", { p_worker_id: workerId });
        if (error) throw error;
        const job = data?.job;
        if (data?.wake_at) gateWakeAt = new Date(data.wake_at);
        if (!job) return;
        let payload = job.request_payload as NationalSupportJobPayload;
        const recordOutcome = async (kind: string, retryAfter?: string) => {
          const { error } = await supabase.rpc("record_national_support_portal_outcome", {
            p_job_id: job.id, p_worker_id: workerId, p_kind: kind,
            p_retry_after: parsePortalRetryAfter(retryAfter),
          });
          if (error) throw error;
        };
        const refreshReservation = async () => {
          if (payload.schedule !== "d2") return;
          const { error } = await supabase.rpc("reserve_national_support_d2", { p_target_id: Number(payload.target_id) });
          if (error) throw error;
        };
        // Follow-up jobs are separate durable rows.  Carry the parent effect
        // lineage in their payload so an uncertain final lookup cannot be
        // downgraded to a retryable FAILED state after a worker restart.
        let effectStarted = payload.effect_started === true;
        let portalStarted = false;
        try {
          if (payload.mode === "final_lookup" && !effectStarted) {
            const terminal = terminalForMalformedNationalSupportFinalLookup();
            await this.completeTerminal(job.id, payload, terminal.status, terminal.resultCode,
              "NATIONAL_SUPPORT_FINAL_LOOKUP_LINEAGE_MISSING");
            continue;
          }
          if (payload.schedule === "d2") {
            const current = await hydrateScheduledNationalSupport(supabase, payload);
            if (!current) {
              await this.completeTerminal(job.id, payload, "COMPLETED", "APPLICATION_INFO_CHANGED_SKIP");
              await refreshReservation();
              continue;
            }
            payload = current;
          }
          let runPayload = payload;
          if (payload.mode !== "final_lookup") {
            const decision = await readNationalSupportExecutionDecision(supabase, payload, {
              intent: payload.intent === "direct" ? "direct" : "automatic",
              mode: payload.mode === "apply_if_missing" ? "apply_if_missing" : "lookup_only",
            });
            if (decision.action === "skip") {
              await this.completeTerminal(job.id, payload, "COMPLETED", decision.resultCode);
              await refreshReservation();
              continue;
            }
            runPayload = { ...payload, mode: decision.mode };
          }
          await this.projectRunning(payload);
          await updateAutomationJobOwned(supabase, job.id, workerId, { progress_stage: "신청조건 확인", progress_percent: 20 });
          const result = await processNationalSupportJob(runPayload, {
            onWorkerEvent: async (event) => {
              if (event === "lookup_start") {
                const { data: allow, error } = await supabase.rpc("begin_national_support_lookup", {
                  p_job_id: job.id, p_worker_id: workerId, p_payload: runPayload,
                });
                if (error) throw error;
                portalStarted = allow === true;
                return portalStarted ? { allow: true } : { allow: false, reason: "INFO_CHANGED" };
              }
              if (event === "journal_guard_before_apply") {
                try {
                  const decision = await readNationalSupportExecutionDecision(supabase, payload, {
                    intent: payload.intent === "direct" ? "direct" : "automatic",
                    mode: "apply_if_missing", beforeApply: true,
                  });
                  if (decision.action === "skip") return { allow: false, reason: decision.resultCode === "JOURNAL_REGISTERED_SKIP"
                    ? "JOURNAL_REGISTERED" : "TARGET_STATUS" };
                  if (!await isCurrentNationalSupportApplicationReady(supabase, payload) ||
                      !(await this.canStillApply(supabase, job.id))) {
                    return { allow: false, reason: "INFO_CHANGED" };
                  }
                  return { allow: true };
                } catch (error) {
                  console.error("[NationalSupportWorker] Guard2 조회 실패", error);
                  return { allow: false, reason: "GUARD_ERROR" };
                }
              }
              if (event === "effect_started") {
                try {
                  const decision = await readNationalSupportExecutionDecision(supabase, payload, {
                    intent: payload.intent === "direct" ? "direct" : "automatic",
                    mode: "apply_if_missing", beforeApply: true,
                  });
                  if (decision.action === "skip") return { allow: false, reason: decision.resultCode === "JOURNAL_REGISTERED_SKIP"
                    ? "JOURNAL_REGISTERED" : "TARGET_STATUS" };
                  if (!await isCurrentNationalSupportApplicationReady(supabase, payload) ||
                      !(await this.canStillApply(supabase, job.id))) {
                    return { allow: false, reason: "INFO_CHANGED" };
                  }
                } catch (error) {
                  console.error("[NationalSupportWorker] effect 경계 재검사 실패", error);
                  return { allow: false, reason: "GUARD_ERROR" };
                }
                const { data: marked, error } = await supabase.rpc("mark_national_support_effect_started", {
                  p_job_id: job.id, p_worker_id: workerId,
                });
                if (error) throw error;
                if (marked !== true) return { allow: false, reason: "INFO_CHANGED" };
                // The in-memory boundary is true only after the durable
                // ownership-checked marker succeeds.  A marker failure is
                // therefore still a pre-effect error and is terminal FAILED.
                effectStarted = true;
                return { allow: true };
              }
              return { allow: false };
            },
          });
          const code = result.resultCode;
          if (code === "APPLIED_WAITING_RESULT" && !effectStarted) {
            throw new Error("신청 완료 응답에 신청 효과 기록이 없습니다.");
          }
          if (portalStarted) await recordOutcome("normal");
          if (result.followUp) {
            const attempt = Number(result.followUp.payload.attempt_count || 0);
            const followupKey = `national-support:final:${payload.code}:${payload.year}:${payload.period}:${job.id}:${attempt}`;
            const { error } = await supabase.rpc("complete_automation_job_with_followup", {
              p_job_id: job.id, p_worker_id: workerId, p_result_code: code,
              p_result_payload: { result_code: code }, p_followup_key: followupKey,
              p_followup_payload: result.followUp.payload,
              p_available_at: result.followUp.availableAt.toISOString(),
              p_target_id: Number(payload.target_id),
              p_sync_status: nationalSupportCompatibilityProjection(code).sync_status,
              p_sync_error_message: null,
            });
            if (error) throw error;
            continue;
          }
          const terminal = terminalForNationalSupportResult(code, effectStarted);
          const finalSaved = await this.completeTerminal(job.id, payload, terminal.status,
            terminal.resultCode, null, effectStarted && code === "APPLIED_WAITING_RESULT", result.message);
          if (!portalStarted) await refreshReservation();
          if (finalSaved) {
            await this.projectFinalMaster(payload);
          }
        } catch (error: any) {
          if (error instanceof NationalSupportPortalError) {
            if (error.kind === "skipped") {
              await this.completeTerminal(job.id, payload, effectStarted ? "CONFIRM_REQUIRED" : "COMPLETED",
                effectStarted ? "APPLICATION_UNCERTAIN" : "APPLICATION_INFO_CHANGED_SKIP", null, false, error.message);
              await refreshReservation();
              continue;
            }
            await recordOutcome(error.kind, error.retryAfter);
          } else if (portalStarted) {
            await recordOutcome("business");
          }
          await this.completeTerminal(job.id, payload, effectStarted ? "CONFIRM_REQUIRED" : "FAILED",
            effectStarted ? "APPLICATION_UNCERTAIN" : null, error?.message || String(error));
          if (!portalStarted) await refreshReservation();
        }
      }
    } finally {
      this.draining = false;
      // Startup, reconnect, and every completed drain perform this one read
      // to recover the earliest durable future job.  There is no interval.
      try {
        await this.scheduleEarliestFuture(supabase);
        if (gateWakeAt && gateWakeAt.getTime() > Date.now()) this.scheduleDelayedWake(supabase, gateWakeAt);
      } catch (error) {
        console.error("[LocalAutomationWorker] future job 예약 조회 실패", error);
      }
      if (this.wakeRequested) {
        this.wakeRequested = false;
        void this.drain().catch(error => console.error("[LocalAutomationWorker] 재수신 작업 처리 실패", error));
      }
    }
  }
}
