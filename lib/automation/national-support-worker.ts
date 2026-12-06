import { spawn, spawnSync } from "child_process";
import { existsSync } from "fs";
import path from "path";
import { createAdminClient } from "@/lib/supabase/admin";
import { isCurrentNationalSupportApplicationReady } from "@/lib/national-support/apply-readiness";
import {
  FINAL_LOOKUP_DELAY_MS,
  type ApplicationResult,
  type PortalLookupResult,
  shouldRetryFinalLookup,
} from "@/lib/national-support/workflow";
import {
  isValidNationalSupportContactName,
  isValidNationalSupportMobile,
  isSingleNationalSupportRepresentative,
  normalizeElevenDigitNumber,
  hasNationalSupportApplicationInformation,
} from "@/lib/national-support/eligibility";
import { readNationalSupportExecutionDecision, type NationalSupportRequestIntent, type NationalSupportResultCode } from "@/lib/national-support/automation-contract";

import { resolveNationalSupportRepresentative } from "@/lib/national-support/representative";
import type { SupabaseClient } from "@supabase/supabase-js";

export type NationalSupportJobPayload = {
  target_id: number | string;
  schedule?: "d2";
  measurement_day?: string;
  sanjae: string;
  commencement: string;
  representative: string;
  contact_name?: string;
  contact_phone?: string;
  period: string;
  code: string;
  year: string | number;
  mode?: "lookup_only" | "apply_if_missing" | "final_lookup";
  intent?: NationalSupportRequestIntent;
  requested_by?: number | string;
  attempt_count?: number;
  /** Durable lineage: true once the parent application effect was approved. */
  effect_started?: boolean;
};

type AutomationResult = {
  status?: string;
  message?: string;
  failure_kind?: PortalFailureKind;
  retry_after?: string;
  stage?: string;
  result?: PortalLookupResult | ApplicationResult | "JOURNAL_REGISTERED_SKIP" | "GUARD_ERROR";
};

export type NationalSupportProcessResult = {
  resultCode: NationalSupportResultCode;
  message?: string;
  followUp?: {
    payload: NationalSupportJobPayload;
    availableAt: Date;
  };
};

type PortalFailureKind = "portal_restricted" | "site_unavailable" | "local_failure" | "skipped";
export class NationalSupportPortalError extends Error {
  constructor(message: string, readonly kind: PortalFailureKind, readonly retryAfter?: string) {
    super(message);
  }
}

export function parsePortalRetryAfter(value: string | undefined, now = Date.now()) {
  if (!value) return null;
  const timestamp = /^\d+$/.test(value.trim()) ? now + Number(value) * 1000 : Date.parse(value);
  return Number.isFinite(timestamp) && timestamp > now && timestamp <= 8.64e15
    ? new Date(timestamp).toISOString() : null;
}

export async function hydrateScheduledNationalSupport(
  admin: SupabaseClient<any>, payload: NationalSupportJobPayload,
): Promise<NationalSupportJobPayload | null> {
  const { data: target, error } = await admin.from("measurement_target_business")
    .select("id,code,year,period,industrial_accident_number,commencement_number,representative_name,manager_name,manager_mobile")
    .eq("id", payload.target_id).maybeSingle();
  if (error) throw error;
  if (!target || target.code !== payload.code || Number(target.year) !== Number(payload.year) ||
      target.period !== payload.period) return null;
  const { data: info, error: infoError } = await admin.from("business_info")
    .select("representative_name,national_support_representative_name").eq("code", target.code).maybeSingle();
  if (infoError) throw infoError;
  const representative = resolveNationalSupportRepresentative(info?.national_support_representative_name,
    info?.representative_name || target.representative_name);
  const sanjae = normalizeElevenDigitNumber(target.industrial_accident_number);
  const commencement = normalizeElevenDigitNumber(target.commencement_number);
  if (!sanjae || !commencement || !representative) return null;
  const mode = hasNationalSupportApplicationInformation({ ...target, representative_name: representative })
    ? "apply_if_missing" : "lookup_only";
  return { ...payload, mode, representative, sanjae, commencement,
    contact_name: target.manager_name || "", contact_phone: target.manager_mobile || "" };
}

const CRAWLER_TIMEOUT_MS = 120_000;
const INTEGRATED_FLOW_TIMEOUT_MS = 300_000;

