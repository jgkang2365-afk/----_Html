import { DESIGNATED_OFFICE_OPTIONS } from "@/lib/constants/designated-offices";

import type { UnpaidContact } from "@/lib/journal/unpaid-contact";

export interface MeasurementRevenue extends UnpaidContact {
  id: number;
  code: string;
  measurement_year: number;
  measurement_period: string;
  business_name: string;
  designated_office: string;
  measurement_fee_total: number | null;
  measurement_fee_business: number | null;
  measurement_fee_national: number | null;
  deposit_total: number | null;
  deposit_date_business: string | null;
  deposit_amount_business: number | null;
  deposit_date_business_2: string | null;
  deposit_amount_business_2: number | null;
  deposit_date_national: string | null;
  deposit_amount_national: number | null;
  invoice_email: string | null;
  electronic_invoice_date: string | null;
  invoice_email_2: string | null;
  electronic_invoice_date_2: string | null;
  representative_name: string | null;
  business_number: string | null;
  invoice_business_name: string | null;
  invoice_business_number: string | null;
  k2b_send_date: string | null;
  k2b_status: string | null;
  is_email_sent: boolean;
  last_email_sent_at: string | null;
  industrial_accident_number: string | null;
  commencement_number: string | null;
  revenue_type?: string | null;
  manager_mobile?: string | null;
  manager_name?: string | null;
  manager_position?: string | null;
}

export interface OtherRevenue {
  id: number;
  item_name: string;
  invoice_date: string | null;
  supply_amount: number | null;
  vat_amount: number | null;
  total_amount: number;
  deposit_date: string | null;
  deposit_amount: number | null;
  notes: string | null;
  designated_office: string | null;
  revenue_year: number | null;
  revenue_period: string | null;
  representative_name?: string | null;
  source?: string;
}

export interface OfficeSummary {
  measurementRevenue: number;
  measurementVat: number;
  measurementTotal: number;
  measurementDeposit: number;
  measurementUnpaid: number;
  otherRevenue: number;
  otherVat: number;
  otherTotal: number;
  otherDeposit: number;
  otherUnpaid: number;
  totalRevenue: number;
  totalVat: number;
  totalAmount: number;
  totalDeposit: number;
  totalUnpaid: number;
}

export interface YearlySummary {
  firstHalf: OfficeSummary;
  secondHalf: OfficeSummary;
  total: OfficeSummary;
}

export interface SalesSummaryData {
  byOffice: Record<string, OfficeSummary>;
  byYear: Record<number, YearlySummary>;
}

export const OFFICE_OPTIONS = DESIGNATED_OFFICE_OPTIONS;
export const PERIOD_OPTIONS = [
  { value: "", label: "전체" },
  { value: "상반기", label: "상반기" },
  { value: "하반기", label: "하반기" },
];

/**
 * 국고지원금 정산 처리 상태 타입
 */
export type ProcessingStatus = 'idle' | 'loading' | 'success' | 'error';

/**
 * 국고지원금 정산 결과 상세 타입
 */
export interface ProcessingResult {
  status: ProcessingStatus;
  message?: string;
}

