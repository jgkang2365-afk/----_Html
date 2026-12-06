import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { measurementDayFormsFrom } from "../lib/business/measurement-day-form";
import { formatMeasurementParticipantsForDisplay } from "../lib/preliminary-survey-v2/participant-display";
import {
  matchesMeasurementDateRange,
  measurementDatesInRange,
} from "../lib/preliminary-survey-v2/workbench-search";
import { stubModule } from "./preliminary-survey-test-stubs";

const h0102Dates = ["2026-09-14", "2026-09-15", "2026-09-16"];

test("H0102 다일 측정은 9/14·9/15·9/16 각각 목록에 포함되고 9/17에는 제외된다", () => {
  for (const date of h0102Dates) {
    assert.equal(matchesMeasurementDateRange(h0102Dates, date, date), true, date);
    assert.deepEqual(measurementDatesInRange(h0102Dates, "2026-09-14", date, date), [date]);
  }
  assert.equal(matchesMeasurementDateRange(h0102Dates, "2026-09-17", "2026-09-17"), false);
  assert.deepEqual(measurementDatesInRange(h0102Dates, "2026-09-14", "2026-09-17", "2026-09-17"), []);
});

test("주·월 범위는 plan row를 복제하지 않고 범위 안 실제 측정일을 정렬·중복 제거한다", () => {
  assert.equal(matchesMeasurementDateRange(h0102Dates, "2026-09-13", "2026-09-19"), true);
  assert.deepEqual(
    measurementDatesInRange(["2026-09-16", "2026-09-14", "2026-09-15", "2026-09-15"], "2026-09-14", "2026-09-01", "2026-09-30"),
    h0102Dates,
  );
});

test("daily_staff 날짜가 없으면 대표 measurement_date 한 건으로 fallback한다", () => {
  assert.equal(matchesMeasurementDateRange("2026-09-14", "2026-09-14", "2026-09-14"), true);
  assert.equal(matchesMeasurementDateRange("2026-09-14", "2026-09-15", "2026-09-15"), false);
  assert.deepEqual(measurementDatesInRange([], "2026-09-14", "2026-09-14", "2026-09-14"), ["2026-09-14"]);
});

