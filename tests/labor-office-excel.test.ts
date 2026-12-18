import assert from "node:assert/strict";
import { test } from "node:test";
import * as XLSX from "xlsx";
import { compareLaborOfficeWorkbook, createLaborOfficeWorkbook, parseEffectiveDate, type OfficeRow } from "../lib/labor-offices/excel";
import { readLaborOfficeToken, signLaborOfficeToken } from "../lib/labor-offices/excel-signing";
import { previewLaborOfficeImpact } from "../lib/labor-offices/excel-impact";

process.env.SUPABASE_SERVICE_ROLE_KEY ||= "labor-office-excel-synthetic-test-key";

const cheonan: OfficeRow = {
  office_code: "test-cheonan", current_official_name: "천안고용노동지청", current_short_name: "천안지청",
  jurisdiction_reference: "충남 천안시, 충남 아산시", phone: "041-100-1000", fax: "041-100-1001", is_active: true,
};
const asan: OfficeRow = {
  office_code: "test-asan", current_official_name: "아산고용노동지청", current_short_name: "아산지청",
  jurisdiction_reference: "충남 아산시", phone: null, fax: null, is_active: true,
};

function edit(offices: OfficeRow[], editSheet: (sheet: XLSX.WorkSheet) => void): Buffer {
  const workbook = XLSX.read(createLaborOfficeWorkbook(offices), { type: "buffer", cellStyles: true });
  editSheet(workbook.Sheets["노동관서"]);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx", cellStyles: true });
}

test("내려받기는 관서 식별값을 숨기고 연락처 형식을 유지하며 변경 없이 다시 읽을 수 있다", () => {
  const bytes = edit([cheonan], (sheet) => {
    assert.equal(sheet["!cols"]?.[6].hidden, true);
    assert.equal(sheet.D2.v, "041-100-1000");
    assert.equal(sheet.D2.t, "s");
    assert.notEqual(sheet.G2.v, cheonan.office_code);
  });
  assert.deepEqual(compareLaborOfficeWorkbook(bytes, [cheonan]), { changes: [], errors: [] });
});

test("관서 이름 변경과 관할 이관을 같은 업로드에 담고 신규 관서는 적용 전까지 코드가 없다", () => {
  const bytes = edit([cheonan], (sheet) => {
    XLSX.utils.sheet_add_aoa(sheet, [["천안지방고용노동지청", "천안지청", "충남 천안시"]], { origin: "A2" });
    XLSX.utils.sheet_add_aoa(sheet, [[asan.current_official_name, asan.current_short_name, asan.jurisdiction_reference]], { origin: "A3" });
  });
  const { changes, errors } = compareLaborOfficeWorkbook(bytes, [cheonan]);
  assert.deepEqual(errors, []);
  assert.deepEqual(changes.map(({ officeCode, after }) => [officeCode, after.jurisdiction_reference]), [
    [cheonan.office_code, "충남 천안시"], [null, asan.jurisdiction_reference],
  ]);
  assert.equal(changes[0].after.current_official_name, "천안지방고용노동지청");
  assert.equal(changes[1].after.is_active, true);
});

test("편집한 행의 원본 변경, 중복되거나 조작된 식별값, 수식을 검출한다", () => {
  const stale = edit([cheonan], (sheet) => { sheet.D2 = { t: "s", v: "041-200-1000" }; });
  assert.match(compareLaborOfficeWorkbook(stale, [{ ...cheonan, fax: "041-300-1000" }]).errors[0], /기준 정보가 바뀌었습니다/);
  const invalid = edit([cheonan], (sheet) => {
    XLSX.utils.sheet_add_aoa(sheet, [[asan.current_official_name, asan.current_short_name, asan.jurisdiction_reference, "", "", "사용", sheet.G2.v]], { origin: "A3" });
    XLSX.utils.sheet_add_aoa(sheet, [["신규관서", "신규지청", "서울 광진구", "", "", "사용", "edited.invalid"]], { origin: "A4" });
    sheet.A5 = { t: "n", v: 2, f: "1+1" };
  });
  const result = compareLaborOfficeWorkbook(invalid, [cheonan]);
  assert.deepEqual(result.errors.map((error) => error.slice(0, 2)), ["3행", "4행", "5행"]);
  assert.deepEqual(result.changes, []);
});

test("사용 중지는 명시적으로 차등 적용하고 엑셀에서 빠진 관서는 변경 대상으로 잡지 않는다", () => {
  const bytes = edit([cheonan], (sheet) => { sheet.F2 = { t: "s", v: "사용 중지" }; });
  const result = compareLaborOfficeWorkbook(bytes, [cheonan, asan]);
  assert.deepEqual(result.errors, []);
  assert.equal(result.changes.length, 1);
  assert.equal(result.changes[0].officeCode, cheonan.office_code);
  assert.equal(result.changes[0].after.is_active, false);
});

test("미리보기가 신규 관서로 이관되는 주소를 기존 주소 판정기로 계산한다", async () => {
  const addresses = [
    { id: 1, address: "충청남도 아산시 배방읍", business_name: "이관 사업장" },
    { id: 2, address: "충청남도 천안시 동남구", business_name: "천안 사업장" },
  ];
  const select = {
    select: () => select, not: () => select, neq: () => select, order: () => select,
    range: async () => ({ data: addresses, error: null }),
  };
  const preview = await previewLaborOfficeImpact({ from: () => select } as never,
    { offices: [cheonan], aliases: [{ office_code: cheonan.office_code, business_office_name: cheonan.current_official_name, document_office_name: null }],
      date: "2026-12-18", revision: "test" }, [
      { row: 2, officeCode: cheonan.office_code, before: cheonan, after: { ...cheonan, jurisdiction_reference: "충남 천안시" } },
      { row: 3, officeCode: null, before: null, after: asan },
    ]);
  assert.equal(preview?.checked, 2);
  assert.equal(preview?.changed, 1);
  assert.deepEqual(preview?.examples.map(({ before, after }) => [before, after]), [[cheonan.current_official_name, asan.current_official_name]]);
});

test("엑셀 토큰은 용도를 구분하고 시행일은 실제 달력 날짜만 허용한다", () => {
  const token = signLaborOfficeToken("row", { officeCode: "test" });
  assert.deepEqual(readLaborOfficeToken("row", token), { officeCode: "test" });
  assert.equal(readLaborOfficeToken("preview", token), null);
  assert.equal(parseEffectiveDate("2027-02-29"), null);
  assert.equal(parseEffectiveDate("2028-02-29"), "2028-02-29");
});
