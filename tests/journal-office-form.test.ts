import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { resolveLaborOfficeAddressFromDirectory } from "../lib/labor-offices/address-resolver";
import { fullNameToShortName } from "../lib/utils/jurisdiction-matcher";

const daejeon = "대전광역시 동구 대전로 277-12 (대성동)";
const gwangju = "광주광역시 동구";
const offices = ["대전", "광주"].map(city => ({
  office_code: city,
  current_official_name: city + "지방고용노동청",
  current_short_name: city + "지방고용노동청",
  jurisdiction_reference: city === "대전"
    ? "대전광역시, 세종시, 충청남도 금산군, 공주시, 논산시, 계룡시"
    : "전남광주통합특별시 광산구, 남구, 동구, 북구, 서구, 나주시, 담양군, 영광군, 장성군, 함평군, 화순군, 구례군, 곡성군",
}));
const aliases = offices.map(office => ({
  office_code: office.office_code,
  business_office_name: office.current_official_name,
  document_office_name: office.current_official_name,
}));

function autoFill(address: string) {
  const result = resolveLaborOfficeAddressFromDirectory(address, { offices, aliases });
  return Response.json({
    status: result.status,
    office_jurisdiction: result.officeJurisdictionPersistence,
    office_jurisdiction_display: result.officeJurisdictionDisplay,
    designated_office: result.designatedOffice,
  });
}

