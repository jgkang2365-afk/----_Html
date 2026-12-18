import { createHash } from "node:crypto";
import * as XLSX from "xlsx";
import { readLaborOfficeToken, signLaborOfficeToken } from "./excel-signing";
import type { LaborOfficeAliasRow } from "./address-resolver";

export const LABOR_OFFICE_EXCEL_MAX_BYTES = 1024 * 1024;
const MAX_ROWS = 500;
const SHEET = "노동관서";
export const LABOR_OFFICE_EXCEL_FIELDS = [
  ["current_official_name", "공식 명칭"],
  ["current_short_name", "약칭"],
  ["jurisdiction_reference", "관할 기준"],
  ["phone", "전화"],
  ["fax", "팩스"],
  ["is_active", "상태"],
] as const;
const HEADERS = [...LABOR_OFFICE_EXCEL_FIELDS.map(([, label]) => label), "행 식별값"];

export interface OfficeFields {
  current_official_name: string | null;
  current_short_name: string | null;
  jurisdiction_reference: string | null;
  phone: string | null;
  fax: string | null;
  is_active: boolean;
}

export type OfficeRow = OfficeFields & { office_code: string };

export interface ExcelDirectory {
  date: string;
  offices: OfficeRow[];
  aliases: LaborOfficeAliasRow[];
  revision: string;
}

export interface OfficeChange {
  row: number;
  officeCode: string | null;
  before: OfficeFields | null;
  after: OfficeFields;
}

export interface AddressImpactExample {
  businessName: string;
  address: string;
  before: string;
  after: string;
}

export interface AddressImpact {
  checked: number;
  changed: number;
  ambiguous: number;
  unmatched: number;
  examples: AddressImpactExample[];
}

export interface ExcelPreview {
  changes: OfficeChange[];
  date: string;
  errors: string[];
  impact: AddressImpact | null;
  token: string | null;
}

interface RowToken {
  officeCode: string;
  fingerprint: string;
}

function clean(value: string | null) {
  return value?.trim() || null;
}

function officeFields(row: OfficeFields): OfficeFields {
  return {
    current_official_name: row.current_official_name,
    current_short_name: row.current_short_name,
    jurisdiction_reference: row.jurisdiction_reference,
    phone: row.phone,
    fax: row.fax,
    is_active: row.is_active,
  };
}

function fingerprint(row: OfficeFields) {
  return createHash("sha256").update(JSON.stringify(LABOR_OFFICE_EXCEL_FIELDS.map(([key]) => {
    const value = row[key];
    return typeof value === "string" ? clean(value) : value;
  }))).digest("hex");
}

export function createLaborOfficeWorkbook(offices: OfficeRow[]): Buffer {
  if (offices.length > MAX_ROWS) throw new LaborOfficeWorkbookError(`내려받을 관서가 엑셀 한도 ${MAX_ROWS}개를 초과했습니다.`);
  const rows = [...offices].sort((left, right) => (left.current_official_name ?? "").localeCompare(right.current_official_name ?? "", "ko"));
  const sheet = XLSX.utils.aoa_to_sheet([HEADERS, ...rows.map((office) => [
    ...LABOR_OFFICE_EXCEL_FIELDS.map(([key]) => key === "is_active" ? office.is_active ? "사용" : "사용 중지" : office[key] ?? ""),
    signLaborOfficeToken("row", { officeCode: office.office_code, fingerprint: fingerprint(office) }),
  ])]);
  // Keep numbers entered in the telephone and fax columns as text, including newly appended rows.
  for (let index = 1; index <= MAX_ROWS; index++) {
    for (const column of [3, 4]) {
      const cell = XLSX.utils.encode_cell({ r: index, c: column });
      sheet[cell] = { ...(sheet[cell] ?? { t: "s", v: "" }), z: "@" };
    }
  }
  sheet["!ref"] = `A1:G${MAX_ROWS + 1}`;
  sheet["!cols"] = [...[32, 18, 62, 21, 21, 12].map((wch) => ({ wch })), { wch: 24, hidden: true }];
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, SHEET);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx", cellStyles: true, compression: true });
}

export class LaborOfficeWorkbookError extends Error {}

