"use client";

import React, { useState, useEffect, useRef } from "react";
import type { UnpaidContact } from "@/lib/journal/unpaid-contact";
import { DESIGNATED_OFFICE_OPTIONS_WITHOUT_ALL, toShortName } from "@/lib/constants/designated-offices";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Textarea } from "@/components/ui/Textarea";
import { Alert } from "@/components/ui/Alert";
import { LoadingSpinner } from "@/components/ui/LoadingSpinner";
import { Checkbox } from "@/components/ui/Checkbox";
import { normalizeDateForInput } from "@/lib/utils/date-normalize";
import { getKSTDateString } from "@/lib/utils/date-utils";
import { formatBusinessNumber, parseBusinessNumber, isValidDigitCount } from "@/lib/utils/business-number";
import { useUser } from "@/hooks/use-user";
import { cn } from "@/lib/utils";
import { splitEmails, getDynamicEmailFontSize } from "@/lib/utils/email-utils";
import {
  normalizeJournalManagerEmailForSave,
  resolveJournalManagerContact,
} from "@/lib/journal/manager-email-policy";
import {
  formatMeasurementPublicSampleAssignee,
  type PreliminarySurveyDisplayModel,
} from "@/lib/preliminary-survey-v2/display-model";

interface JournalEntry extends UnpaidContact {
  id: number | null;
  code: string;
  measurement_year: number;
  measurement_period: string;
  business_name: string;
  designated_office: string;
  designated_office_is_derived?: boolean;
  address: string;
  completion_status: string;
  measurement_start_date: string | null;
  measurement_end_date: string | null;
  measurement_days: number | null;
  measurer: string | null;
  business_category?: string | null;
  office_code?: string | null;
  office_jurisdiction?: string | null;
  office_jurisdiction_display?: string | null;
  resolved_office_jurisdiction?: string | null;
  target_business_type?: "existing" | "first_measurement" | "external_new" | null;
  target_process_changed?: boolean | null;
  invoice_email_2?: string;
  electronic_invoice_date_2?: string;
  deposit_date_business_2?: string;
  deposit_amount_business_2?: number;
  _isFromBusiness?: boolean;
  [key: string]: any;
}

interface JournalEditFormProps {
  entry: JournalEntry;
  onClose: () => void;
  onSuccess: (savedJournalId?: number | null) => void;
  setIsSubmitting?: (isSubmitting: boolean) => void;
  mode?: 'journal' | 'sales';
}

function getOfficeJurisdictionDisplay(
  display: JournalEntry["office_jurisdiction_display"],
  persistence: JournalEntry["office_jurisdiction"]
): string {
  return display ?? toShortName(persistence || "");
}

function initialOfficeDisplay(entry: JournalEntry) {
  if (entry.address?.trim()) return entry.office_jurisdiction_display || "";
  return getOfficeJurisdictionDisplay(entry.office_jurisdiction_display, entry.office_jurisdiction);
}