test("매출·일지 수정 폼은 최종 주소의 약칭과 저장값을 함께 갱신하고 지정지청의 출처를 구분한다", async t => {
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/" });
  const original = { window: globalThis.window, document: globalThis.document, alert: globalThis.alert };
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, alert: () => {}, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = require("react-dom/client") as typeof import("react-dom/client");
  const { AppRouterContext } = require("next/dist/shared/lib/app-router-context.shared-runtime");
  const { JournalEditForm } = require("../components/features/JournalEditForm") as typeof import("../components/features/JournalEditForm");
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    Object.assign(globalThis, original);
    Reflect.deleteProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT");
  });
  t.mock.method(console, "log", () => {});
  const saved: Record<string, string>[] = [];
  let reference = Promise.resolve(daejeon);
  let releaseQuota!: () => void;
  let firstQuota = true;
  let resolveOffice = async (address: string) => autoFill(address);
  t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
    if (url === "/api/auth/user") return Response.json({ user: { role: "사용자" } });
    if (url.startsWith("/api/journal/previous-data?")) {
      return Response.json({ referenceData: { source_type: "exact", address: await reference } });
    }
    if (url === "/api/journal/auto-fill") return resolveOffice(JSON.parse(String(options?.body)).address);
    if (url.startsWith("/api/admin/quotas?")) {
      if (firstQuota) {
        firstQuota = false;
        await new Promise<void>(resolve => { releaseQuota = resolve; });
      }
      return Response.json({ data: [
        { period: "상반기", office_name: "천안", quota: 111 },
        { period: "상반기", office_name: "대전", quota: 222 },
      ] });
    }
    if (options?.method === "PUT") {
      saved.push(JSON.parse(String(options.body)));
      return Response.json({ id: 1 });
    }
    return Response.json({});
  });

  const initial = {
    id: 1, code: "TEST", measurement_year: 2026, measurement_period: "상반기",
    business_name: "시험 사업장", total_employees: 6, completion_status: "미완료",
    measurement_start_date: null, measurement_end_date: null, measurement_days: null, measurer: null,
    address: gwangju, office_jurisdiction: "광주", office_jurisdiction_display: "광주",
    resolved_office_jurisdiction: "광주지방고용노동청", designated_office: "천안",
  };
  const open = async (entry: React.ComponentProps<typeof JournalEditForm>["entry"], mode: "sales" | "journal") => {
    await act(async () => root.render(React.createElement(AppRouterContext.Provider, { value: {} },
      React.createElement(JournalEditForm, { entry, mode, onClose() {}, onSuccess() {} }))));
  };
  function field(label: string) {
    const node = Array.from(document.querySelectorAll("label")).find(item => item.textContent === label);
    assert.ok(node?.control instanceof dom.window.HTMLElement, label);
    return node!.control as HTMLInputElement | HTMLSelectElement;
  }
  const submit = () => act(async () => {
    document.querySelector("form")!.dispatchEvent(new dom.window.Event("submit", { bubbles: true, cancelable: true }));
  });
  const editAddress = (address: string) => act(async () => {
    const input = field("주소");
    Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!.call(input, address);
    input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });

  await open(initial, "sales");
  assert.equal(field("주소").value, daejeon);
  assert.equal(field("소재지 관할청").value, "대전");
  assert.equal(field("지정지청 *").value, "천안", "저장된 지정지청은 자동 변경하지 않는다");
  await submit();
  assert.equal(saved[0].address, daejeon);
  assert.equal(saved[0].office_jurisdiction, "대전지방고용노동청");
  assert.equal(saved[0].designated_office, "천안");
  assert.ok(!("office_jurisdiction_display" in saved[0]));

  const stored = fullNameToShortName(saved[0].office_jurisdiction);
  assert.equal(stored, "대전");
  await open({ ...initial, address: saved[0].address, office_jurisdiction: stored,
    resolved_office_jurisdiction: saved[0].office_jurisdiction, office_jurisdiction_display: "대전" }, "sales");
  assert.equal(field("소재지 관할청").value, "대전");
  assert.equal(field("지정지청 *").value, "천안");

  await open({ ...initial, id: 2, designated_office_is_derived: true }, "journal");
  assert.equal(field("소재지 관할청").value, "대전");
  assert.equal(field("지정지청 *").value, "대전");
  await act(async () => releaseQuota());
  assert.match(document.body.textContent || "", /\/ 222/);

  let releaseReference!: (address: string) => void;
  reference = new Promise(resolve => { releaseReference = resolve; });
  await open({ ...initial, id: 3, address: daejeon, resolved_office_jurisdiction: undefined,
    office_jurisdiction_display: null }, "journal");
  assert.equal(field("소재지 관할청").value, "대전", "상세 조회에 저장된 옛 약칭이 남지 않는다");
  await act(async () => {
    const select = field("지정지청 *");
    select.value = "평택";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  await act(async () => releaseReference(gwangju));
  assert.equal(field("소재지 관할청").value, "광주");
  assert.equal(field("지정지청 *").value, "평택", "직접 선택한 지정지청을 유지한다");

  reference = new Promise(resolve => { releaseReference = resolve; });
  await open({ ...initial, id: 4, address: "광주광역시 서구" }, "sales");
  let releaseOffice!: (response: Response) => void;
  resolveOffice = address => address === gwangju
    ? new Promise(resolve => { releaseOffice = resolve; })
    : Promise.resolve(autoFill(address));
  await editAddress(gwangju);
  assert.equal(field("소재지 관할청").value, "판정 중...");
  await submit();
  assert.equal(saved.length, 1);
  await editAddress(daejeon);
  await act(async () => { releaseReference("광주광역시 북구"); releaseOffice(autoFill(gwangju)); });
  assert.equal(field("주소").value, daejeon);
  assert.equal(field("소재지 관할청").value, "대전");
  assert.equal(field("지정지청 *").value, "대전");
  await editAddress("판정할 수 없는 주소");
  assert.equal(field("소재지 관할청").value, "판정 필요");
  assert.equal(field("지정지청 *").value, "");
  resolveOffice = async () => Response.json({}, { status: 500 });
  t.mock.method(console, "error", () => {});
  await editAddress(daejeon);
  assert.equal(field("소재지 관할청").value, "판정 실패");
  assert.equal(field("지정지청 *").value, "");
  await submit();
  assert.equal(saved.length, 1);
});
