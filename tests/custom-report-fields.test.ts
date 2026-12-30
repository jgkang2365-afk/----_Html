import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { RESULT_SORT_FIELD_TYPES } from "../lib/custom-query/result-sort";
import { customReportRow, fieldByKey, REPORT_FIELDS, reportColumns } from "../lib/custom-reports/fields";
import { buildPreliminarySurveyDisplayModel } from "../lib/preliminary-survey-v2/display-model";

test("내맘대로 필터·출력 항목은 모두 요약 응답에 있으며 엑셀 헤더가 중복되지 않는다", () => {
  const summary = readFileSync("app/api/summary/route.ts", "utf8").split("journal_id: journal.id,")[1].split(/\r?\n      \};/)[0];
  const columns = reportColumns();
  assert.deepEqual(columns.map(c => c.key), REPORT_FIELDS.map(f => f.key));
  assert.equal(new Set(columns.map(c => c.label)).size, columns.length);
  for (const field of REPORT_FIELDS) {
    assert.equal(RESULT_SORT_FIELD_TYPES[field.key], field.type, field.key);
    assert.ok(summary.includes(`        ${field.key}:`), field.key);
  }
  assert.match(summary, /preliminary_survey_date: preliminaryDisplay\.preliminarySurveyDate/);
  assert.match(summary, /measurement_fee_total: journal\.measurement_fee_total/);
  for (const key of ["preliminary_survey_date", "measurement_end_date", "electronic_invoice_date_2", "deposit_date_national"]) {
    assert.equal(fieldByKey.get(key)?.type, "date");
  }
  assert.equal(fieldByKey.get("deposit_amount_business_2")?.currency, true);
  assert.equal(fieldByKey.get("unpaid_manager_mobile")?.type, "string");
});

test("이전 템플릿의 열 순서와 선택을 유지하고 추가 항목은 선택하지 않는다", () => {
  const saved = [
    { key: "manager_mobile", label: "담당자휴대폰", visible: true },
    { key: "code", label: "사업장코드", visible: false },
  ];
  const columns = reportColumns(saved);
  assert.deepEqual(columns.slice(0, 2), saved);
  assert.equal(columns.find(c => c.key === "preliminary_survey_date")?.visible, false);
  assert.deepEqual(columns.filter(c => c.visible), [saved[0]]);
  assert.equal(reportColumns().filter(c => c.visible).length, 10);
  assert.deepEqual(reportColumns(columns), columns);
});

test("다일 측정은 날짜별 공시료 담당자와 코드를 모두 표시하고 예비조사일이 없으면 비운다", () => {
  const display = buildPreliminarySurveyDisplayModel({
    v2: {
      preliminarySurveyDate: null,
      measurementPublicSampleAssignments: [
        { measurementDate: "2026-09-02", assignee: "담당나", publicSampleCode: "B" },
        { measurementDate: "2026-09-01", assignee: "담당가", publicSampleCode: "A" },
      ],
    },
  });
  const row = customReportRow({
    preliminary_display: display,
    preliminary_survey_date: display.preliminarySurveyDate,
    measurement_start_date: "2026-09-01",
  });
  assert.equal(row.preliminary_survey_date, null);
  assert.equal(row.public_sample_measurer, "2026-09-01 담당가, 2026-09-02 담당나");
  assert.equal(row.survey_code, "2026-09-01 A, 2026-09-02 B");
});