export function compareLaborOfficeWorkbook(bytes: Buffer, offices: OfficeRow[]) {
  let sheet: XLSX.WorkSheet;
  try {
    if (bytes.length > LABOR_OFFICE_EXCEL_MAX_BYTES || bytes.readUInt32LE(0) !== 0x04034b50) throw new Error();
    const workbook = XLSX.read(bytes, { type: "buffer", sheets: SHEET, sheetRows: MAX_ROWS + 2 });
    sheet = workbook.Sheets[SHEET];
    if (!sheet?.["!ref"] || !HEADERS.every((header, index) => sheet[XLSX.utils.encode_cell({ r: 0, c: index })]?.v === header)) {
      throw new Error();
    }
  } catch {
    throw new LaborOfficeWorkbookError("노동관서 조회에서 내려받은 .xlsx 파일을 사용해 주세요.");
  }

  const range = XLSX.utils.decode_range(sheet["!ref"]!);
  if (range.e.r > MAX_ROWS) throw new LaborOfficeWorkbookError(`엑셀에는 최대 ${MAX_ROWS}개 관서를 입력할 수 있습니다.`);
  const byCode = new Map(offices.map((office) => [office.office_code, office]));
  const seen = new Set<string>();
  const errors: string[] = [];
  const changes: OfficeChange[] = [];

  for (let rowIndex = 1; rowIndex <= range.e.r; rowIndex++) {
    const row = rowIndex + 1;
    const cells = HEADERS.map((_, c) => sheet[XLSX.utils.encode_cell({ r: rowIndex, c })] as XLSX.CellObject | undefined);
    if (cells.some((cell) => cell?.f != null || cell?.F != null || cell?.t === "e")) {
      errors.push(`${row}행에 수식 또는 오류가 있습니다. 값으로 입력해 주세요.`);
      continue;
    }
    if (cells.some((cell, index) => cell?.v != null && typeof cell.v !== "string" && !(typeof cell.v === "number" && (index === 3 || index === 4)))) {
      errors.push(`${row}행에 지원하지 않는 셀 값이 있습니다. 텍스트로 입력해 주세요.`);
      continue;
    }
    const [official, short, jurisdiction, phone, fax, active, identifier] = cells.map((cell) => clean(cell?.v == null ? null : String(cell.w ?? cell.v)));
    if (!identifier && !official && !short && !jurisdiction && !phone && !fax && !active) continue;
    if (active !== "사용" && active !== "사용 중지" && (active !== null || identifier)) {
      errors.push(`${row}행 상태는 ‘사용’ 또는 ‘사용 중지’로 입력해 주세요.`);
      continue;
    }
    if ([official, short, phone, fax].some((value) => (value?.length ?? 0) > 200) || (jurisdiction?.length ?? 0) > 16_000) {
      errors.push(`${row}행에 너무 긴 입력값이 있습니다.`);
      continue;
    }

    const uploaded: OfficeFields = {
      current_official_name: official, current_short_name: short, jurisdiction_reference: jurisdiction,
      phone, fax, is_active: active !== "사용 중지",
    };
    const token = identifier ? readLaborOfficeToken<RowToken>("row", identifier) : null;
    if (identifier && (!token || seen.has(token.officeCode))) {
      errors.push(`${row}행의 관서 식별값이 유효하지 않거나 중복되었습니다. 새 관서는 엑셀의 빈 행에 추가해 주세요.`);
      continue;
    }
    if (token) seen.add(token.officeCode);
    if (token?.fingerprint === fingerprint(uploaded)) continue;

    const current = token ? byCode.get(token.officeCode) : null;
    if (token && (!current || fingerprint(current) !== token.fingerprint)) {
      errors.push(`${row}행의 기준 정보가 바뀌었습니다. 엑셀을 다시 내려받아 변경 내용을 옮겨 주세요.`);
      continue;
    }
    if ((!current || (uploaded.is_active && !current.is_active)) && (!official || !short || !jurisdiction)) {
      errors.push(`${row}행에 공식 명칭, 약칭, 관할 기준을 입력해 주세요.`);
      continue;
    }
    if (current && ((current.current_official_name && !official) ||
      (uploaded.is_active && ((current.jurisdiction_reference && !jurisdiction) || (current.current_short_name && !short))))) {
      errors.push(`${row}행의 공식 명칭, 약칭, 관할 기준을 확인해 주세요.`);
      continue;
    }

    const before = current ? officeFields(current) : null;
    const after = { ...uploaded };
    // Preserve the original DB value for cells that only differ in surrounding whitespace.
    if (before) {
      for (const [field] of LABOR_OFFICE_EXCEL_FIELDS) {
        if (field !== "is_active" && clean(before[field]) === after[field]) after[field] = before[field];
      }
    }
    changes.push({ row, officeCode: token?.officeCode ?? null, before, after });
  }

  const replacing = new Set(changes.map(({ officeCode }) => officeCode));
  const nameKey = (name: string | null) => name?.normalize("NFKC").replace(/\s/g, "").toLowerCase();
  const names = new Set(offices.filter((office) => !replacing.has(office.office_code)).map((office) => nameKey(office.current_official_name)));
  for (const change of changes) {
    if (change.before && nameKey(change.before.current_official_name) === nameKey(change.after.current_official_name)) {
      names.add(nameKey(change.after.current_official_name));
    }
  }
  for (const change of changes) {
    const key = nameKey(change.after.current_official_name);
    if (!key || (change.before && key === nameKey(change.before.current_official_name))) continue;
    if (names.has(key)) errors.push(`${change.row}행의 공식 명칭과 같은 관서가 있습니다. 기존 행을 수정해 주세요.`);
    names.add(key);
  }
  if (offices.length + changes.filter(({ before }) => !before).length > MAX_ROWS) {
    errors.push(`전체 관서는 최대 ${MAX_ROWS}개까지 등록할 수 있습니다.`);
  }
  return { changes, errors };
}

export function parseEffectiveDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null;
}