test("목록은 한 사업장 행에 조회 범위의 날짜별 공시료·참여자·보고서 담당자를 구분해 표시한다", async (t) => {
  // Keep the producer connected to the date-specific sources behind the UI payload.
  const api = readFileSync("app/api/preliminary-survey-v2/workbench/route.ts", "utf8");
  assert.match(api, /const measurementDays = explicitMeasurementDates\(target\)\.map\(\(measurementDate\) =>/);
  assert.match(api, /const dayAssignment:[^=]+ = assignmentByTargetDate\.get\(\s*[^\r\n]+/);
  assert.match(api, /measurementAssigneeName: dayMeasurementAssigneeDisplay\.assignee/);
  assert.match(api, /publicSampleCode: dayMeasurementAssigneeDisplay\.publicSampleCode/);
  assert.match(api, /measurementParticipants: dayStaff\.measurementParticipants/);
  assert.match(api, /reportWriter: reportWriterForDate\(measurementDate\)/);
  assert.match(api, /measurementDates: measurementDays\.map\(\(day\) => day\.date\)/);
  assert.match(api, /measurementDays,/);
  assert.match(api, /reportWriter: reportWriterForDate\(String\(target\.measurement_date/);

  t.after(stubModule("../hooks/use-user", { useUser: () => ({ user: { role: "사용자" } }) }));
  const { PreliminarySurveyV2Plans, PRELIMINARY_SURVEY_LIST_FILTERS_STORAGE_KEY } =
    require("../components/features/PreliminarySurveyV2Plans") as typeof import("../components/features/PreliminarySurveyV2Plans");
  const { JSDOM } = require("jsdom");
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  const [first, second, third] = h0102Dates;
  const row = {
    targetId: 102, code: "H0102", businessName: "다일 시험 사업장", surveyors: [], status: "true_confirmed", locked: true,
    measurementDate: first, measurementDates: h0102Dates,
    mainMeasurer: "대표값", measurementAssigneeName: "대표값", publicSampleCode: "G",
    measurementParticipants: "대표 참여자", reportWriter: "대표 작성자",
    measurementDays: [
      { date: first, measurementAssigneeName: "공시료 첫날", publicSampleCode: "A",
        measurementParticipants: "참여자 첫날, 작성자 첫날", reportWriter: "작성자 첫날" },
      { date: second, measurementAssigneeName: "공시료 둘째 날", publicSampleCode: "BB",
        measurementParticipants: "참여자 둘째 날, 작성자 둘째 날", reportWriter: "작성자 둘째 날" },
      { date: third, measurementAssigneeName: null, publicSampleCode: null,
        measurementParticipants: "참여자 셋째 날", reportWriter: "작성자 셋째 날" },
    ],
  };
  for (const [name, value] of Object.entries({
    window: dom.window, document: dom.window.document, React, IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
    fetch: async (input: string) => {
      assert.equal(input, "/api/preliminary-survey-v2/workbench?year=2026");
      return Response.json({ rows: [row], users: [] });
    },
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
  }
  t.after(() => dom.window.close());

  const container = dom.window.document.getElementById("root") as HTMLElement;
  for (const measurementBaseDate of ["", second]) {
    dom.window.localStorage.setItem(PRELIMINARY_SURVEY_LIST_FILTERS_STORAGE_KEY,
      JSON.stringify({ year: 2026, measurementBaseDate }));
    const root = createRoot(container);
    try {
      await act(async () => root.render(React.createElement(PreliminarySurveyV2Plans, { mode: "list" })));
      const rows = container.querySelectorAll("tbody tr");
      assert.equal(rows.length, 1);
      const cells = rows[0].querySelectorAll("td");
      assert.match(cells[0].textContent ?? "", /H0102/);
      const codes = Array.from(cells[5].querySelectorAll("[data-public-sample-code]"), (badge) => badge.textContent);
      if (!measurementBaseDate) {
        assert.equal(cells[1].textContent, h0102Dates.join(" · "));
        assert.deepEqual(codes, ["A", "BB"]);
        assert.equal(cells[5].textContent, "09-14공시료 첫날(A)09-15공시료 둘째 날(BB)09-16-");
        assert.equal(cells[6].textContent, "작성자 첫날 · 참여자 첫날 · 작성자 둘째 날 · 참여자 둘째 날 · 참여자 셋째 날");
        assert.equal(cells[7].textContent, "작성자 첫날 · 작성자 둘째 날 · 작성자 셋째 날");
      } else {
        assert.equal(cells[1].textContent, second);
        assert.deepEqual(codes, ["BB"]);
        assert.equal(cells[5].textContent, "공시료 둘째 날(BB)");
        assert.equal(cells[6].textContent, "작성자 둘째 날 · 참여자 둘째 날");
        assert.equal(cells[7].textContent, "작성자 둘째 날");
      }
    } finally {
      await act(async () => root.unmount());
    }
  }
});

test("다일 측정은 해당 날짜의 보고서 담당자만 참여자 선두에 표시한다", () => {
  const days = measurementDayFormsFrom({
    measurementDate: "2026-10-13",
    measurerId: 99,
    collaborators: "한기문",
    dailyStaff: [
      { date: "2026-10-13", measurer_id: 13, collaborators: ["김민영", "이주형"] },
      { date: "2026-10-14", measurer_id: 15, collaborators: ["한기문", "김민영"] },
    ],
  });
  const names = new Map([[13, "이주형"], [15, "김민영"]]);
  assert.equal(formatMeasurementParticipantsForDisplay(days[0].collaborators, names.get(days[0].measurerId!)), "이주형 · 김민영");
  assert.equal(formatMeasurementParticipantsForDisplay(days[1].collaborators, names.get(days[1].measurerId!)), "김민영 · 한기문");
});
