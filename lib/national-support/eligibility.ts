import { normalizeContactName } from "@/lib/utils/data-utils";

export type NationalSupportLookupInput = {
  is_registered?: string | null;
  has_actual_measurement_journal?: boolean;
  national_support_has_lookup_information?: boolean;
  national_support_has_application_information?: boolean;
  period?: string | null;
  national_support_status?: string | null;
  sync_status?: string | null;
  national_support_automatic_lookup_at?: string | null;
  national_support_manual_reset_at?: string | null;
  national_support_portal_paused?: boolean;
  industrial_accident_number?: string | null;
  commencement_number?: string | null;
  representative_name?: string | null;
  national_support_representative_name?: string | null;
  manager_name?: string | null;
  manager_mobile?: string | null;
};

const IN_PROGRESS_STATUSES = new Set(["신청중", "조회중"]);
export function isConfirmedNationalSupportStatus(value: unknown): value is "대상" | "비대상" {
  return value === "대상" || value === "비대상";
}
const INVALID_CONTACT_NAMES = new Set(["담당자", "미정", "없음", "대표번호"]);

export function normalizeElevenDigitNumber(value: unknown): string | null {
  const digits = String(value ?? "").replace(/\D/g, "");
  return digits.length === 11 ? digits : null;
}

function extractLabelledNumber(notes: string, labels: string[]): string | null {
  const labelPattern = [...labels].sort((a, b) => b.length - a.length).join("|");
  const pattern = new RegExp(
    `(?:${labelPattern})\\s*(?:[:：=]|-)?\\s*([0-9][0-9\\s-]{9,20})`,
    "i",
  );
  return normalizeElevenDigitNumber(notes.match(pattern)?.[1]);
}

export function extractInsuranceNumbers(notes: unknown) {
  const text = String(notes ?? "");
  return {
    industrialAccidentNumber: extractLabelledNumber(text, ["산재관리번호", "산재번호", "산재"]),
    commencementNumber: extractLabelledNumber(text, ["사업개시번호", "개시번호", "개시"]),
  };
}

export function isAdHocMeasurement(period: unknown) {
  return String(period ?? "").includes("(수시)");
}

export function hasNationalSupportLookupInformation(input: NationalSupportLookupInput) {
  return Boolean(
    normalizeElevenDigitNumber(input.industrial_accident_number) &&
      normalizeElevenDigitNumber(input.commencement_number) &&
      (input.national_support_representative_name?.trim() || input.representative_name?.trim()),
  );
}

export function isValidNationalSupportContactName(value: unknown) {
  const normalized = normalizeContactName(String(value ?? ""));
  return Boolean(
    normalized &&
      !INVALID_CONTACT_NAMES.has(normalized) &&
      !/^\d+$/.test(normalized) &&
      /[가-힣A-Za-z]/.test(normalized),
  );
}

export function isValidNationalSupportMobile(value: unknown) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (!/^010\d{7,8}$/.test(digits)) return false;
  const subscriber = digits.slice(3);
  if (/^(\d)\1+$/.test(subscriber)) return false;
  return digits !== "01012345678" && digits !== "0101234567";
}

/** 복수 대표자 문자열은 사용자가 단일 신청 대표자를 확정할 때까지 신청하지 않는다. */
export function isSingleNationalSupportRepresentative(value: unknown): boolean {
  const name = String(value ?? "").trim();
  if (!name) return false;
  return !(/[,，/／;；&＆]/.test(name) || /외\s*\d*\s*명/.test(name) ||
    /\s(?:및|와|과)\s/.test(name));
}

export function hasNationalSupportApplicationInformation(input: NationalSupportLookupInput) {
  if (input.national_support_has_application_information !== undefined) {
    return input.national_support_has_application_information;
  }
  return Boolean(
    hasNationalSupportLookupInformation(input) &&
      isSingleNationalSupportRepresentative(input.national_support_representative_name || input.representative_name) &&
      isValidNationalSupportContactName(input.manager_name) &&
      isValidNationalSupportMobile(input.manager_mobile),
  );
}

export function canRequestNationalSupportLookup(input: NationalSupportLookupInput) {
  if (isAdHocMeasurement(input.period)) return false;
  if ("is_registered" in input && input.is_registered !== "미실시" && input.is_registered !== "실시") return false;
  if (isConfirmedNationalSupportStatus(input.national_support_status) || IN_PROGRESS_STATUSES.has(input.sync_status || "")) return false;
  return input.national_support_has_lookup_information ?? hasNationalSupportLookupInformation(input);
}

export function getNationalSupportDisplayStatus(input: NationalSupportLookupInput) {
  if (input.is_registered === "이월") return "이월 · 제외";
  if (isAdHocMeasurement(input.period)) return "비대상";
  if (isConfirmedNationalSupportStatus(input.national_support_status)) {
    return input.national_support_status;
  }
  if ("is_registered" in input && input.is_registered !== "미실시" && input.is_registered !== "실시") {
    return input.is_registered === "거래종료" || input.is_registered === "종료" ? "거래종료 · 제외" : "상태 확인 필요";
  }
  if (input.sync_status === "일지 등록 · 제외") return "일지 등록 · 자동 제외";
  if (input.national_support_portal_paused && input.national_support_automatic_lookup_at) return "공단 접근 중단";
  if (input.national_support_automatic_lookup_at && !IN_PROGRESS_STATUSES.has(input.sync_status || "")) return "자동 조회 예정";
  switch (input.sync_status) {
    case "신청중":
    case "조회중":
      return "조회 중";
    case "비대상대기":
      return "50인↑ (신청보류)";
    case "신청완료대기":
      return "신청완료(결과 대기)";
    case "수동확인필요":
      return "수동 확인 필요";
    case "실패":
      return "조회 실패";
    case "확인대기":
      return "확인 대기";
    case "조회대기":
    case "대기":
      return input.national_support_manual_reset_at ? "미확정" : "조회 대기";
    case "정보부족":
      return hasNationalSupportLookupInformation(input) ? "조회 대기" : "정보 부족";
    default:
      return hasNationalSupportLookupInformation(input) ? "조회 대기" : "미확인";
  }
}

export function getInitialNationalSupportState(input: NationalSupportLookupInput) {
  if (isAdHocMeasurement(input.period)) {
    return {
      nationalSupportStatus: "비대상" as const,
      syncStatus: "성공" as const,
      shouldQueueLookup: false,
      shouldAutoApply: false,
    };
  }
  const hasLookupInfo = hasNationalSupportLookupInformation(input);
  return {
    nationalSupportStatus: null,
    syncStatus: hasLookupInfo ? ("조회대기" as const) : ("정보부족" as const),
    shouldQueueLookup: hasLookupInfo,
    shouldAutoApply: hasNationalSupportApplicationInformation(input),
  };
}
