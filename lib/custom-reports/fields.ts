import type { PreliminarySurveyDisplayModel } from "@/lib/preliminary-survey-v2/display-model";

export interface ColumnConfig {
  key: string;
  label: string;
  visible: boolean;
}

interface ReportField {
  key: string;
  label: string;
  type: "string" | "number" | "date";
  visible?: boolean;
  currency?: boolean;
}

// 필터와 출력은 같은 목록을 사용한다. DB의 내부 키나 객체를 자동 노출하지 않는다.
export const REPORT_FIELDS: readonly ReportField[] = [
  { key: "code", label: "사업장코드", type: "string", visible: true },
  { key: "business_name", label: "사업장명", type: "string", visible: true },
  { key: "measurement_year", label: "측정년도", type: "number", visible: true },
  { key: "measurement_period", label: "측정주기", type: "string", visible: true },
  { key: "designated_office", label: "지정지청", type: "string", visible: true },
  { key: "designated_office_report_status", label: "지정기관선정신고서", type: "string" },
  { key: "office_jurisdiction", label: "관할지청", type: "string", visible: true },
  { key: "national_support_status", label: "국고지원여부", type: "string", visible: true },
  { key: "measurement_fee_business", label: "사업장부담금(자부담)", type: "number", currency: true, visible: true },
  { key: "measurement_fee_national", label: "국고지원금", type: "number", currency: true, visible: true },
  { key: "measurement_fee_total", label: "총 측정비", type: "number", currency: true, visible: true },
  { key: "document_number", label: "공문연번", type: "string" },
  { key: "sequence_number", label: "연번", type: "string" },
  { key: "five_plus_sequence", label: "5인 이상 연번", type: "string" },
  { key: "business_number", label: "사업자번호", type: "string" },
  { key: "industrial_accident_number", label: "산재관리번호", type: "string" },
  { key: "commencement_number", label: "개시번호", type: "string" },
  { key: "business_category", label: "업종 분류", type: "string" },
  { key: "total_employees", label: "총인원", type: "number" },
  { key: "address", label: "주소", type: "string" },
  { key: "phone", label: "전화번호", type: "string" },
  { key: "fax", label: "FAX", type: "string" },
  { key: "representative_name", label: "대표자명", type: "string" },
  { key: "manager_name", label: "담당자명", type: "string" },
  { key: "manager_position", label: "담당자 직위", type: "string" },
  { key: "manager_mobile", label: "담당자휴대폰", type: "string" },
  { key: "manager_email", label: "담당자이메일", type: "string" },
  { key: "unpaid_manager_name", label: "미수담당자", type: "string" },
  { key: "unpaid_manager_mobile", label: "미수담당 연락처", type: "string" },
  { key: "preliminary_survey_date", label: "예비조사일", type: "date" },
  { key: "preliminary_survey_method", label: "예비조사 방식", type: "string" },
  { key: "preliminary_surveyor", label: "예비조사원", type: "string" },
  { key: "plan_manager", label: "계획담당자", type: "string" },
  { key: "public_sample_measurer", label: "측정자(공시료)", type: "string" },
  { key: "survey_code", label: "공시료 코드", type: "string" },
  { key: "actual_measurer", label: "실제측정자", type: "string" },
  { key: "report_writer", label: "보고서작성자", type: "string" },
  { key: "measurer", label: "측정자", type: "string" },
  { key: "target_measurement_date", label: "측정예정일", type: "date" },
  { key: "measurement_start_date", label: "측정시작일", type: "date" },
  { key: "measurement_end_date", label: "측정종료일", type: "date" },
  { key: "measurement_days", label: "측정일수", type: "number" },
  { key: "completion_status", label: "완료여부", type: "string" },
  { key: "k2b_send_date", label: "K2B전송일", type: "date" },
  { key: "k2b_sender", label: "K2B전송자", type: "string" },
  { key: "invoice_email", label: "계산서 메일", type: "string" },
  { key: "electronic_invoice_date", label: "계산서발행일", type: "date" },
  { key: "invoice_email_2", label: "계산서 메일2", type: "string" },
  { key: "electronic_invoice_date_2", label: "계산서발행일2", type: "date" },
  { key: "deposit_date_business", label: "입금일(사업장)", type: "date" },
  { key: "deposit_amount_business", label: "입금액(사업장)", type: "number", currency: true },
  { key: "deposit_date_business_2", label: "입금일2(사업장)", type: "date" },
  { key: "deposit_amount_business_2", label: "입금액2(사업장)", type: "number", currency: true },
  { key: "deposit_date_national", label: "입금일(국고)", type: "date" },
  { key: "deposit_amount_national", label: "입금액(국고)", type: "number", currency: true },
  { key: "deposit_total", label: "입금액(합계)", type: "number", currency: true },
  { key: "note", label: "측정일지 비고", type: "string" },
  { key: "special_notes", label: "특이사항", type: "string" },
];

export const fieldByKey = new Map(REPORT_FIELDS.map(field => [field.key, field]));

export function reportFieldSearchText(text: string) {
  return text.replace(/\s/g, "").toLowerCase();
}

export function reportColumns(saved: ColumnConfig[] = []): ColumnConfig[] {
  const columns: ColumnConfig[] = [];
  const seen = new Set<string>();
  for (const col of saved) {
    const field = fieldByKey.get(col.key);
    if (!field || seen.has(col.key)) continue;
    columns.push({ key: field.key, label: field.label, visible: col.visible });
    seen.add(col.key);
  }
  // 다른 템플릿에서 방금 선택한 열이 이전 템플릿에 섞이지 않도록 한다.
  for (const field of REPORT_FIELDS) {
    if (!seen.has(field.key)) {
      columns.push({ key: field.key, label: field.label, visible: !saved.length && !!field.visible });
    }
  }
  return columns;
}

// 다일 일지 한 행에서 첫날 배정만 출력하지 않도록 날짜별 담당자와 코드를 짝지어 표시한다.
export function customReportRow(row: Record<string, unknown> & { preliminary_display?: PreliminarySurveyDisplayModel }) {
  const daily = row.preliminary_display?.measurementPublicSampleAssignments;
  if (!daily?.length) return row;
  const byDate = (key: "assignee" | "publicSampleCode") => daily
    .filter(item => item[key] && item[key] !== "-")
    .map(item => `${item.measurementDate} ${item[key]}`)
    .join(", ") || null;
  return { ...row, public_sample_measurer: byDate("assignee"), survey_code: byDate("publicSampleCode") };
}