export const JournalEditForm: React.FC<JournalEditFormProps> = ({
  entry,
  onClose,
  onSuccess,
  setIsSubmitting,
  mode = 'journal',
}) => {
  const { user } = useUser();
  // isAdmin은 user.role이 "관리자"인 경우
  const isAdmin = user?.role === "관리자";
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [originalYear, setOriginalYear] = useState(entry.measurement_year);
  const [originalPeriod, setOriginalPeriod] = useState(entry.measurement_period);
  const [autoFilling, setAutoFilling] = useState(false);
  const [officeJurisdictionDisplay, setOfficeJurisdictionDisplay] = useState(() => initialOfficeDisplay(entry));
  const addressRequest = useRef<AbortController | null>(null);
  const cancelAddressRequest = React.useCallback(() => {
    addressRequest.current?.abort();
    addressRequest.current = null;
  }, []);
  const addressEdited = useRef(false);
  const selectedDesignation = useRef("");
  const savedDesignation = entry.id && !entry.designated_office_is_derived
    ? entry.designated_office || ""
    : "";
  const currentRoleLoadSequence = useRef(0);
  const [mounted, setMounted] = useState(false);
  const [pendingNumberRequest, setPendingNumberRequest] = useState<any>(null);
  const [requestingNumberChange, setRequestingNumberChange] = useState(false);
  const [businessCategories, setBusinessCategories] = useState<{ value: string; label: string }[]>([]);
  // 예비조사 정보를 별도로 보여주기 위한 상태
  const [surveyInfo, setSurveyInfo] = useState<any>(null);
  const [preliminaryDisplay, setPreliminaryDisplay] = useState<PreliminarySurveyDisplayModel | null>(null);
  // 전회 측정비 정보 (참고용)
  const [previousMeasurementFee, setPreviousMeasurementFee] = useState<{
    business: number | null;
    national: number | null;
  }>({ business: null, national: null });

  // 전회 담당자 및 계산서 이메일 정보 (참고 표시 전용)
  const [previousContactInfo, setPreviousContactInfo] = useState<{
    manager_name: string | null;
    manager_mobile: string | null;
    manager_email: string | null;
    invoice_email: string | null;
    invoice_email_2: string | null;
  }>({ manager_name: null, manager_mobile: null, manager_email: null, invoice_email: null, invoice_email_2: null });

  // 완료 상태에 따른 잠금 여부 (관리자나 DB관리는 잠그지 않음)
  const isLockedByCompletion = (entry.id && !isAdmin) ? entry.completion_status === "완료" : false;
  // 기존의 isCompleted 변수 (일부 버튼 비활성화 등에 사용됨)
  const isCompleted = isLockedByCompletion;

  const targetBusinessTypeLabel = entry.target_business_type === "existing"
    ? "기존업체"
    : entry.target_business_type === "first_measurement"
      ? "최초실시"
      : entry.target_business_type === "external_new"
        ? "타기관 신규"
        : "미정";



  useEffect(() => {
    setMounted(true);
  }, []);

  const [formData, setFormData] = useState({
    // 기본 정보
    code: entry.code,
    measurement_year: entry.measurement_year,
    measurement_period: entry.measurement_period,
    // note 필드에서 비고 체크박스 옵션에 해당하는 값만 필터링
    note: (() => {
      const validNoteValues = ["최초실시", "고시물질", "공정 변경", "공정 수시변경", "소음 85 이상", "전회 미실시", "타기관 신규", "횟수조정"];
      if (!entry.note) {
        console.log('[JournalEditForm] 초기화: entry.note가 없음');
        return [];
      }
      if (typeof entry.note === 'string') {
        const noteString = entry.note.trim();
        const splitNotes = noteString.split(',').map(n => n.trim()).filter(Boolean);

        const foundNotes = splitNotes
          .map(n => (n === "공정 수시변경" ? "공정 변경" : n)) // 이전 명칭 호환성 유지
          .filter(note => {
            if (note.includes(':')) return false;
            return validNoteValues.includes(note);
          });

        // 초기 상태 설정 시 원본 텍스트(체크박스 이외의 텍스트) 추출은 건너뜀 (useEffect에서 처리)
        return foundNotes;
      }
      if (Array.isArray(entry.note)) {
        return entry.note
          .map(n => (n === "공정 수시변경" ? "공정 변경" : String(n))) // 이전 명칭 호환성 유지
          .filter(note => validNoteValues.includes(String(note)));
      }
      return [];
    })(),
    designated_office: entry.designated_office || "",
    office_jurisdiction: entry.resolved_office_jurisdiction || entry.office_jurisdiction || "",
    document_number: entry.document_number || "",
    sequence_number: entry.sequence_number || "",
    five_plus_sequence: entry.five_plus_sequence || "",

    // 측정 정보
    measurement_start_date: normalizeDateForInput(entry.measurement_start_date),
    measurement_end_date: normalizeDateForInput(entry.measurement_end_date),
    measurement_days: entry.measurement_days || "",
    measurer: "",
    completion_status: entry.completion_status || "미완료",

    // 사업장 정보
    business_name: entry.business_name || "",
    total_employees: entry.total_employees || "",
    business_number: entry.business_number || "",
    industrial_accident_number: entry.industrial_accident_number || "",
    commencement_number: entry.commencement_number || "",
    representative_name: entry.representative_name || "",
    national_support_status: entry.national_support_status || "",
    address: entry.address || "",
    phone: entry.phone || "",
    fax: entry.fax || "",
    business_category: entry.business_category || "",

    // 담당자 정보
    manager_name: entry.manager_name || "",
    manager_position: entry.manager_position || "",
    manager_mobile: entry.manager_mobile || "",
    manager_email: entry.manager_email || "",

    // K2B 정보
    k2b_send_date: normalizeDateForInput(entry.k2b_send_date),
    k2b_sender: (entry.report_writer ? entry.report_writer.split(',')[0].trim() : "") || entry.k2b_sender || "",
    invoice_email: (() => {
      const email = entry.invoice_email || "";
      const parts = splitEmails(email);
      return parts.length > 0 ? parts[0] : email;
    })(),
    electronic_invoice_date: normalizeDateForInput(entry.electronic_invoice_date),
    invoice_email_2: (() => {
      const email = entry.invoice_email || "";
      const parts = splitEmails(email);
      return parts.length > 1 ? parts[1] : (entry.invoice_email_2 || "");
    })(),
    electronic_invoice_date_2: normalizeDateForInput(entry.electronic_invoice_date_2),

    // 측정비 정보
    measurement_fee_total: entry.measurement_fee_total || "",
    measurement_fee_business: entry.measurement_fee_business || "",
    measurement_fee_national: entry.measurement_fee_national || "",
    unpaid_manager_name: entry.unpaid_manager_name || "",
    unpaid_manager_mobile: entry.unpaid_manager_mobile || "",

    // 입금 정보
    deposit_total: entry.deposit_total || "",
    deposit_date_business: normalizeDateForInput(entry.deposit_date_business),
    deposit_amount_business: entry.deposit_amount_business || "",
    deposit_date_business_2: normalizeDateForInput(entry.deposit_date_business_2),
    deposit_amount_business_2: entry.deposit_amount_business_2 || "",
    deposit_date_national: normalizeDateForInput(entry.deposit_date_national),
    deposit_amount_national: entry.deposit_amount_national || "",

    // 전자계산서 정보 (발행처)
    invoice_business_name: entry.invoice_business_name || "",
    invoice_business_number: entry.invoice_business_number || "",
    
    // 특이사항
    special_notes: entry.special_notes || "",
    is_skip_numbering: entry.is_skip_numbering === true,
  });

  // 비고 옵션 (복수 선택 가능)
  const noteOptions = [
    { value: "최초실시", label: "최초실시" },
    { value: "고시물질", label: "고시물질" },
    { value: "공정 변경", label: "공정 변경" },
    { value: "소음 85 이상", label: "소음 85 이상" },
    { value: "전회 미실시", label: "전회 미실시" },
    { value: "타기관 신규", label: "타기관 신규" },
    { value: "횟수조정", label: "횟수조정" },
  ];

  // 지정한계_관할지청 옵션
  const designatedOfficeOptions = DESIGNATED_OFFICE_OPTIONS_WITHOUT_ALL;

  // 측정주기 옵션
  const periodOptions = [
    { value: "상반기", label: "상반기" },
    { value: "상반기(수시)", label: "상반기(수시)" },
    { value: "하반기", label: "하반기" },
    { value: "하반기(수시)", label: "하반기(수시)" },
  ];

  // 국고지원 여부 옵션
  const nationalSupportOptions = [
    { value: "", label: "선택" },
    { value: "대상", label: "대상" },
    { value: "비대상", label: "비대상" },
  ];

  // 완료여부 옵션
  const completionStatusOptions = [
    { value: "미완료", label: "미완료" },
    { value: "완료", label: "완료" },
  ];


  // 금액 포맷팅 함수 (천단위 콤마)
  const formatCurrency = (value: string | number | null | undefined): string => {
    if (!value && value !== 0) return "";
    const numValue = typeof value === "string" ? parseFloat(value.replace(/,/g, "")) : value;
    if (isNaN(numValue)) return "";
    return numValue.toLocaleString("ko-KR");
  };

  // 금액 파싱 함수 (콤마 제거)
  const parseCurrency = (value: string | number | null | undefined): string => {
    if (value === null || value === undefined) return "";
    if (typeof value === "number") return value.toString();
    if (typeof value !== "string") return String(value);
    return value.replace(/,/g, "");
  };

  // 측정비 합계 자동 계산 (방어 로직 강화)
  useEffect(() => {
    try {
      const getSafeNumber = (val: any) => {
        if (!val && val !== 0) return 0;
        const str = String(val).replace(/,/g, "").trim();
        const num = parseFloat(str);
        return isNaN(num) ? 0 : num;
      };

      const businessFeeCalc = getSafeNumber(formData?.measurement_fee_business);
      const nationalFeeCalc = getSafeNumber(formData?.measurement_fee_national);
      
      const isNA = formData?.national_support_status === "비대상";
      const total = isNA ? businessFeeCalc : (businessFeeCalc + nationalFeeCalc);
      
      const currentTotalStr = parseCurrency(formData?.measurement_fee_total);
      if (currentTotalStr !== total.toString()) {
        setFormData(prev => prev ? ({ ...prev, measurement_fee_total: total.toString() }) : prev);
      }
    } catch (e) {
      console.error('[JournalEditForm] 측정비 계산 오류:', e);
    }
  }, [formData?.measurement_fee_business, formData?.measurement_fee_national, formData?.national_support_status]);

  // 입금액 합계 자동 계산 (로직 개선)
  useEffect(() => {
    try {
      const getNumber = (val: any) => {
        if (!val) return 0;
        const str = String(val).replace(/,/g, "").trim();
        const num = parseFloat(str);
        return isNaN(num) ? 0 : num;
      };

      const business = getNumber(formData?.deposit_amount_business);
      const business2 = getNumber(formData?.deposit_amount_business_2);
      const national = getNumber(formData?.deposit_amount_national);

      const isNA = formData?.national_support_status === "비대상";
      const total = isNA ? (business + business2) : (business + business2 + national);
      const newTotalStr = total > 0 ? total.toString() : "";

      if (String(formData?.deposit_total || "") !== newTotalStr) {
        setFormData(prev => prev ? ({ ...prev, deposit_total: newTotalStr }) : prev);
      }
    } catch (e) {
      console.error('[JournalEditForm] 입금액 자동 계산 오류:', e);
    }
  }, [formData?.deposit_amount_business, formData?.deposit_amount_business_2, formData?.deposit_amount_national, formData?.national_support_status]);

  // 국고지원 여부가 "비대상"일 때 국고 관련 필드 초기화
  useEffect(() => {
    if (formData.national_support_status === "비대상") {
      setFormData((prev) => {
        // 이미 초기화되어 있으면 변경하지 않음
        if (!prev.measurement_fee_national && !prev.deposit_date_national && !prev.deposit_amount_national) {
          return prev;
        }
        console.log('[JournalEditForm] 국고지원 여부가 "비대상"으로 변경되어 국고 관련 필드를 초기화');
        return {
          ...prev,
          measurement_fee_national: "",
          deposit_date_national: "",
          deposit_amount_national: "",
        };
      });
    }
  }, [formData.national_support_status]);

  // entry가 변경될 때 전회 측정비 정보 초기화
  useEffect(() => {
    // 수정 모드(entry.id가 있음)일 때는 전회치를 표시하지 않음
    if (entry.id) {
      setPreviousMeasurementFee({ business: null, national: null });
    }
  }, [entry.id]);

  // 직전 측정일지 및 예비조사 데이터 자동 채우기
  useEffect(() => {
    let cancelled = false;
    setSurveyInfo(null);
    setPreliminaryDisplay(null);
    setPreviousContactInfo({
      manager_name: null,
      manager_mobile: null,
      manager_email: null,
      invoice_email: null,
      invoice_email_2: null,
    });

    // 필수 필드가 모두 있을 때만 실행 (등록/수정 모두 포함)
    if (entry.code && entry.measurement_year && entry.measurement_period) {
      const fetchPreviousData = async () => {
        try {
          const response = await fetch(
            `/api/journal/previous-data?code=${encodeURIComponent(entry.code)}&year=${entry.measurement_year}&period=${encodeURIComponent(entry.measurement_period)}`
          );

          if (response.ok) {
            const data = await response.json();
            if (cancelled) return;
            const reference = data.referenceData;
            // 최신 주소도 직접 입력과 같은 판정을 거친다. 늦게 도착한 자료로 사용자 입력을 덮지 않는다.
            if (reference?.source_type !== "none" && typeof reference?.address === "string" &&
                reference.address.trim() && !addressEdited.current &&
                reference.address.trim() !== entry.address?.trim()) {
              void handleAddressChange(reference.address, selectedDesignation.current || savedDesignation);
            }

            // 디버깅: 산재관리번호 확인
            console.log('[JournalEditForm] 직전 측정일지 데이터:', {
              hasPreviousData: !!data.previousData,
              industrial_accident_number: data.previousData?.industrial_accident_number,
            });

            // 기존 값이 비어있을 때만 데이터로 채우기
            setFormData((prev) => {
              const updated = { ...prev };

              Object.assign(updated, resolveJournalManagerContact({
                isEditMode: entry.id != null,
                currentValues: updated,
                latestValues: data.currentManagerContact || {},
              }));

              // 이름/직위 분리 헬퍼 함수
              const separateNameAndPosition = (fullName: string) => {
                if (!fullName) return { name: "", position: "" };
                const trimmed = fullName.trim();
                // 공백이 포함되어 있으면 분리 시도
                if (trimmed.includes(' ')) {
                  const parts = trimmed.split(/\s+/);
                  // "이름 직위" 형식이면 (최소 2단어 이상)
                  if (parts.length >= 2) {
                    const position = parts[parts.length - 1]; // 마지막 단어는 직위
                    const name = parts.slice(0, parts.length - 1).join(' '); // 나머지는 이름
                    return { name, position };
                  }
                }
                return { name: trimmed, position: "" };
              };

              // [NEW] Best Reference Data 활용 (최신 데이터 우선 순위)
              // 엑셀 업로드 등으로 갱신된 최신 자료를 폼에 즉시 반영하기 위해 previousData보다 먼저 혹은 우선적으로 처리
              if (data.referenceData && data.referenceData.source_type !== 'none') {
                const ref = data.referenceData;
                console.log('[JournalEditForm] Reference Data (최신) 활용:', ref);

                if (ref.manager_position) updated.manager_position = ref.manager_position;
                if (ref.business_number) updated.business_number = ref.business_number;
                if (ref.total_employees !== undefined && ref.total_employees !== null) {
                  updated.total_employees = String(ref.total_employees);
                }
                // 업종분류: 계획 정보가 있으면 우선 적용
                if (ref.business_category) {
                  updated.business_category = ref.business_category;
                }
                if (ref.invoice_email) {
                  const parts = splitEmails(ref.invoice_email);
                  updated.invoice_email = parts.length > 0 ? parts[0] : ref.invoice_email;
                  updated.invoice_email_2 = parts.length > 1 ? parts[1] : (ref.invoice_email_2 || "");
                } else {
                  if (ref.invoice_email_2) updated.invoice_email_2 = ref.invoice_email_2;
                }
                if (ref.representative_name) updated.representative_name = ref.representative_name;
                if (ref.phone) updated.phone = ref.phone;
                if (ref.fax) updated.fax = ref.fax;
                if (ref.industrial_accident_number) updated.industrial_accident_number = ref.industrial_accident_number;
                if (ref.commencement_number) updated.commencement_number = ref.commencement_number;
              }

              // 직전 측정일지 데이터 (과거 이력 - 빈 필드 채우기용)
              if (data.previousData) {
                let pName = data.previousData.manager_name || "";
                let pPosition = data.previousData.manager_position || "";

                if (pName) {
                  const trimmedName = pName.trim();
                  if (pPosition) {
                    const trimmedPosition = pPosition.trim();
                    if (trimmedPosition && trimmedName.endsWith(trimmedPosition)) {
                      const potentialName = trimmedName.slice(0, -trimmedPosition.length).trim();
                      if (potentialName.length > 0) pName = potentialName;
                    }
                  } else {
                    const separated = separateNameAndPosition(pName);
                    if (separated.position) {
                      pName = separated.name;
                      pPosition = separated.position;
                    }
                  }
                }

                updated.manager_position = updated.manager_position || pPosition;
                if (data.previousData.invoice_email) {
                  const parts = splitEmails(data.previousData.invoice_email);
                  updated.invoice_email = updated.invoice_email || parts[0] || "";
                  updated.invoice_email_2 = updated.invoice_email_2 || parts[1] || data.previousData.invoice_email_2 || "";
                } else {
                  updated.invoice_email = updated.invoice_email || "";
                  updated.invoice_email_2 = updated.invoice_email_2 || data.previousData.invoice_email_2 || "";
                }
                
                if (!updated.industrial_accident_number && data.previousData.industrial_accident_number) {
                  updated.industrial_accident_number = data.previousData.industrial_accident_number;
                }
                if (!updated.commencement_number && data.previousData.commencement_number) {
                  updated.commencement_number = data.previousData.commencement_number;
                }
                if (!updated.representative_name && data.previousData.representative_name) {
                  updated.representative_name = data.previousData.representative_name;
                }
                if (!updated.phone && data.previousData.phone) {
                  updated.phone = data.previousData.phone;
                }
                if (!updated.fax && data.previousData.fax) {
                  updated.fax = data.previousData.fax;
                }
                if (!updated.business_category && data.previousData.business_category) {
                  updated.business_category = data.previousData.business_category;
                }

                // 전회 측정비 정보 저장 (참고용)
                const previousBusinessFee = data.previousData.measurement_fee_business || null;
                const previousNationalFee = data.previousData.measurement_fee_national || null;
                setPreviousMeasurementFee({
                  business: previousBusinessFee,
                  national: previousNationalFee,
                });

                if (!entry.id) {
                  if (previousBusinessFee && !updated.measurement_fee_business) {
                    updated.measurement_fee_business = String(previousBusinessFee);
                  }
                  if (previousNationalFee && !updated.measurement_fee_national) {
                    updated.measurement_fee_national = String(previousNationalFee);
                  }
                }

                // 전회 담당자 및 이메일 정보 저장 (힌트용)
                setPreviousContactInfo({
                  manager_name: pName || null,
                  manager_mobile: data.previousData.manager_mobile || null,
                  manager_email: data.previousData.manager_email || null,
                  invoice_email: (() => {
                    const email = data.previousData.invoice_email || "";
                    const parts = splitEmails(email);
                    return parts.length > 0 ? parts[0] : null;
                  })(),
                  invoice_email_2: (() => {
                    const email = data.previousData.invoice_email || "";
                    const parts = splitEmails(email);
                    return parts.length > 1 ? parts[1] : (data.previousData.invoice_email_2 || null);
                  })(),
                });
              }

              // 요약 정보 (직전 데이터가 없거나 비어있을 때)
              if (data.summaryInfo) {
                let sName = data.summaryInfo.manager_name || "";
                let sPosition = "";

                if (sName) {
                  const separated = separateNameAndPosition(sName);
                  if (separated.position) {
                    console.log('[JournalEditForm] 이름/직위 자동 분리 (summaryInfo):', sName, '->', separated);
                    sName = separated.name;
                    sPosition = separated.position;
                  }
                }

                if (!updated.manager_position && sPosition) {
                  updated.manager_position = sPosition;
                }
                // 측정비는 자동으로 채우지 않고 참고용으로만 저장
                // updated.measurement_fee_business = updated.measurement_fee_business || (data.summaryInfo.measurement_fee_business ? String(data.summaryInfo.measurement_fee_business) : "") || "";
                // K2B 전송자는 예비조사 정보를 우선으로 하므로 여기서는 설정하지 않음
                // updated.k2b_sender = updated.k2b_sender || data.summaryInfo.k2b_sender || "";

                // 전회 측정비 정보 저장 (참고용) - summaryInfo에서도 가져오기
                if (!previousMeasurementFee.business && data.summaryInfo.measurement_fee_business) {
                  const summaryBusinessFee = data.summaryInfo.measurement_fee_business || null;
                  setPreviousMeasurementFee((prev) => ({
                    ...prev,
                    business: summaryBusinessFee,
                  }));
                  // 전회치 값이 있으면 기본값으로 설정 (등록 모드에서만)
                  if (!entry.id && summaryBusinessFee && !updated.measurement_fee_business) {
                    updated.measurement_fee_business = String(summaryBusinessFee);
                  }
                }
              }

              // 국고지원 상태 (우선순위: national_support_application > measurement_business > 직전 측정일지)
              // 등록 모드: 기존 값이 없을 때만 가져오기
              // 수정 모드: 기존 값이 없을 때만 가져오기 (건강디딤돌 신청결과 우선)
              if (data.nationalSupportStatus) {
                const statusFromData = data.nationalSupportStatus;
                // "지원" -> "대상" 정규화
                const normalizedStatus = statusFromData === "지원" ? "대상" : statusFromData;
                updated.national_support_status = prev.national_support_status || normalizedStatus || "";
              }

              // 예비조사 정보 (우선순위: 예비조사 정보가 최우선)
              if (data.surveys && data.surveys.length > 0) {
                const surveys = data.surveys;
                // surveys 배열을 surveyInfo 상태에 저장 (상세 표시용)
                setSurveyInfo(surveys);
                
                console.log('[JournalEditForm] 다중 예비조사 정보 확인:', {
                  count: surveys.length,
                  dates: surveys.map((s: any) => s.measurement_date)
                });

                // 1. 측정 시작일/종료일 계산 (전체 기간 합산)
                const validDates = surveys
                  .map((s: any) => s.measurement_date)
                  .filter(Boolean)
                  .sort();
                
                if (validDates.length > 0) {
                  const startDate = validDates[0];
                  const endDate = validDates[validDates.length - 1];
                  
                  // 기존 값이 없을 때만 자동 설정
                  if (!prev.measurement_start_date) {
                    updated.measurement_start_date = normalizeDateForInput(startDate);
                  }
                  if (!prev.measurement_end_date) {
                    updated.measurement_end_date = normalizeDateForInput(endDate);
                  }
                  
                  // 2. 측정일수 계산 (중복 없는 고유 날짜 수)
                  const uniqueDates = new Set(validDates);
                  if (!prev.measurement_days) {
                    updated.measurement_days = uniqueDates.size;
                  }
                }
                // 3. 측정 참여자는 위 current-period Canonical projection을 유지한다.

                // 4. K2B 전송자 (가장 마지막 날짜의 보고서 담당자 사용)
                const lastSurvey = surveys[surveys.length - 1];
                if (lastSurvey.report_writer) {
                  const reportWriterValue = lastSurvey.report_writer.split(',').map((w: string) => w.trim()).filter(Boolean)[0] || lastSurvey.report_writer.trim();
                  if (reportWriterValue && !prev.k2b_sender) {
                    updated.k2b_sender = reportWriterValue;
                  }
                }
              } else if (data.surveyInfo) {
                // 구형 로직 지원 (surveys가 없는 경우)
                setSurveyInfo(data.surveyInfo);
                // ... 생략 (surveys 로직으로 대체됨)
              }

              // K2B 전송자 fallback: 예비조사 정보가 없을 때만 직전 측정일지나 요약 정보 사용
              if (!updated.k2b_sender) {
                if (data.previousData?.k2b_sender) {
                  updated.k2b_sender = prev.k2b_sender || data.previousData.k2b_sender || "";
                  console.log('[JournalEditForm] 직전 측정일지에서 K2B 전송자 설정:', data.previousData.k2b_sender);
                } else if (data.summaryInfo?.k2b_sender) {
                  updated.k2b_sender = data.summaryInfo.k2b_sender || "";
                  console.log('[JournalEditForm] 요약 정보에서 K2B 전송자 설정:', data.summaryInfo.k2b_sender);
                }
              }

              return updated;
            });
          }
        } catch (err) {
          console.error("직전 측정일지 데이터 조회 오류:", err);
          // 오류가 발생해도 계속 진행
        }
      };

      // 미수금 정보 조회
      const fetchUnpaidInfo = async () => {
        if (!entry.business_name) return;

        try {
          const response = await fetch(
            `/api/sales/check-unpaid?businessName=${encodeURIComponent(entry.business_name)}`
          );

          if (response.ok) {
            const data = await response.json();
            if (data.unpaidCount > 0) {
              // 특이사항에 미수금 정보 추가/업데이트
              setFormData((prev) => {
                const unpaidNoteRaw = `전회 미수 ${data.unpaidCount}회`;
                let currentNotes = prev.special_notes || "";

                // 이미 "전회 미수 ...회" 문구가 있는지 확인
                if (currentNotes.match(/전회 미수 \d+회/)) {
                  // 있으면 새로운 횟수로 교체
                  currentNotes = currentNotes.replace(/전회 미수 \d+회/, unpaidNoteRaw);
                } else {
                  // 없으면 추가
                  currentNotes = currentNotes ? `${currentNotes}\n${unpaidNoteRaw}` : unpaidNoteRaw;
                }

                return {
                  ...prev,
                  special_notes: currentNotes,
                };
              });
            } else {
              // 미수금이 0이면 해당 문구 제거
              setFormData((prev) => {
                let currentNotes = prev.special_notes || "";
                if (currentNotes.match(/전회 미수 \d+회/)) {
                  // 문구 제거 (줄바꿈 처리 포함)
                  currentNotes = currentNotes.replace(/\n?전회 미수 \d+회/, "").trim();
                  return {
                    ...prev,
                    special_notes: currentNotes,
                  };
                }
                return prev;
              });
            }
          }
        } catch (err) {
          console.error("미수금 정보 조회 오류:", err);
          // 오류가 발생해도 계속 진행
        }
      };

      fetchPreviousData();
      fetchUnpaidInfo();
    }
    return () => { cancelled = true; };
  }, [entry.id, entry.code, entry.measurement_year, entry.measurement_period, entry.business_name, entry.address, savedDesignation]); // eslint-disable-line react-hooks/exhaustive-deps

  // 현재 역할값은 폼에서 선택된 code/year/period의 exact target만 사용한다.
  // 전회 담당자/측정비 등 비교용 previousData는 이 effect와 분리해 그대로 유지한다.
  useEffect(() => {
    const code = String(formData.code || "").trim();
    const year = Number(formData.measurement_year);
    const period = String(formData.measurement_period || "").trim();
    const requestSequence = ++currentRoleLoadSequence.current;

    setFormData((previous) => ({ ...previous, measurer: "" }));
    setPreliminaryDisplay(null);
    if (!code || !Number.isInteger(year) || !period) return;

    const fetchCurrentRoles = async () => {
      try {
        const response = await fetch(
          `/api/journal/previous-data?code=${encodeURIComponent(code)}&year=${year}&period=${encodeURIComponent(period)}`,
        );
        if (!response.ok) return;
        const data = await response.json();
        if (requestSequence !== currentRoleLoadSequence.current) return;

        setFormData((previous) => {
          if (
            String(previous.code || "").trim() !== code
            || Number(previous.measurement_year) !== year
            || String(previous.measurement_period || "").trim() !== period
          ) return previous;
          return { ...previous, measurer: data.currentMeasurementParticipants || "" };
        });
        const currentPreliminaryDisplay = data.preliminaryDisplay || null;
        setPreliminaryDisplay(currentPreliminaryDisplay);
      } catch (currentRoleError) {
        console.error("현재 측정 역할 조회 오류:", currentRoleError);
      }
    };

    fetchCurrentRoles();
  }, [formData.code, formData.measurement_year, formData.measurement_period]);

  // 대기 중인 번호 변경 요청 조회 (수정 모드에서만, 일반 사용자만)
  useEffect(() => {
    if (entry.id && !isAdmin) {
      const fetchPendingRequest = async () => {
        try {
          const response = await fetch(`/api/journal/${entry.id}/number-change-request`);
          if (response.ok) {
            const data = await response.json();
            setPendingNumberRequest(data.request);
          }
        } catch (err) {
          console.error("번호 변경 요청 조회 오류:", err);
        }
      };
      fetchPendingRequest();
    }
  }, [entry.id, isAdmin]);

  // 업종분류 목록 조회
  useEffect(() => {
    const fetchBusinessCategories = async () => {
      try {
        const response = await fetch("/api/business-categories");
        if (response.ok) {
          const data = await response.json();
          const categories = (data.categories || []).map((cat: { id: number; name: string }) => ({
            value: cat.name,
            label: cat.name,
          }));
          setBusinessCategories(categories);
        }
      } catch (err) {
        console.error("업종분류 목록 조회 오류:", err);
        // 기본 목록 설정 (API 실패 시)
        setBusinessCategories([
          { value: "건설", label: "건설" },
          { value: "교육", label: "교육" },
          { value: "공업사", label: "공업사" },
          { value: "도정", label: "도정" },
          { value: "병원", label: "병원" },
          { value: "서비스", label: "서비스" },
          { value: "수리", label: "수리" },
          { value: "실험실", label: "실험실" },
          { value: "인쇄", label: "인쇄" },
          { value: "정비", label: "정비" },
          { value: "제조", label: "제조" },
          { value: "환경", label: "환경" },
          { value: "기타", label: "기타" },
        ]);
      }
    };
    fetchBusinessCategories();
  }, []);



  // 등록 모드일 때 로그인 사용자 정보로 기본값 설정 (Fallback)
  useEffect(() => {
    // 등록 모드이고, 사용자 정보가 있고, 해당 필드가 아직 비어있을 때만 설정
    if (!entry.id && user?.name) {
      setFormData((prev) => {
        // [수정] k2b_sender는 예비조사 데이터가 없을 경우 공란 유지를 위해 자동 설정을 제외함
        /* 
        if (prev.k2b_sender) return prev;

        // 측정 시작일 기준으로 전송자 목록 분기
        const startDate = prev.measurement_start_date || entry.measurement_start_date;
        const isAfterChange = !startDate || startDate >= "2026-06-09";
        const k2bSenderOptions = isAfterChange
          ? ["한기문", "강종구", "이주형", "김민영", "고유빈"]
          : ["한기문", "강종구", "이주형", "배윤민", "고유빈"];

        if (k2bSenderOptions.includes(user.name)) {
          return { ...prev, k2b_sender: user.name };
        }
        */
        return prev;
      });
    }
  }, [entry.id, user?.name, formData.measurement_start_date, entry.measurement_start_date]); // eslint-disable-line react-hooks/exhaustive-deps

  // 수정 모드일 때 건강디딤돌 신청결과 값 가져오기 (국고지원 여부만)
  useEffect(() => {
    // 수정 모드(id가 있음)이고, 필수 필드가 모두 있을 때만 실행
    if (entry.id && entry.code && entry.measurement_year && entry.measurement_period) {
      const fetchNationalSupportStatus = async () => {
        try {
          const response = await fetch(
            `/api/journal/previous-data?code=${encodeURIComponent(entry.code)}&year=${entry.measurement_year}&period=${encodeURIComponent(entry.measurement_period)}`
          );

          if (response.ok) {
            const data = await response.json();

            // 국고지원 상태가 있고, 현재 값이 비어있을 때만 업데이트
            if (data.nationalSupportStatus) {
              setFormData((prev) => {
                // 기존 값이 없거나 빈 문자열일 때만 건강디딤돌 신청결과 값으로 채우기
                if (!prev.national_support_status || prev.national_support_status === "") {
                  // "지원" -> "대상" 정합성 확보
                  const normalizedStatus = data.nationalSupportStatus === "지원" ? "대상" : data.nationalSupportStatus;
                  console.log('[JournalEditForm] 수정 모드: 건강디딤돌 신청결과 값으로 국고지원 여부 설정', {
                    기존값: prev.national_support_status,
                    신청결과값: normalizedStatus,
                  });
                  return {
                    ...prev,
                    national_support_status: normalizedStatus,
                  };
                }
                return prev;
              });
            }
          }
        } catch (err) {
          console.error("건강디딤돌 신청결과 조회 오류:", err);
          // 오류가 발생해도 계속 진행
        }
      };

      fetchNationalSupportStatus();
    }
  }, [entry.id, entry.code, entry.measurement_year, entry.measurement_period]);

  // 인가 갯수(Quota) 상태 추가
  const [officeQuota, setOfficeQuota] = useState<number | null>(null);

  // 주소 판정으로 지정지청이 바뀌면 이전 지청의 늦은 응답은 무시한다.
  const { measurement_year, measurement_period, designated_office } = formData;
  useEffect(() => {
    let cancelled = false;
    setOfficeQuota(null);
    // 필수 조건 체크
    if (measurement_year && measurement_period && designated_office) {
      const fetchQuota = async () => {
        try {
          const response = await fetch(`/api/admin/quotas?year=${measurement_year}`);
          if (response.ok) {
            const result = await response.json();
            if (cancelled) return;
            const data = result.data || [];

            // 해당 주기와 지정지청에 맞는 쿼터 찾기
            let matchingQuota = data.find((q: any) =>
              q.period === measurement_period && q.office_name === designated_office
            );

            // '(수시)'가 포함된 경우, '(수시)'를 제거한 주기로 검색 (예: '상반기(수시)' -> '상반기')
            if (!matchingQuota && measurement_period && measurement_period.includes('(수시)')) {
              const basePeriod = measurement_period.replace('(수시)', '');
              matchingQuota = data.find((q: any) =>
                q.period === basePeriod && q.office_name === designated_office
              );
            }

            setOfficeQuota(matchingQuota?.quota ?? null);
          }
        } catch (err) {
          if (!cancelled) console.error("인가 갯수 조회 오류:", err);
        }
      };

      fetchQuota();
    }
    return () => { cancelled = true; };
  }, [measurement_year, measurement_period, designated_office]);

  // entry가 변경될 때 formData 업데이트 (entry.id가 변경되면 전체 재초기화)
  useEffect(() => {
    // entry.id가 변경되면 전체 formData 재초기화
    console.log('[JournalEditForm] entry 변경 감지:', {
      id: entry.id,
      note: entry.note,
      noteType: typeof entry.note,
      noteLength: entry.note ? (typeof entry.note === 'string' ? entry.note.length : entry.note.length) : 0,
    });

    // note 필드에서 비고 체크박스 옵션에 해당하는 값만 필터링
    const validNoteValues = noteOptions.map(opt => opt.value);
    let noteArray: string[] = [];

    if (entry.note) {
      if (typeof entry.note === 'string') {
        const noteString = entry.note.trim();
        const splitNotes = noteString.split(',').map(n => n.trim()).filter(Boolean);

        noteArray = splitNotes.filter(note => validNoteValues.includes(note));

      } else if (Array.isArray(entry.note)) {
        noteArray = entry.note.filter(note => validNoteValues.includes(String(note)));
      }
    }

    console.log('[JournalEditForm] note 배열 추출:', { selected: noteArray });

    setFormData({
      // 기본 정보
      code: entry.code,
      measurement_year: entry.measurement_year,
      measurement_period: entry.measurement_period,
      note: noteArray,
      designated_office: entry.designated_office || "",
      office_jurisdiction: entry.resolved_office_jurisdiction || entry.office_jurisdiction || "",
      document_number: entry.document_number || "",
      sequence_number: entry.sequence_number || "",
      five_plus_sequence: entry.five_plus_sequence || "",

      // 측정 정보
      measurement_start_date: normalizeDateForInput(entry.measurement_start_date),
      measurement_end_date: normalizeDateForInput(entry.measurement_end_date),
      measurement_days: entry.measurement_days || "",
      measurer: "",
      completion_status: entry.completion_status || "미완료",

      // 사업장 정보
      business_name: entry.business_name || "",
      total_employees: entry.total_employees || "",
      business_number: entry.business_number || "",
      industrial_accident_number: entry.industrial_accident_number || "",
      commencement_number: entry.commencement_number || "",
      representative_name: entry.representative_name || "",
      national_support_status: entry.national_support_status || "",
      address: entry.address || "",
      phone: entry.phone || "",
      fax: entry.fax || "",
      business_category: entry.business_category || "",

      // 담당자 정보
      manager_name: entry.manager_name || "",
      manager_position: entry.manager_position || "",
      manager_mobile: entry.manager_mobile || "",
      manager_email: entry.manager_email || "",

      // K2B 정보
      k2b_send_date: normalizeDateForInput(entry.k2b_send_date),
      k2b_sender: entry.k2b_sender || "",
      invoice_email: (() => {
        const email = entry.invoice_email || "";
        const parts = splitEmails(email);
        return parts.length > 0 ? parts[0] : email;
      })(),
      electronic_invoice_date: normalizeDateForInput(entry.electronic_invoice_date),
      invoice_email_2: (() => {
        const email = entry.invoice_email || "";
        const parts = splitEmails(email);
        return parts.length > 1 ? parts[1] : (entry.invoice_email_2 || "");
      })(),
      electronic_invoice_date_2: normalizeDateForInput(entry.electronic_invoice_date_2),

      // 측정비 정보
      measurement_fee_total: entry.measurement_fee_total || "",
      measurement_fee_business: entry.measurement_fee_business || "",
      measurement_fee_national: entry.measurement_fee_national || "",
      unpaid_manager_name: entry.unpaid_manager_name || "",
      unpaid_manager_mobile: entry.unpaid_manager_mobile || "",

      // 입금 정보
      deposit_total: entry.deposit_total || "",
      deposit_date_business: normalizeDateForInput(entry.deposit_date_business),
      deposit_amount_business: entry.deposit_amount_business || "",
      deposit_date_business_2: normalizeDateForInput(entry.deposit_date_business_2),
      deposit_amount_business_2: entry.deposit_amount_business_2 || "",
      deposit_date_national: normalizeDateForInput(entry.deposit_date_national),
      deposit_amount_national: entry.deposit_amount_national || "",
      is_skip_numbering: entry.is_skip_numbering === true,

      // 전자계산서 정보 (발행처)
      invoice_business_name: entry.invoice_business_name || "",
      invoice_business_number: entry.invoice_business_number || "",

      // 특이사항
      special_notes: entry.special_notes || "",
    });

    // originalYear, originalPeriod도 업데이트
    setOriginalYear(entry.measurement_year);
    setOriginalPeriod(entry.measurement_period);

    addressEdited.current = false;
    selectedDesignation.current = "";
    setAutoFilling(false);
    setOfficeJurisdictionDisplay(initialOfficeDisplay(entry));
    // 검색 결과에 주소 판정값이 있으면 재사용하고, 상세 조회 등 원본만 있는 경우 다시 판정한다.
    if (entry.address?.trim() && (!entry.resolved_office_jurisdiction || !entry.office_jurisdiction_display)) {
      void handleAddressChange(entry.address, savedDesignation);
    }
    return cancelAddressRequest;

    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    entry.id, 
    entry.address,
    entry.office_jurisdiction,
    entry.office_jurisdiction_display,
    entry.resolved_office_jurisdiction,
    entry.designated_office,
    savedDesignation,
    entry.note, 
    entry.code, 
    entry.measurement_year, 
    entry.measurement_period, 
    entry.measurement_start_date, 
    entry.business_category,
    entry.measurement_fee_total,
    entry.measurement_fee_business,
    entry.measurement_fee_national,
    entry.unpaid_manager_name,
    entry.unpaid_manager_mobile,
    entry.deposit_total,
    entry.total_employees,
    entry.completion_status,
    entry.national_support_status,
    entry.manager_name,
    entry.manager_mobile,
    entry.manager_email
  ]); // entry의 주요 필드가 변경될 때 전체 재초기화

  // 주소 변경 시 자동으로 소재지 관할청과 지정한계_관할지청 업데이트
  const handleAddressChange = async (newAddress: string, preservedDesignation = "") => {
    cancelAddressRequest();

    if (!newAddress || newAddress.trim().length < 3) {
      setAutoFilling(false);
      setOfficeJurisdictionDisplay("");
      setFormData((previous) => ({
        ...previous,
        address: newAddress,
        office_jurisdiction: "",
        designated_office: preservedDesignation,
      }));
      return; // 주소가 너무 짧으면 자동 입력하지 않음
    }

    const controller = new AbortController();
    addressRequest.current = controller;
    setAutoFilling(true);
    // 새 주소 판정이 끝나기 전에 과거 주소의 관할 snapshot이 저장되지 않게 한다.
    setOfficeJurisdictionDisplay("");
    setFormData((previous) => ({
      ...previous,
      address: newAddress,
      office_jurisdiction: "",
      designated_office: preservedDesignation,
    }));
    try {
      const response = await fetch("/api/journal/auto-fill", {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ address: newAddress }),
      });

      if (!response.ok) throw new Error(`주소 자동판정 실패 (${response.status})`);

      const data = await response.json();
      if (controller.signal.aborted) return;
      setOfficeJurisdictionDisplay(
        data.status === "matched" ? data.office_jurisdiction_display || "" : "판정 필요"
      );
      setFormData((prev) => ({
        ...prev,
        office_jurisdiction: data.status === "matched" ? data.office_jurisdiction || "" : "",
        designated_office: preservedDesignation || (data.status === "matched" ? data.designated_office || "" : ""),
      }));
    } catch (err) {
      if (controller.signal.aborted) return;
      console.error("자동 입력 오류:", err);
      setOfficeJurisdictionDisplay("판정 실패");
    } finally {
      if (!controller.signal.aborted) {
        addressRequest.current = null;
        setAutoFilling(false);
      }
    }
  };

  // 금액·입금 상태 및 날짜 기반 자동 완료 전환
  useEffect(() => {
    // 이미 완료 상태가 아닐 때만 체크
    if (formData.completion_status !== "완료") {
      const feeTotal = parseFloat(parseCurrency(formData.measurement_fee_total)) || 0;
      const depositTotal = parseFloat(parseCurrency(formData.deposit_total)) || 0;
      const startDate = formData.measurement_start_date;
      const k2bDate = formData.k2b_send_date;

      // 조건: 1. 측정비 합계 = 입금액 합계 (교차 검증)
      //       2. 측정 시작일 등록됨
      //       3. K2B 전송일 등록됨
      if (feeTotal > 0 && depositTotal > 0 && feeTotal === depositTotal && startDate && k2bDate) {
        console.log('[JournalEditForm] 모든 조건 충족: 완료 상태로 자동 전환');
        setFormData(prev => ({
          ...prev,
          completion_status: "완료"
        }));
      }
    }
  }, [formData.measurement_fee_total, formData.deposit_total, formData.measurement_start_date, formData.k2b_send_date, formData.completion_status]);

  // 업종분류가 '대전/천안 공업사'일 때 자동화 로직 (비고 자동 체크만 수행)
  useEffect(() => {
    const isTargetArea = ["대전", "천안"].includes(formData.designated_office);
    const isAutoRepair = formData.business_category === "공업사";

    if (isTargetArea && isAutoRepair) {
      setFormData(prev => {
        const updates: any = {};
        let hasUpdates = false;

        // 1. 비고: '공정 변경' 자동 체크 (기존 '공정 수시변경')
        const NOTE_VALUE = "공정 변경";
        const currentNotes = Array.isArray(prev.note) ? [...prev.note] : (prev.note ? [String(prev.note)] : []);

        if (!currentNotes.includes(NOTE_VALUE)) {
          currentNotes.push(NOTE_VALUE);
          updates.note = currentNotes;
          hasUpdates = true;
        }

        if (hasUpdates) {
          return { ...prev, ...updates };
        }
        return prev;
      });
    }
  }, [formData.business_category, formData.designated_office]);

  // 측정년도/측정주기 변경 검증 (수정 모드에서만)
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();

    // 중복 제출 방지
    if (loading) {
      console.warn("[JournalEditForm] 이미 제출 중입니다. 중복 제출을 방지합니다.");
      return;
    }

    setLoading(true);
    if (setIsSubmitting) setIsSubmitting(true);
    setError(null);

    if (autoFilling) {
      setError("주소의 노동관서 판정이 끝난 뒤 다시 저장해 주세요.");
      setLoading(false);
      if (setIsSubmitting) setIsSubmitting(false);
      return;
    }

    if (formData.address?.trim() && !formData.designated_office) {
      setError("주소를 판정할 수 없습니다. 지정지청을 확인하여 선택해 주세요.");
      setLoading(false);
      if (setIsSubmitting) setIsSubmitting(false);
      return;
    }

    // 총인원 검증 (5인 이상 연번과 연관이 있으므로 필수)
    const totalEmployees = formData.total_employees ? parseInt(String(formData.total_employees)) : null;
    if (!totalEmployees || isNaN(totalEmployees)) {
      setError("총인원을 입력해주세요. 5인 이상 연번은 총인원과 연관이 있습니다.");
      setLoading(false);
      if (setIsSubmitting) setIsSubmitting(false);
      return;
    }

    // 측정년도/측정주기 변경 검증 제거 (사용자 요청)

    // 관리자가 연번(공문연번, 연번, 5인 이상 연번)을 변경했는지 확인하고 경고
    if (isAdmin && entry.id) {
      const isSequenceChanged =
        (formData.document_number !== (entry.document_number || "")) ||
        (formData.sequence_number !== (entry.sequence_number || "")) ||
        (formData.five_plus_sequence !== (entry.five_plus_sequence || ""));

      if (isSequenceChanged) {
        const confirmMsg = "⚠️ [경고] 연번(번호표) 변경 감지 ⚠️\n\n" +
          "관리자 권한으로 시스템의 핵심인 '연번'을 강제로 수정하려고 합니다.\n" +
          "연번이 틀어지면 노동지청 보고 서류와 불일치하는 등 치명적인 문제가 발생할 수 있습니다.\n\n" +
          "정말로 이 기록의 연번을 수정하시겠습니까?";

        if (!window.confirm(confirmMsg)) {
          setLoading(false);
          if (setIsSubmitting) setIsSubmitting(false);
          return; // 취소시 중단
        }
      }
    }

    try {
      // 전자계산서 발행일이 YY-MM-DD 형식이면 YYYY-MM-DD로 자동 복원
      const normalizedFormData = { ...formData };
      if (normalizedFormData.electronic_invoice_date) {
        const matchShort = String(normalizedFormData.electronic_invoice_date).trim().match(/^(\d{2})-(\d{2})-(\d{2})/);
        if (matchShort && String(normalizedFormData.electronic_invoice_date).trim().length === 8) {
          normalizedFormData.electronic_invoice_date = `20${String(normalizedFormData.electronic_invoice_date).trim()}`;
        }
      }
      if (normalizedFormData.electronic_invoice_date_2) {
        const matchShort2 = String(normalizedFormData.electronic_invoice_date_2).trim().match(/^(\d{2})-(\d{2})-(\d{2})/);
        if (matchShort2 && String(normalizedFormData.electronic_invoice_date_2).trim().length === 8) {
          normalizedFormData.electronic_invoice_date_2 = `20${String(normalizedFormData.electronic_invoice_date_2).trim()}`;
        }
      }

      // 데이터 정리 (빈 문자열을 null로 변환)
      const submitData: any = {};
      Object.keys(normalizedFormData).forEach((key) => {
        const value = normalizedFormData[key as keyof typeof normalizedFormData];

        // note 필드는 배열을 콤마로 구분된 문자열로 변환
        if (key === 'manager_email') {
          submitData[key] = normalizeJournalManagerEmailForSave(value as string | null | undefined);
        } else if (key === 'note') {
          if (Array.isArray(value) && value.length > 0) {
            submitData[key] = value.join(',');
            console.log('[JournalEditForm] 저장할 note 값:', submitData[key]);
          } else {
            submitData[key] = null;
          }
        } else {
          submitData[key] = value === "" ? null : value;
        }
      });

      // 국고지원 여부가 "비대상"인 경우 국고 관련 필드를 null로 설정
      if (submitData.national_support_status === "비대상") {
        submitData.measurement_fee_national = null;
        submitData.deposit_date_national = null;
        submitData.deposit_amount_national = null;
        console.log('[JournalEditForm] 국고지원 여부가 "비대상"이므로 국고 관련 필드를 null로 설정');
      }

      // 숫자 필드 변환 (콤마 제거 후 파싱)
      if (submitData.total_employees) {
        submitData.total_employees = parseInt(submitData.total_employees);
      }
      if (submitData.measurement_fee_total) {
        submitData.measurement_fee_total = parseFloat(parseCurrency(String(submitData.measurement_fee_total)));
      }
      if (submitData.measurement_fee_business) {
        submitData.measurement_fee_business = parseFloat(parseCurrency(String(submitData.measurement_fee_business)));
      }
      if (submitData.measurement_fee_national) {
        submitData.measurement_fee_national = parseFloat(parseCurrency(String(submitData.measurement_fee_national)));
      }
      if (submitData.deposit_total) {
        submitData.deposit_total = parseFloat(parseCurrency(String(submitData.deposit_total)));
      }
      if (submitData.deposit_amount_business) {
        submitData.deposit_amount_business = parseFloat(parseCurrency(String(submitData.deposit_amount_business)));
      }
      if (submitData.deposit_amount_national) {
        submitData.deposit_amount_national = parseFloat(parseCurrency(String(submitData.deposit_amount_national)));
      }
      if (submitData.deposit_amount_business_2) {
        submitData.deposit_amount_business_2 = parseFloat(parseCurrency(String(submitData.deposit_amount_business_2)));
      }
      if (submitData.measurement_days) {
        submitData.measurement_days = parseInt(String(submitData.measurement_days)) || null;
      }

      // 입금액 합계 재계산 (비동기 상태 업데이트 지연 방지 및 사업장2 포함 보장)
      const calcBus = typeof submitData.deposit_amount_business === 'number' ? submitData.deposit_amount_business : 0;
      const calcBus2 = typeof submitData.deposit_amount_business_2 === 'number' ? submitData.deposit_amount_business_2 : 0;
      const calcNat = typeof submitData.deposit_amount_national === 'number' ? submitData.deposit_amount_national : 0;

      const calcTotal = calcBus + calcBus2 + calcNat;
      submitData.deposit_total = calcTotal > 0 ? calcTotal : null;

      // 국고지원 여부가 "비대상"인 경우 측정비 합계를 사업장만으로 재계산
      if (submitData.national_support_status === "비대상") {
        const businessFee = submitData.measurement_fee_business || 0;
        submitData.measurement_fee_total = businessFee > 0 ? businessFee : null;

        console.log('[JournalEditForm] 국고지원 여부가 "비대상"이므로 합계를 사업장만으로 재계산:', {
          measurement_fee_total: submitData.measurement_fee_total,
          deposit_total: submitData.deposit_total,
        });
      }

      // DB 컬럼이 아닌 내부 상태 필드 삭제 (백엔드 에러 방지)
      delete submitData._isFromBusiness;
      delete submitData._isFromSurvey;
      delete submitData.office_jurisdiction_raw;
      // 수정 모달의 측정 참여자는 current target에서 읽는 표시값이다. 과거 journal.measurer를 자동 덮어쓰지 않는다.
      if (entry.id) delete submitData.measurer;

      const url = entry.id ? `/api/journal/${entry.id}` : "/api/journal";
      const method = entry.id ? "PUT" : "POST";

      let response = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
        },
        body: JSON.stringify(submitData),
      });

      let data = await response.json();

      // 중복 번호 발생 시 (409 Conflict)
      if (response.status === 409 && data.code !== "JOURNAL_OFFICE_CHANGED") {
        // 사용자에게 확인 요청
        if (window.confirm(data.message || "중복된 번호가 감지되었습니다. 계속 진행하시겠습니까?")) {
          // 승인 시 confirm_duplicate 플래그 추가하여 재전송
          submitData.confirm_duplicate = true;

          console.log('[JournalEditForm] 중복 승인 후 재전송 시도...');

          response = await fetch(url, {
            method,
            headers: {
              "Content-Type": "application/json",
            },
            body: JSON.stringify(submitData),
          });

          data = await response.json();
        } else {
          // 취소 시 중단
          setLoading(false);
          if (setIsSubmitting) setIsSubmitting(false);
          return;
        }
      }

      if (response.ok) {
        // 저장 성공 메시지 표시
        alert("저장되었습니다.");
        // 저장된 측정일지 ID를 onSuccess에 전달
        onSuccess(data.id || entry.id);
        onClose();
      } else {
        setError(data.error || "저장 중 오류가 발생했습니다.");
      }
    } catch (err: any) {
      console.error("측정일지 저장 오류:", err);
      setError(err.message || "저장 중 오류가 발생했습니다.");
    } finally {
      setLoading(false);
      if (setIsSubmitting) setIsSubmitting(false);
    }
  };

  const renderBusinessInfo = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        사업장 정보
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        <Input
          label="사업장명 *"
          value={formData.business_name}
          onChange={(e) =>
            setFormData({ ...formData, business_name: e.target.value })
          }
          required
        />
        <Input
          label="대표자명"
          value={formData.representative_name}
          onChange={(e) =>
            setFormData({ ...formData, representative_name: e.target.value })
          }
        />
        <div className="md:col-span-2 lg:col-span-3 grid grid-cols-1 md:grid-cols-6 gap-4">
          <Input
            label="총인원"
            type="number"
            value={formData.total_employees}
            onChange={(e) =>
              setFormData({ ...formData, total_employees: e.target.value })
            }
            className="md:col-span-1"
          />
          <Input
            label="사업자번호"
            value={formatBusinessNumber(formData.business_number)}
            onChange={(e) => {
              // 숫자만 추출하여 저장 (하이픈 제거)
              const numbers = parseBusinessNumber(e.target.value);
              setFormData({ ...formData, business_number: numbers });
            }}
            placeholder="000-00-00000"
            maxLength={12}
            className="md:col-span-2"
            error={!isValidDigitCount(formData.business_number, 10) ? "10자리 숫자를 입력해 주세요" : undefined}
          />
          <Input
            label="산재관리번호"
            value={formData.industrial_accident_number}
            onChange={(e) =>
              setFormData({ ...formData, industrial_accident_number: e.target.value })
            }
            className="md:col-span-2"
            error={!isValidDigitCount(formData.industrial_accident_number, 11) ? "11자리 숫자를 입력해 주세요" : undefined}
          />
          <Input
            label="개시번호"
            value={formData.commencement_number}
            onChange={(e) =>
              setFormData({ ...formData, commencement_number: e.target.value })
            }
            className="md:col-span-1"
            error={!isValidDigitCount(formData.commencement_number, 11) ? "11자리 숫자를 입력해 주세요" : undefined}
          />
        </div>
        <Select
          label="국고지원 여부"
          value={formData.national_support_status}
          onChange={(e) =>
            setFormData({ ...formData, national_support_status: e.target.value })
          }
          options={nationalSupportOptions}
        />
        <Input
          label="주소"
          value={formData.address}
          onChange={(e) => {
            addressEdited.current = true;
            void handleAddressChange(e.target.value);
          }}
          className="md:col-span-2 lg:col-span-3"
          placeholder={autoFilling ? "자동 입력 중..." : "주소 입력"}
        />
        <Input
          label="소재지 관할청"
          value={autoFilling ? "판정 중..." : officeJurisdictionDisplay}
          disabled
          className="bg-surface-50"
          placeholder="주소 입력 시 자동 입력됩니다"
        />
        <Select
          label="업종 분류"
          value={formData.business_category || ""}
          onChange={(e) => setFormData({ ...formData, business_category: e.target.value })}
          options={[
            { value: "", label: "선택" },
            ...businessCategories,
          ]}
        />
        {(entry.target_business_type !== undefined || entry.target_process_changed !== undefined) && (
          <div className="md:col-span-2 lg:col-span-3 rounded-lg border border-blue-100 bg-blue-50/50 px-4 py-3 text-sm text-slate-700">
            <p className="font-semibold text-blue-900">측정대상사업장 기준 분류</p>
            <p className="mt-1">
              기본유형: <span className="font-medium">{targetBusinessTypeLabel}</span>
              {entry.target_process_changed === true && <span className="ml-3 font-medium text-amber-700">공정변경</span>}
              {entry.target_process_changed === null && <span className="ml-3 text-slate-500">공정변경 미정</span>}
            </p>
            <p className="mt-1 text-xs text-slate-500">측정일지 비고는 호환용이며, 이 값은 연결된 측정대상사업장 정보를 우선 표시합니다.</p>
          </div>
        )}
        <div className="md:col-span-2 lg:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-4">
          <Input
            label="전화번호"
            value={formData.phone}
            onChange={(e) => setFormData({ ...formData, phone: e.target.value })}
          />
          <Input
            label="FAX"
            value={formData.fax}
            onChange={(e) => setFormData({ ...formData, fax: e.target.value })}
          />
        </div>
      </div>

      {/* 계산서 발행처 정보 (타업체 발행 요청 대비) */}
      <div className="mt-6 pt-6 border-t border-surface-200">
        <div className="flex items-center justify-between mb-4">
          <h4 className="text-md font-semibold text-text-800 flex items-center gap-2">
            <span className="w-1 h-4 bg-primary-500 rounded-full"></span>
            계산서 발행처 정보 (기본값: 사업장 정보와 동일)
          </h4>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="text-xs h-7"
            onClick={() => {
              setFormData({
                ...formData,
                invoice_business_name: formData.business_name,
                invoice_business_number: formData.business_number
              });
            }}
          >
            사업장 정보 복사
          </Button>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          <Input
            label="계산서 발행 상호"
            value={formData.invoice_business_name}
            onChange={(e) =>
              setFormData({ ...formData, invoice_business_name: e.target.value })
            }
            placeholder="사업장과 다른 상호로 발행 시 입력"
          />
          <Input
            label="계산서 발행 사업자번호"
            value={formatBusinessNumber(formData.invoice_business_number)}
            onChange={(e) => {
              const numbers = parseBusinessNumber(e.target.value);
              setFormData({ ...formData, invoice_business_number: numbers });
            }}
            placeholder="000-00-00000"
            maxLength={12}
          />
        </div>
        <p className="text-[11px] text-text-400 mt-2">
          * 지정된 사업장 정보와 다른 사업자번호로 계산서를 발행해야 하는 경우에만 입력하세요. 빈 칸일 경우 위 사업장 정보가 기본값으로 사용됩니다.
        </p>
      </div>
    </div>
  );

  const renderDepositInfo = () => {
    // 매출관리 모드일 때만 입금 정보 강조 (나머지는 일반 스타일)
    const isSalesMode = mode === 'sales';
    const containerClass = isSalesMode
      ? "bg-teal-50 rounded-lg p-5 border-2 border-primary-600 shadow-md"
      : "bg-surface-50 rounded-lg p-5 border border-surface-200";
    const titleClass = isSalesMode
      ? "text-lg font-bold text-teal-900 mb-4 pb-2 border-b-2 border-primary-500"
      : "text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500";
    const totalInputClass = isSalesMode
      ? "bg-white font-bold text-primary-700"
      : "bg-surface-50";

    // 실시간 합계 계산 (UI 표시용)
    const getNum = (val: any) => {
      if (!val) return 0;
      const str = String(val).replace(/,/g, "").trim();
      const num = parseFloat(str);
      return isNaN(num) ? 0 : num;
    };
    const currentTotal = (() => {
      const b1 = getNum(formData.deposit_amount_business);
      const b2 = getNum(formData.deposit_amount_business_2); // 사업장2 포함
      const nat = getNum(formData.deposit_amount_national);
      const isNA = formData.national_support_status === "비대상";
      return isNA ? (b1 + b2) : (b1 + b2 + nat);
    })();

    return (
      <div className={containerClass}>
        <h3 className={titleClass}>
          입금 정보
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          <Input
            label="입금액(합계)"
            type="text"
            value={formatCurrency(currentTotal)}
            onChange={() => { }} // Read-only
            disabled
            className={totalInputClass}
            placeholder="자동 계산됩니다"
          />
          <div>
            <Input
              label="입금일(사업장)"
              type="date"
              value={normalizeDateForInput(formData.deposit_date_business)}
              onChange={(e) => {
                const date = e.target.value;
                setFormData((prev) => {
                  const updated = { ...prev, deposit_date_business: date };

                  // 입금일 입력 시, 입금액(사업장)이 비어있으면 측정비(사업장) 값으로 자동 채움
                  if (date && !prev.deposit_amount_business && prev.measurement_fee_business) {
                    updated.deposit_amount_business = prev.measurement_fee_business;
                  }

                  return updated;
                });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const inputs = e.currentTarget.form?.querySelectorAll("input");
                  const currentIndex = Array.from(inputs || []).indexOf(e.currentTarget);
                  if (inputs && currentIndex < inputs.length - 1) {
                    inputs[currentIndex + 1].focus();
                  }
                }
              }}
              className="max-w-[200px]"
            />
            <Input
              label="입금액(사업장)"
              type="text"
              value={formatCurrency(formData.deposit_amount_business)}
              onChange={(e) => {
                const parsed = parseCurrency(e.target.value);
                setFormData({ ...formData, deposit_amount_business: parsed });
              }}
              onFocus={() => {
                // 포커스 시 값이 비어있으면 측정비(사업장) 값으로 자동 채움
                if (!formData.deposit_amount_business && formData.measurement_fee_business) {
                  setFormData({ ...formData, deposit_amount_business: formData.measurement_fee_business });
                }
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const inputs = e.currentTarget.form?.querySelectorAll("input");
                  const currentIndex = Array.from(inputs || []).indexOf(e.currentTarget);
                  if (inputs && currentIndex < inputs.length - 1) {
                    inputs[currentIndex + 1].focus();
                  }
                }
              }}
              placeholder={formData.measurement_fee_business ? `기본값: ${formatCurrency(formData.measurement_fee_business)}` : "숫자만 입력"}
              className="font-medium"
            />

            <div className="mt-4 pt-4 border-t border-dashed border-gray-300">
              <Input
                label="입금일(사업장2)"
                type="date"
                value={normalizeDateForInput(formData.deposit_date_business_2)}
                onChange={(e) => setFormData({ ...formData, deposit_date_business_2: e.target.value })}
                className="max-w-[200px]"
              />
              <Input
                label="입금액(사업장2)"
                type="text"
                value={formatCurrency(formData.deposit_amount_business_2)}
                onChange={(e) => {
                  const parsed = parseCurrency(e.target.value);
                  setFormData({ ...formData, deposit_amount_business_2: parsed });
                }}
                placeholder="숫자만 입력"
              />
            </div>
          </div>
          <div>
            <Input
              label="입금일(국고)"
              type="date"
              value={normalizeDateForInput(formData.deposit_date_national)}
              onChange={(e) => {
                const date = e.target.value;
                setFormData((prev) => {
                  const updated = { ...prev, deposit_date_national: date };

                  // 입금일 입력 시, 입금액(국고)이 비어있으면 측정비(국고) 값으로 자동 채움
                  if (date && !prev.deposit_amount_national && prev.measurement_fee_national) {
                    updated.deposit_amount_national = prev.measurement_fee_national;
                  }

                  return updated;
                });
              }}
              disabled={formData.national_support_status === "비대상"}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const inputs = e.currentTarget.form?.querySelectorAll("input");
                  const currentIndex = Array.from(inputs || []).indexOf(e.currentTarget);
                  if (inputs && currentIndex < inputs.length - 1) {
                    inputs[currentIndex + 1].focus();
                  }
                }
              }}
              className={`max-w-[200px] ${formData.national_support_status === "비대상" ? "bg-gray-100 cursor-not-allowed" : ""}`}
            />
            <Input
              label="입금액(국고)"
              type="text"
              value={formatCurrency(formData.deposit_amount_national)}
              onChange={(e) => {
                const parsed = parseCurrency(e.target.value);
                setFormData({ ...formData, deposit_amount_national: parsed });
              }}
              onFocus={() => {
                // 포커스 시 값이 비어있으면 측정비(국고) 값으로 자동 채움
                if (!formData.deposit_amount_national && formData.measurement_fee_national) {
                  setFormData({ ...formData, deposit_amount_national: formData.measurement_fee_national });
                }
              }}
              disabled={formData.national_support_status === "비대상"}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  const inputs = e.currentTarget.form?.querySelectorAll("input");
                  const currentIndex = Array.from(inputs || []).indexOf(e.currentTarget);
                  if (inputs && currentIndex < inputs.length - 1) {
                    inputs[currentIndex + 1].focus();
                  }
                }
              }}
              placeholder={formData.measurement_fee_national ? `기본값: ${formatCurrency(formData.measurement_fee_national)}` : "숫자만 입력"}
              className={formData.national_support_status === "비대상" ? "bg-gray-100 cursor-not-allowed" : ""}
            />
          </div>
        </div>
      </div>
    );
  };

  const renderFeeInfo = () => {
    const isTargetArea = ["대전", "천안"].includes(formData.designated_office);
    const isAutoRepair = formData.business_category === "공업사";
    const hasFee = (Number(formData.measurement_fee_business) || 0) > 0;
    const hasStartDate = !!formData.measurement_start_date;

    const shouldShowConfirm1 = isTargetArea && isAutoRepair && hasFee && hasStartDate && !formData.electronic_invoice_date;
    const shouldShowConfirm2 = isTargetArea && isAutoRepair && hasFee && hasStartDate && !formData.electronic_invoice_date_2;
    
    const recommendedDate = hasStartDate ? getRecommendedInvoiceDate(formData.measurement_start_date) : "";

    return (
      <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
        <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
          측정비 정보
        </h3>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
          <Input
            label="측정비(합계)"
            type="text"
            value={formatCurrency(formData.measurement_fee_total)}
            disabled
            className="bg-surface-50"
            placeholder="자동 계산됩니다"
          />
          <div>
            <Input
              label="측정비(사업장)"
              type="text"
              value={formatCurrency(formData.measurement_fee_business)}
              onChange={(e) => {
                const parsed = parseCurrency(e.target.value);
                setFormData({ ...formData, measurement_fee_business: parsed });
              }}
              list="business-fee-options"
              placeholder={previousMeasurementFee.business ? `전회: ${formatCurrency(String(previousMeasurementFee.business))}원` : "숫자 입력 또는 선택"}
            />
            <datalist id="business-fee-options">
              <option value="200000">200,000원</option>
              {previousMeasurementFee.business && (() => {
                const previousValue = String(previousMeasurementFee.business);
                if (previousValue !== "200000") {
                  return <option key={previousValue} value={previousValue}>{formatCurrency(previousValue)}원 (전회치)</option>;
                }
                return null;
              })()}
            </datalist>
            {previousMeasurementFee.business && (
              <p className="mt-1 text-sm text-text-600 font-medium">
                전회: {formatCurrency(String(previousMeasurementFee.business))}원 (참고용)
              </p>
            )}
          </div>
          <div>
            <Input
              label="측정비(국고)"
              type="text"
              value={formatCurrency(formData.measurement_fee_national)}
              onChange={(e) => {
                const parsed = parseCurrency(e.target.value);
                setFormData({ ...formData, measurement_fee_national: parsed });
              }}
              disabled={formData.national_support_status === "비대상"}
              list="national-fee-options"
              placeholder={previousMeasurementFee.national ? `전회: ${formatCurrency(String(previousMeasurementFee.national))}원` : "숫자 입력 또는 선택"}
              className={formData.national_support_status === "비대상" ? "bg-gray-100 cursor-not-allowed" : ""}
            />
            <datalist id="national-fee-options">
              <option value="400000">400,000원</option>
              <option value="1000000">1,000,000원</option>
            </datalist>
            {previousMeasurementFee.national && (
              <p className="mt-1 text-sm text-text-600 font-medium">
                전회: {formatCurrency(String(previousMeasurementFee.national))}원 (참고용)
              </p>
            )}
          </div>
          <Input
            label="미수담당자"
            value={formData.unpaid_manager_name}
            maxLength={100}
            onChange={(e) => setFormData({ ...formData, unpaid_manager_name: e.target.value })}
          />
          <Input
            label="미수담당 연락처"
            type="tel"
            value={formData.unpaid_manager_mobile}
            maxLength={20}
            placeholder="010-0000-0000"
            onChange={(e) => setFormData({ ...formData, unpaid_manager_mobile: e.target.value })}
          />
          <div className="col-span-full grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 mt-2 pt-4 border-t border-dashed border-gray-300">
            <div className="flex flex-col gap-1 relative pb-5">
              <Input
                label="계산서 메일"
                type="text"
                value={formData.invoice_email}
                onChange={(e) =>
                  setFormData({ ...formData, invoice_email: e.target.value })
                }
                className="email-mono-font"
              />
              {previousContactInfo.invoice_email && (
                <div className="absolute bottom-0 left-0 px-1 text-[11px] text-text-400 font-medium truncate email-mono-font w-full" title={`전회: ${previousContactInfo.invoice_email}`}>
                  전회: {previousContactInfo.invoice_email}
                </div>
              )}
            </div>
            <div className="flex flex-col gap-1 pb-5">
              <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1 mb-1">
                <label className="block text-sm font-medium text-text-700">
                  전자계산서 발행일
                </label>
                {shouldShowConfirm1 && recommendedDate && (
                  <div className="flex items-center gap-1.5 text-xs bg-primary-50 px-2 py-0.5 rounded border border-primary-200 w-fit self-start sm:self-auto shadow-xs">
                    <span className="text-primary-700 font-medium">추천: {formatToYYMMDD(recommendedDate)}</span>
                    <button
                      type="button"
                      onClick={() => setFormData({ ...formData, electronic_invoice_date: recommendedDate })}
                      className="px-1.5 py-0.5 bg-primary-600 text-white rounded hover:bg-primary-700 active:bg-primary-800 font-bold transition-all duration-150 shadow-xs"
                    >
                      확정
                    </button>
                  </div>
                )}
              </div>
              <div className="relative">
                <Input
                  className="text-base md:text-sm shadow-sm print:text-center pr-10 email-mono-font"
                  type="text"
                  placeholder="YY-MM-DD"
                  value={formatToYYMMDD(formData.electronic_invoice_date)}
                  onChange={(e) =>
                    setFormData({ ...formData, electronic_invoice_date: e.target.value })
                  }
                />
                <button
                  type="button"
                  onClick={(e) => {
                    const container = e.currentTarget.parentElement;
                    const hiddenDateInput = container?.querySelector('input[type="date"]') as HTMLInputElement;
                    if (hiddenDateInput) {
                      if (typeof hiddenDateInput.showPicker === 'function') {
                        hiddenDateInput.showPicker();
                      } else {
                        hiddenDateInput.click();
                      }
                    }
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-gray-500 hover:text-primary-600 focus:outline-none"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                </button>
                <input
                  type="date"
                  className="absolute opacity-0 pointer-events-none w-0 h-0"
                  value={normalizeDateForInput(formData.electronic_invoice_date)}
                  onChange={(e) =>
                    setFormData({ ...formData, electronic_invoice_date: e.target.value })
                  }
                />
              </div>
            </div>
            <div className="flex flex-col gap-1 relative pb-5">
              <Input
                label="계산서 메일2"
                type="text"
                value={formData.invoice_email_2}
                onChange={(e) =>
                  setFormData({ ...formData, invoice_email_2: e.target.value })
                }
                className="email-mono-font"
              />
              {previousContactInfo.invoice_email_2 && (
                <div className="absolute bottom-0 left-0 px-1 text-[11px] text-text-400 font-medium truncate email-mono-font w-full" title={`전회: ${previousContactInfo.invoice_email_2}`}>
                  전회: {previousContactInfo.invoice_email_2}
                </div>
              )}
            </div>
            <div className="flex flex-col gap-1 pb-5">
              <div className="flex flex-col sm:flex-row sm:justify-between sm:items-center gap-1 mb-1">
                <label className="block text-sm font-medium text-text-700">
                  전자계산서 발행일2
                </label>
                {shouldShowConfirm2 && recommendedDate && (
                  <div className="flex items-center gap-1.5 text-xs bg-primary-50 px-2 py-0.5 rounded border border-primary-200 w-fit self-start sm:self-auto shadow-xs">
                    <span className="text-primary-700 font-medium">추천: {formatToYYMMDD(recommendedDate)}</span>
                    <button
                      type="button"
                      onClick={() => setFormData({ ...formData, electronic_invoice_date_2: recommendedDate })}
                      className="px-1.5 py-0.5 bg-primary-600 text-white rounded hover:bg-primary-700 active:bg-primary-800 font-bold transition-all duration-150 shadow-xs"
                    >
                      확정
                    </button>
                  </div>
                )}
              </div>
              <div className="relative">
                <Input
                  className="text-base md:text-sm shadow-sm print:text-center pr-10 email-mono-font"
                  type="text"
                  placeholder="YY-MM-DD"
                  value={formatToYYMMDD(formData.electronic_invoice_date_2)}
                  onChange={(e) =>
                    setFormData({ ...formData, electronic_invoice_date_2: e.target.value })
                  }
                />
                <button
                  type="button"
                  onClick={(e) => {
                    const container = e.currentTarget.parentElement;
                    const hiddenDateInput = container?.querySelector('input[type="date"]') as HTMLInputElement;
                    if (hiddenDateInput) {
                      if (typeof hiddenDateInput.showPicker === 'function') {
                        hiddenDateInput.showPicker();
                      } else {
                        hiddenDateInput.click();
                      }
                    }
                  }}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-gray-500 hover:text-primary-600 focus:outline-none"
                >
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z" />
                  </svg>
                </button>
                <input
                  type="date"
                  className="absolute opacity-0 pointer-events-none w-0 h-0"
                  value={normalizeDateForInput(formData.electronic_invoice_date_2)}
                  onChange={(e) =>
                    setFormData({ ...formData, electronic_invoice_date_2: e.target.value })
                  }
                />
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderK2BInfo = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        K2B 정보
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Input
          label="K2B 전송일"
          type="date"
          max={getKSTDateString()}
          value={normalizeDateForInput(formData.k2b_send_date)}
          onChange={(e) =>
            setFormData({ ...formData, k2b_send_date: e.target.value })
          }
        />
        <Input
          label="K2B 전송자"
          value={formData.k2b_sender}
          onChange={(e) =>
            setFormData({ ...formData, k2b_sender: e.target.value })
          }
          disabled={isLockedByCompletion}
          className={isLockedByCompletion ? "bg-surface-50" : ""}
        />
        {/* 추후 추가될 자료를 위한 공백(3열) */}
        <div></div>
        <div className="flex flex-col gap-1">
          <Input
            label="계산서 메일"
            value={formData.invoice_email}
            onChange={(e) => setFormData({ ...formData, invoice_email: e.target.value })}
            placeholder="이메일 입력"
            className="email-mono-font"
          />
          {previousContactInfo.invoice_email && (
            <div className="px-1 text-[11px] text-text-400 font-medium truncate email-mono-font" title={`전회: ${previousContactInfo.invoice_email}`}>
              전회: {previousContactInfo.invoice_email}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  const renderBasicInfo = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        기본 정보
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        <Input
          label="코드"
          value={formData.code}
          disabled
          className="bg-surface-50"
        />
        <Input
          label="측정년도"
          type="number"
          value={formData.measurement_year}
          onChange={(e) =>
            setFormData({ ...formData, measurement_year: parseInt(e.target.value) || 0 })
          }
          required
        />
        <Select
          label="측정주기 *"
          value={formData.measurement_period}
          onChange={(e) =>
            setFormData({ ...formData, measurement_period: e.target.value })
          }
          options={periodOptions}
          required
        />
        <div className="md:col-span-2 lg:col-span-3 flex flex-col lg:flex-row gap-4 items-end">
          <div className="flex-[2] min-w-0 w-full">
            <label className="block text-sm font-medium text-text-700 mb-1">비고 (복수 선택 가능)</label>
            <div className="flex flex-wrap lg:flex-nowrap gap-x-4 gap-y-2 p-[11px] bg-white border border-surface-200 rounded-lg overflow-x-auto min-h-[50px] items-center">
              {noteOptions.map((option) => {
                const isChecked = Array.isArray(formData.note)
                  ? formData.note.includes(option.value)
                  : formData.note === option.value;

                return (
                  <Checkbox
                    key={option.value}
                    id={`note-${option.value}`}
                    label={option.label}
                    checked={isChecked}
                    onChange={(e) => {
                      // 완료 상태이고 관리자가 아니면 수정 불가
                      if (isLockedByCompletion) return;

                      const currentNotes = Array.isArray(formData.note)
                        ? [...formData.note]
                        : (formData.note ? [formData.note] : []);

                      if (e.target.checked) {
                        // 체크된 경우 추가
                        if (!currentNotes.includes(option.value)) {
                          currentNotes.push(option.value);
                        }
                      } else {
                        // 체크 해제된 경우 제거
                        const index = currentNotes.indexOf(option.value);
                        if (index > -1) {
                          currentNotes.splice(index, 1);
                        }
                      }

                      setFormData({ ...formData, note: currentNotes });
                    }}
                    disabled={isLockedByCompletion}
                  />
                );
              })}
            </div>
          </div>
          <div className="flex-1 grid grid-cols-2 gap-4 w-full">
            <Select
              label="지정지청 *"
              value={formData.designated_office}
              onChange={(e) => {
                const newOffice = e.target.value;
                selectedDesignation.current = newOffice;
                setFormData((prev) => ({
                  ...prev,
                  designated_office: newOffice
                }));
              }}
              options={[{ value: "", label: "선택" }, ...designatedOfficeOptions]}
              required
              disabled={autoFilling}
              className={autoFilling ? "bg-surface-50" : ""}
            />
            <Select
              label="완료여부"
              value={formData.completion_status}
              onChange={(e) =>
                setFormData({ ...formData, completion_status: e.target.value })
              }
              options={completionStatusOptions}
            // 완료여부는 완료 상태에서도 수정 가능 (미완료로 변경하기 위함)
            />
          </div>
        </div>
        <div className="md:col-span-2 lg:col-span-3 flex flex-col xl:flex-row items-start xl:items-center gap-4 w-full">
          <div className="grid grid-cols-3 gap-2 max-w-md w-full">
            <div>
              <Input
                label="공문연번"
                value={formData.document_number}
                disabled={(!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering}
                onChange={(e) => setFormData({ ...formData, document_number: e.target.value })}
                className={cn("font-bold", ((!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering) ? "bg-surface-50" : "")}
                placeholder={formData.is_skip_numbering ? "미부여" : (((!isAdmin && !!entry.id) || isLockedByCompletion) ? "변경 불가" : "자동 부여")}
              />
              {!isAdmin && entry.id && !formData.is_skip_numbering && (
                <p className="text-xs text-text-500 mt-1 truncate">
                  승인 없이 수정 불가
                </p>
              )}
            </div>
            <div>
              <Input
                label="연번"
                value={formData.sequence_number}
                disabled={(!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering}
                onChange={(e) => setFormData({ ...formData, sequence_number: e.target.value })}
                className={cn("font-bold", ((!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering) ? "bg-surface-50" : "")}
                placeholder={formData.is_skip_numbering ? "미부여" : (((!isAdmin && !!entry.id) || isLockedByCompletion) ? "변경 불가" : "자동 부여")}
              />
              {!isAdmin && entry.id && !formData.is_skip_numbering && (
                <p className="text-xs text-text-500 mt-1 truncate">
                  승인 없이 수정 불가
                </p>
              )}
            </div>
            <div>
              <div className="flex items-start gap-2">
                <div className="flex-1 min-w-0">
                  <Input
                    label="5인 이상 연번"
                    value={formData.five_plus_sequence}
                    disabled={(!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering}
                    onChange={(e) => setFormData({ ...formData, five_plus_sequence: e.target.value })}
                    className={cn("font-bold", ((!isAdmin && !!entry.id) || isLockedByCompletion || formData.is_skip_numbering) ? "bg-surface-50" : "")}
                    placeholder={formData.is_skip_numbering ? "미부여" : (((!isAdmin && !!entry.id) || isLockedByCompletion) ? "변경 불가" : "자동 부여")}
                  />
                </div>
                {officeQuota !== null && (
                  <div className="mt-8 text-sm font-medium text-gray-400 whitespace-nowrap pt-1">
                    / {officeQuota}
                  </div>
                )}
              </div>
              {!isAdmin && entry.id && !formData.is_skip_numbering && (
                <p className="text-xs text-text-500 mt-1 truncate">
                  승인 없이 수정 불가
                </p>
              )}
            </div>
          </div>

          {/* 번호 부여 제외 옵션 (우측 배치) */}
          {mounted && (user?.is_journal_manager || isAdmin) && (
            <div className="flex flex-col justify-center p-2 px-3 bg-red-50 rounded-lg border border-red-100 min-w-[260px] xl:ml-auto">
              <Checkbox
                id="is_skip_numbering"
                label="일련번호 자동 부여 제외 (기타매출)"
                checked={formData.is_skip_numbering}
                onChange={(e) => {
                  const checked = e.target.checked;
                  setFormData({
                    ...formData,
                    is_skip_numbering: checked,
                    document_number: checked ? "" : formData.document_number,
                    sequence_number: checked ? "" : formData.sequence_number,
                    five_plus_sequence: checked ? "" : formData.five_plus_sequence,
                  });
                }}
                className="text-red-600 focus:ring-red-500 font-semibold text-xs"
              />
              <p className="mt-0.5 ml-6 text-[10px] text-red-600 flex items-center gap-1">
                <span className="w-2.5 h-2.5 flex items-center justify-center bg-red-200 text-red-800 rounded-full text-[7px] font-bold">i</span>
                미부여 시 기타매출로 자동 분류됩니다.
              </p>
            </div>
          )}
        </div>
        {!isAdmin && entry.id && (
          <div className="mt-2">
            {pendingNumberRequest ? (
              <Alert variant="warning" title="번호 변경 요청 대기 중">
                번호 변경 요청이 관리자 승인을 기다리고 있습니다.
                <div className="mt-2 text-sm">
                  <div>공문연번: {pendingNumberRequest.old_document_number || '-'} → {pendingNumberRequest.new_document_number || '-'}</div>
                  <div>연번: {pendingNumberRequest.old_sequence_number || '-'} → {pendingNumberRequest.new_sequence_number || '-'}</div>
                  <div>5인 이상 연번: {pendingNumberRequest.old_five_plus_sequence || '-'} → {pendingNumberRequest.new_five_plus_sequence || '-'}</div>
                  <div className="text-text-500 mt-1">요청일시: {new Date(pendingNumberRequest.requested_at).toLocaleString('ko-KR')}</div>
                </div>
              </Alert>
            ) : (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={async () => {
                  const newDocumentNumber = prompt("새 공문연번을 입력하세요 (변경하지 않으려면 현재 값 입력):", formData.document_number || "");
                  if (newDocumentNumber === null) return;

                  const newSequenceNumber = prompt("새 연번을 입력하세요 (변경하지 않으려면 현재 값 입력):", formData.sequence_number || "");
                  if (newSequenceNumber === null) return;

                  const newFivePlusSequence = prompt("새 5인 이상 연번을 입력하세요 (변경하지 않으려면 현재 값 입력):", formData.five_plus_sequence || "");
                  if (newFivePlusSequence === null) return;

                  // 변경 사항 확인
                  const hasChanges =
                    newDocumentNumber !== formData.document_number ||
                    newSequenceNumber !== formData.sequence_number ||
                    newFivePlusSequence !== formData.five_plus_sequence;

                  if (!hasChanges) {
                    alert("변경할 번호가 없습니다.");
                    return;
                  }

                  setRequestingNumberChange(true);
                  try {
                    const response = await fetch(`/api/journal/${entry.id}/number-change-request`, {
                      method: "POST",
                      headers: { "Content-Type": "application/json" },
                      body: JSON.stringify({
                        document_number: newDocumentNumber,
                        sequence_number: newSequenceNumber,
                        five_plus_sequence: newFivePlusSequence,
                      }),
                    });

                    const data = await response.json();
                    if (response.ok) {
                      alert("번호 변경 요청이 생성되었습니다. 관리자 승인을 기다려주세요.");
                      // 요청 조회
                      const requestResponse = await fetch(`/api/journal/${entry.id}/number-change-request`);
                      if (requestResponse.ok) {
                        const requestData = await requestResponse.json();
                        setPendingNumberRequest(requestData.request);
                      }
                    } else {
                      alert(data.error || "번호 변경 요청 생성에 실패했습니다.");
                    }
                  } catch (err) {
                    console.error("번호 변경 요청 오류:", err);
                    alert("번호 변경 요청 중 오류가 발생했습니다.");
                  } finally {
                    setRequestingNumberChange(false);
                  }
                }}
                disabled={requestingNumberChange || isCompleted}
              >
                {requestingNumberChange ? "요청 중..." : "번호 변경 요청"}
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );

  const renderMeasurementInfo = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        측정 정보
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <Input
          label="측정 시작일"
          type="date"
          value={normalizeDateForInput(formData.measurement_start_date)}
          onChange={(e) => {
            const startDate = e.target.value;
            setFormData((prev) => {
              const updated = { ...prev, measurement_start_date: startDate };
              // 종료일이 비어있거나 측정 시작일과 동일한 경우 종료일을 측정 시작일과 동일하게 설정
              if (!prev.measurement_end_date || prev.measurement_end_date === prev.measurement_start_date) {
                updated.measurement_end_date = startDate;
              }
              return updated;
            });
          }}
        />
        <Input
          label="측정 종료일"
          type="date"
          value={normalizeDateForInput(formData.measurement_end_date)}
          onChange={(e) =>
            setFormData({ ...formData, measurement_end_date: e.target.value })
          }
        />
        <Input
          label="측정일수"
          type="number"
          value={formData.measurement_days}
          onChange={(e) => setFormData({ ...formData, measurement_days: parseInt(e.target.value) || 0 })}
          placeholder="일수"
        />
        <Input
          label="측정 참여자"
          value={formData.measurer}
          placeholder="현재 측정대상사업장 참여자"
          disabled
          className="bg-surface-50"
        />
      </div>
    </div>
  );

  const renderManagerInfo = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        담당자 정보
      </h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="flex flex-col gap-1">
          <Input
            label="담당자 성명"
            value={formData.manager_name}
            onChange={(e) =>
              setFormData({ ...formData, manager_name: e.target.value })
            }
          />
          {previousContactInfo.manager_name && (
            <div className="px-1 text-[11px] text-text-400 font-medium truncate" title={`전회: ${previousContactInfo.manager_name}`}>
              전회: {previousContactInfo.manager_name}
            </div>
          )}
        </div>
        <Input
          label="담당자 직위"
          value={formData.manager_position}
          onChange={(e) =>
            setFormData({ ...formData, manager_position: e.target.value })
          }
        />
        <div className="flex flex-col gap-1">
          <Input
            label="담당자 휴대폰"
            value={formData.manager_mobile}
            onChange={(e) =>
              setFormData({ ...formData, manager_mobile: e.target.value })
            }
          />
          {previousContactInfo.manager_mobile && (
            <div className="px-1 text-[11px] text-text-400 font-medium truncate" title={`전회: ${previousContactInfo.manager_mobile}`}>
              전회: {previousContactInfo.manager_mobile}
            </div>
          )}
        </div>
        <div className="flex flex-col gap-1">
          <Input
            label="담당자 e-mail"
            type="text"
            value={formData.manager_email}
            onChange={(e) =>
              setFormData({ ...formData, manager_email: e.target.value })
            }
            className="email-mono-font"
          />
          {previousContactInfo.manager_email && (
            <div className="px-1 text-[11px] text-text-400 font-medium truncate email-mono-font" title={`전회: ${previousContactInfo.manager_email}`}>
              전회: {previousContactInfo.manager_email}
            </div>
          )}
        </div>
      </div>
    </div>
  );

  const renderSurveyInfo = () => {
    if (preliminaryDisplay) {
      const fields = [
        ["예비조사일", preliminaryDisplay.preliminarySurveyDate || "-"],
        ["예비조사자", preliminaryDisplay.preliminarySurveyors],
        ["측정자(공시료)", formatMeasurementPublicSampleAssignee(preliminaryDisplay)],
        ["측정 참여자", preliminaryDisplay.measurementParticipants],
        ["보고서 담당", preliminaryDisplay.reportWriter],
      ];

      return (
        <div className="bg-blue-50 rounded-lg p-5 border border-blue-200">
          <div className="mb-4 pb-2 border-b border-blue-100">
            <h3 className="text-lg font-bold text-blue-900">예비조사 정보 (참고용)</h3>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-5 gap-4">
            {fields.map(([label, value]) => (
              <div key={label}>
                <label className="block text-sm font-medium text-blue-700 mb-1">{label}</label>
                <div className="whitespace-pre-line p-2 bg-white rounded-md border border-blue-200 text-sm font-medium min-h-9 flex items-center shadow-sm">
                  {value || "-"}
                </div>
              </div>
            ))}
          </div>
        </div>
      );
    }

    if (!surveyInfo) return null;

    // surveyInfo가 배열인 경우(신규 로직)와 단일 객체인 경우(기존 로직) 모두 대응
    const surveys = Array.isArray(surveyInfo) ? surveyInfo : [surveyInfo];
    if (surveys.length === 0) return null;

    // 통합 데이터 계산
    const surveyors = new Set<string>();
    const actualMeasurers = new Set<string>();
    const reportWriters = new Set<string>();
    
    // 날짜별 공시료 코드 집계 (예: "4/21: B, 4/22: C")
    const codeByDate = surveys
      .filter(s => s.measurement_date && s.survey_code)
      .map(s => {
        // 측정일수가 1일이면 날짜 표시 생략 (사용자 요청)
        if (surveys.length === 1) {
          return s.survey_code;
        }
        const date = new Date(s.measurement_date);
        const dateStr = `${date.getMonth() + 1}/${date.getDate()}`;
        return `${dateStr}: ${s.survey_code}`;
      })
      .join(', ');

    surveys.forEach(s => {
      if (s.preliminary_surveyor) s.preliminary_surveyor.split(',').forEach((name: string) => surveyors.add(name.trim()));
      if (s.actual_measurer) s.actual_measurer.split(',').forEach((name: string) => actualMeasurers.add(name.trim()));
      if (s.report_writer) s.report_writer.split(',').forEach((name: string) => reportWriters.add(name.trim()));
    });

    return (
      <div className="bg-blue-50 rounded-lg p-5 border border-blue-200">
        <div className="flex items-center justify-between mb-4 pb-2 border-b border-blue-100">
          <h3 className="text-lg font-bold text-blue-900">
            예비조사 정보 (참고용)
          </h3>
          {surveys.length > 1 && (
            <span className="text-xs bg-blue-100 text-blue-700 px-2 py-1 rounded-full font-medium">
              집계됨 ({surveys.length}일)
            </span>
          )}
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
          <div>
            <label className="block text-sm font-medium text-blue-700 mb-1">예비조사자</label>
            <div className="p-2 bg-white rounded-md border border-blue-200 text-sm font-medium h-9 flex items-center shadow-sm">
              {Array.from(surveyors).join(', ') || "-"}
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-blue-700 mb-1">공시료 코드</label>
            <div className="p-2 bg-white rounded-md border border-blue-200 text-sm font-bold h-9 flex items-center shadow-sm">
              {codeByDate || surveys[0]?.survey_code || "-"}
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-blue-700 mb-1">실측정자</label>
            <div className="p-2 bg-white rounded-md border border-blue-200 text-sm font-medium h-9 flex items-center shadow-sm">
              {Array.from(actualMeasurers).join(', ') || "-"}
            </div>
          </div>
          <div>
            <label className="block text-sm font-medium text-blue-700 mb-1">보고서 담당</label>
            <div className="p-2 bg-white rounded-md border border-blue-200 text-sm font-medium h-9 flex items-center shadow-sm">
              {Array.from(reportWriters).join(', ') || "-"}
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderSpecialNotes = () => (
    <div className="bg-surface-50 rounded-lg p-5 border border-surface-200">
      <h3 className="text-lg font-bold text-text-900 mb-4 pb-2 border-b-2 border-primary-500">
        특이사항
      </h3>
      <Textarea
        label="특이사항"
        value={formData.special_notes}
        onChange={(e) =>
          setFormData({ ...formData, special_notes: e.target.value })
        }
        rows={4}
      />
    </div>
  );

  return (
    <form id="journal-edit-form" onSubmit={handleSubmit} className="space-y-6">
      {!isAdmin && isCompleted && (
        <div className="mb-4">
          <span className="text-sm text-yellow-600 bg-yellow-50 px-3 py-1.5 rounded-md font-medium">
            완료된 항목 (일부 수정 가능)
          </span>
        </div>
      )}

        <div className="space-y-3">
          {error && <Alert variant="error">{error}</Alert>}
        </div>


      {
        mode === 'journal' ? (
          <>
            {renderBasicInfo()}
            {renderBusinessInfo()}
            {renderMeasurementInfo()}
            {renderSurveyInfo()}
            {renderManagerInfo()}
            {renderK2BInfo()}
            {renderFeeInfo()}
            {renderDepositInfo()}
            {renderSpecialNotes()}
          </>
        ) : (
          <>
            {renderBusinessInfo()}
            {renderDepositInfo()}
            {renderFeeInfo()}
            {renderK2BInfo()}
            {renderBasicInfo()}
            {renderMeasurementInfo()}
            {renderSurveyInfo()}
            {renderManagerInfo()}
            {renderSpecialNotes()}
          </>
        )
      }
      {/* 인쇄 미리보기 포탈 (조건부 렌더링) */}
    </form >
  );
};

// 날짜 값을 YY-MM-DD 형식으로 변환하는 도우미 함수
const formatToYYMMDD = (dateStr: string | null | undefined): string => {
  if (!dateStr) return "";
  const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (match) {
    return `${match[1].slice(2)}-${match[2]}-${match[3]}`;
  }
  return dateStr;
};

// 대전/천안 공업사 추천 발행일 계산 함수 (워킹데이 기준 측정일 + 1일)
const getRecommendedInvoiceDate = (startDateStr: string | null | undefined): string => {
  if (!startDateStr) return "";
  try {
    const startDate = new Date(startDateStr);
    const nextDate = new Date(startDate);
    nextDate.setDate(startDate.getDate() + 1);

    const day = nextDate.getDay(); // 0: 일, 6: 토
    if (day === 6) { // 토요일 -> 월요일 (2일 추가)
      nextDate.setDate(nextDate.getDate() + 2);
    } else if (day === 0) { // 일요일 -> 월요일 (1일 추가)
      nextDate.setDate(nextDate.getDate() + 1);
    }

    return nextDate.toISOString().split("T")[0];
  } catch (e) {
    console.error("[getRecommendedInvoiceDate] 에러:", e);
    return "";
  }
};

