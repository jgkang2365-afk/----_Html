import assert from "node:assert/strict";
import test from "node:test";
import { canRequestNationalSupportLookup, getNationalSupportDisplayStatus } from "../lib/national-support/eligibility";
import { normalizeBusinessStatus } from "../lib/utils/sync-helper";
import { isValidCarryoverDestination, nextCarryoverSemester } from "../lib/business/target-carryover";

test("이월 목적 주기는 한국 시간의 현재 주기와 원본 주기 모두보다 늦어야 한다", () => {
  const startOfSecondHalf = new Date("2026-06-30T15:00:00Z");
  const previous = { year: 2026, period: "상반기" };
  assert.deepEqual(nextCarryoverSemester(previous, startOfSecondHalf), { year: 2027, period: "상반기" });
  assert.equal(isValidCarryoverDestination({ year: 2026, period: "하반기" }, previous, startOfSecondHalf), false);
  assert.equal(isValidCarryoverDestination({ year: 2027, period: "상반기" }, previous, startOfSecondHalf), true);
  assert.equal(isValidCarryoverDestination({ year: 2027, period: "상반기" }, { year: 2027, period: "하반기" }, startOfSecondHalf), false);
  assert.equal(isValidCarryoverDestination({ year: 2027, period: "상반기" }, { year: 2026, period: "상반기(수시)" }, startOfSecondHalf), false);
});

test("미래 원본에서 바로 다음 반기를 기본값으로 선택한다", () => {
  const now = new Date("2026-12-10T23:00:00Z");
  assert.deepEqual(nextCarryoverSemester({ year: 2027, period: "상반기" }, now), { year: 2027, period: "하반기" });
  assert.deepEqual(nextCarryoverSemester({ year: 2027, period: "하반기" }, now), { year: 2028, period: "상반기" });
});

test("이월 원본은 실시여부 및 건강디딤돌 조회에서 미실시 대상과 구분한다", () => {
  const source = { is_registered: "이월", period: "하반기", national_support_has_lookup_information: true };
  assert.equal(normalizeBusinessStatus(source.is_registered), "이월");
  assert.equal(canRequestNationalSupportLookup(source), false);
  assert.equal(getNationalSupportDisplayStatus(source), "이월 · 제외");
  assert.equal(canRequestNationalSupportLookup({ ...source, is_registered: "미실시" }), true);
});