function terminateProcessTree(childPid?: number) {
  if (!childPid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(childPid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    return;
  }
  try {
    process.kill(-childPid, "SIGKILL");
  } catch {
    // 이미 종료된 작업입니다.
  }
}

type WorkerBoundaryReply = { allow: boolean; reason?: string };

function runPythonAutomation(
  scriptName: string,
  args: string[],
  label: string,
  timeoutMs: number,
  onWorkerEvent?: (event: string) => Promise<WorkerBoundaryReply>,
): Promise<AutomationResult> {
  return new Promise((resolve, reject) => {
    const script = path.join(process.cwd(), "scratch", scriptName);
    const venvPython = path.join(process.cwd(), ".venv-national-support", "Scripts", "python.exe");
    const python = process.platform === "win32" && existsSync(venvPython) ? venvPython : "python";
    console.info(`[NationalSupportWorker] ${label} Python 실행: ${python}`);
    let settled = false;
    const child = spawn(python, [script, ...args], {
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      callback();
    };
    const timeoutHandle = setTimeout(() => {
      finish(() => {
        terminateProcessTree(child.pid);
        reject(new NationalSupportPortalError(label + " 브라우저 종료 시간이 초과되었습니다.", "local_failure"));
      });
    }, timeoutMs);

    let stdout = "";
    let stderr = "";
    let stdoutBuffer = "";
    child.stdout.on("data", data => {
      const chunk = data.toString();
      stdout += chunk;
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split("\n");
      stdoutBuffer = lines.pop() || "";
      for (const line of lines) {
        try {
          const event = JSON.parse(line.trim());
          if (event?.event && onWorkerEvent && child.stdin.writable) {
            void onWorkerEvent(String(event.event))
              .then(reply => child.stdin.write(`${JSON.stringify(reply)}\n`))
              .catch(() => child.stdin.write('{"allow":false}\n'));
          }
        } catch {
          // Non-protocol output is retained for the final structured result.
        }
      }
    });
    child.stderr.on("data", data => { stderr += data.toString(); });
    child.on("error", error => finish(() => reject(new NationalSupportPortalError(`${label} Python 실행 실패 (${python}): ${error.message}`, "local_failure"))));
    child.on("close", exitCode => {
      finish(() => {
        const lines = stdout.split("\n").map(line => line.trim()).filter(Boolean);
        for (let index = lines.length - 1; index >= 0; index--) {
          try {
            const parsed = JSON.parse(lines[index]);
            if (parsed && typeof parsed === "object") {
              resolve(parsed);
              return;
            }
          } catch {
            // 마지막 JSON 결과 이전의 로그는 건너뜁니다.
          }
        }
        reject(new NationalSupportPortalError(
          stderr.trim() || "건강디딤돌 Python 결과를 해석할 수 없습니다 (종료 코드 " + exitCode + ").",
          "local_failure",
        ));
      });
    });
  });
}

function commonArgs(payload: NationalSupportJobPayload) {
  return [
    "--sanjae", payload.sanjae,
    "--commencement", payload.commencement,
    "--representative", payload.representative,
    "--contact_name", payload.contact_name || "",
    "--contact_phone", payload.contact_phone || "",
    "--period", payload.period,
  ];
}

function runCrawler(
  payload: NationalSupportJobPayload,
  onWorkerEvent?: (event: string) => Promise<WorkerBoundaryReply>,
) {
  return runPythonAutomation(
    "national_support_flow_cli.py",
    [...commonArgs(payload), "--year", String(payload.year), "--lookup-only"],
    "건강디딤돌 조회",
    CRAWLER_TIMEOUT_MS,
    onWorkerEvent,
  );
}

function runIntegratedFlow(
  payload: NationalSupportJobPayload,
  onWorkerEvent?: (event: string) => Promise<WorkerBoundaryReply>,
) {
  if (
    !isValidNationalSupportContactName(payload.contact_name) ||
    !isValidNationalSupportMobile(payload.contact_phone)
  ) {
    throw new Error("자동 신청에 사용할 수 있는 담당자명 또는 010 휴대전화가 없습니다.");
  }
  return runPythonAutomation(
    "national_support_flow_cli.py",
    [...commonArgs(payload), "--year", String(payload.year)],
    "건강디딤돌 업체 단위 조회·신청",
    INTEGRATED_FLOW_TIMEOUT_MS,
    onWorkerEvent,
  );
}

export async function processNationalSupportJob(
  payload: NationalSupportJobPayload,
  options: { onWorkerEvent?: (event: string) => Promise<WorkerBoundaryReply> } = {},
): Promise<NationalSupportProcessResult> {
  let mode = payload.mode || "lookup_only";
  const attemptCount = Number(payload.attempt_count || 0);

  const resultCode = (result: AutomationResult, label: string) => {
    if (result.failure_kind) {
      throw new NationalSupportPortalError(result.message || label, result.failure_kind, result.retry_after);
    }
    if (result.status !== "SUCCESS" || !result.result || result.result === "FAIL") {
      throw new Error(`${label}이 실패했거나 결과가 누락되었습니다.`);
    }
    return result.result;
  };

  const handleLookupResult = async (
    lookupResult: PortalLookupResult,
  ): Promise<NationalSupportProcessResult | null> => {
    if (lookupResult === "SUPPORT" || lookupResult === "NON_SUPPORT") {
      return { resultCode: lookupResult };
    }
    if (lookupResult === "FAIL") throw new Error("건강디딤돌 조회가 실패했습니다.");
    return null;
  };

  if (mode !== "final_lookup") {
    const decision = await readNationalSupportExecutionDecision(createAdminClient(), payload, {
      intent: payload.intent === "direct" ? "direct" : "automatic", mode,
    });
    if (decision.action === "skip") {
      return { resultCode: decision.resultCode };
    }
    mode = decision.mode;
  }
  if (mode === "apply_if_missing") {
    if (!isSingleNationalSupportRepresentative(payload.representative)) {
      return { resultCode: "REPRESENTATIVE_REVIEW_SKIP" };
    }
    // Guard 2: this runs immediately before the integrated flow can reach
    // its application action, closing the enqueue-to-effect race.
    const preflight = await readNationalSupportExecutionDecision(createAdminClient(), payload, {
      intent: payload.intent === "direct" ? "direct" : "automatic", mode, beforeApply: true,
    });
    if (preflight.action === "skip") {
      return { resultCode: preflight.resultCode };
    }
    if (!await isCurrentNationalSupportApplicationReady(createAdminClient(), payload)) {
      return { resultCode: "APPLICATION_INFO_CHANGED_SKIP" };
    }
    const flowResult = resultCode(
      await runIntegratedFlow(payload, options.onWorkerEvent),
      "건강디딤돌 업체 단위 조회·신청",
    );
    console.info("[NationalSupportWorker] 통합 조회·신청 판정 완료", {
      target_id: payload.target_id,
      mode,
      result: flowResult,
    });

    if (
      flowResult === "SUPPORT" ||
      flowResult === "NON_SUPPORT" ||
      flowResult === "STANDBY" ||
      flowResult === "NO_RESULT"
    ) {
      const lookupResult = flowResult as PortalLookupResult;
      const final = await handleLookupResult(lookupResult);
      if (final) return final;
      if (lookupResult === "STANDBY") {
        return { resultCode: "ALREADY_APPLIED" };
      }
      throw new Error("통합 자동화가 조회 결과 없음 이후 신청 단계를 완료하지 못했습니다.");
    }

    if (flowResult === "JOURNAL_REGISTERED_SKIP") {
      return { resultCode: "JOURNAL_REGISTERED_SKIP" };
    }
    if (flowResult === "TARGET_STATUS_SKIP") {
      return { resultCode: "TARGET_STATUS_SKIP" };
    }
    if (flowResult === "APPLICATION_INFO_CHANGED_SKIP") {
      return { resultCode: "APPLICATION_INFO_CHANGED_SKIP" };
    }
    if (flowResult === "GUARD_ERROR") {
      throw new Error("건강디딤돌 Guard2 조회 오류로 신청을 중단했습니다.");
    }
    const applicationResult = flowResult as ApplicationResult;

    if (applicationResult === "OVER_50" || applicationResult === "NO_EMPLOYEE_INFO" || applicationResult === "EMPLOYEE_CHECK_FAILED") {
      const outcomes = {
        OVER_50: { resultCode: "OVER_50_RECHECK", message: "공단에서 50인 이상을 확인해 신청하지 않았습니다." },
        NO_EMPLOYEE_INFO: { resultCode: "NO_EMPLOYEE_INFO_RECHECK", message: "공단 근로자 수 정보가 없습니다." },
        EMPLOYEE_CHECK_FAILED: { resultCode: "EMPLOYEE_CHECK_FAILED_RECHECK", message: "공단 근로자 수를 확인하지 못했습니다." },
      } as const;
      return outcomes[applicationResult];
    }

    if (applicationResult === "YEAR_CHECK_REQUIRED") {
      return { resultCode: "APPLICATION_INFO_CHANGED_SKIP" };
    }
    if (applicationResult === "ALREADY_APPLIED") {
      return { resultCode: "ALREADY_APPLIED" };
    }
    if (applicationResult !== "APPLIED") {
      return { resultCode: "APPLICATION_UNCERTAIN" };
    }
    if (payload.schedule === "d2") return { resultCode: "APPLIED_WAITING_RESULT" };
    return {
      resultCode: "APPLIED_WAITING_RESULT",
      followUp: {
        payload: { ...payload, mode: "final_lookup", attempt_count: 0, effect_started: true },
        availableAt: new Date(Date.now() + FINAL_LOOKUP_DELAY_MS),
      },
    };
  }

  const lookupResult = resultCode(
    await runCrawler(payload, options.onWorkerEvent),
    "건강디딤돌 조회",
  ) as PortalLookupResult;
  const final = await handleLookupResult(lookupResult);
  console.info("[NationalSupportWorker] 조회 판정 완료", {
    target_id: payload.target_id,
    mode,
    lookupResult,
  });
  if (final) return final;

  if (mode === "final_lookup") {
    if (shouldRetryFinalLookup(lookupResult, attemptCount)) {
      return {
        resultCode: "APPLIED_WAITING_RESULT",
        followUp: {
          payload: {
            ...payload,
            mode: "final_lookup",
            attempt_count: attemptCount + 1,
          },
          availableAt: new Date(Date.now() + FINAL_LOOKUP_DELAY_MS),
        },
      };
    }

    return { resultCode: "APPLICATION_UNCERTAIN" };
  }

  return { resultCode: lookupResult === "NO_RESULT" ? "LOOKUP_NO_RESULT" : "ALREADY_APPLIED" };
}
