import {
  resolveLaborOfficeAddressFromDirectory,
  type LaborOfficeDirectory,
  type LaborOfficeMasterRow,
  type LaborOfficeMatchStatus,
} from "./address-resolver";

export type LaborOfficeLookupRow = LaborOfficeMasterRow;

export interface LaborOfficeLookupResult {
  status: LaborOfficeMatchStatus;
  candidates: LaborOfficeLookupRow[];
}

function compact(value: unknown): string {
  return String(value ?? "").normalize("NFKC").replace(/\s+/g, "");
}

export function lookupLaborOffices(
  query: unknown,
  directory: LaborOfficeDirectory,
): LaborOfficeLookupResult {
  const input = String(query ?? "").trim();
  if (!input) return { status: "unmatched", candidates: [] };

  // 명칭 검색은 주소 판정과 분리한다. 주소의 마지막 구 이름으로 재검색하지 않는다.
  if (/(?:청|출장소|팀)$/.test(input)) {
    const name = compact(input);
    const aliasCodes = new Set(directory.aliases
      .filter(alias => alias.is_active !== false &&
        [alias.business_office_name, alias.document_office_name].some(value => compact(value) === name))
      .map(alias => alias.office_code));
    const offices = directory.offices.filter(office => office.is_active !== false && (
      aliasCodes.has(office.office_code) ||
      [office.current_official_name, office.current_short_name].some(value => compact(value) === name)
    ));
    if (offices.length === 1) return { status: "matched", candidates: offices };
    if (offices.length > 1) return { status: "ambiguous", candidates: [] };
  }

  const result = resolveLaborOfficeAddressFromDirectory(input, directory);
  if (result.status !== "matched") return { status: result.status, candidates: [] };
  const office = directory.offices.find(row => row.is_active !== false && row.office_code === result.officeCode);
  return office
    ? { status: "matched", candidates: [office] }
    : { status: "unmatched", candidates: [] };
}
