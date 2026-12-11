"use client";

import { useState } from "react";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { Select } from "@/components/ui/Select";
import {
  CARRYOVER_PERIODS,
  isCarryoverPeriod,
  isValidCarryoverDestination,
  nextCarryoverSemester,
  type CarryoverResult,
  type CarryoverSemester,
  type CarryoverTarget,
} from "@/lib/business/target-carryover";

export type CarryoverSelection = CarryoverTarget & { business_name: string };

export function CarryoverSemesterDisplay({ sourceYear, sourcePeriod, year, period }: {
  sourceYear: number;
  sourcePeriod: string;
  year: string | number;
  period: string;
}) {
  return (
    <span className="whitespace-nowrap">
      {sourceYear}년 {sourcePeriod} → <strong className="font-bold text-red-700">{year || "—"}년 {period}</strong>
    </span>
  );
}

type DisplayResult = Omit<CarryoverResult, "result"> & { result: CarryoverResult["result"] | "unverified" };
type ResultView = { stage: "preview" | "complete"; results: DisplayResult[] };

export function TargetBusinessCarryover({ rows, onFinished, onClose, onDestination }: {
  rows: CarryoverSelection[];
  onFinished: () => void;
  onClose: () => void;
  onDestination: (destination: CarryoverSemester) => void;
}) {
  const source = rows[0];
  const [defaultDestination] = useState(() => nextCarryoverSemester(source));
  const [year, setYear] = useState(String(defaultDestination.year));
  const [period, setPeriod] = useState(defaultDestination.period);
  const [view, setView] = useState<ResultView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const destination = { year: Number(year), period };
  const valid = isValidCarryoverDestination(destination, source);
  const completed = view?.stage === "complete";
  const labels = { eligible: "가능", carried: "성공", excluded: "제외", failed: "실패", unverified: "미확인" };
  const count = (status: DisplayResult["result"]) => view?.results.filter(row => row.result === status).length ?? 0;
  const resultsById = new Map(view?.results.map(result => [result.target_id, result]));

  async function request(mode: "preview" | "apply") {
    if (!valid || busy || (mode === "apply" && view?.stage !== "preview")) return;
    const applicable = mode === "preview" ? rows : rows.filter(row => resultsById.get(row.id)?.result === "eligible");
    const results: DisplayResult[] = mode === "preview" ? [] : (view?.results ?? []).filter(row => row.result !== "eligible");
    setBusy(true);
    setError("");
    try {
      for (let start = 0; start < applicable.length; start += 100) {
        const chunk = applicable.slice(start, start + 100);
        try {
          const response = await fetch("/api/businesses/carryover", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              mode, ...destination,
              targets: chunk.map(({ id, code, year, period }) => ({ id, code, year, period })),
            }),
          });
          const payload = await response.json();
          if (!response.ok || !Array.isArray(payload.results) || payload.results.length !== chunk.length) {
            throw new Error(payload.error || "서버에서 이월 결과를 받지 못했습니다.");
          }
          results.push(...payload.results);
        } catch (issue) {
          const message = issue instanceof Error ? issue.message : "이월 처리 오류";
          if (mode === "preview") throw issue;
          results.push(...chunk.map(row => ({
            target_id: row.id,
            result: "unverified" as const,
            reason: message + " 목록에서 실제 반영 여부를 확인해 주세요.",
          })));
        }
      }
      setView({ stage: mode === "preview" ? "preview" : "complete", results });
      if (mode === "apply") onFinished();
    } catch (issue) {
      setView(null);
      setError(issue instanceof Error ? issue.message : "이월 가능 여부를 확인할 수 없습니다.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal isOpen onClose={() => { if (!busy) onClose(); }} showCloseButton={!busy}
      title={rows.length === 1 ? "사업장 이월" : "사업장 일괄 이월"} size="lg">
      <div className="space-y-4 p-5">
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm font-medium">
            <span className="block">목적 년도</span>
            <Input className="w-28" type="number" min={defaultDestination.year} max={9999}
              value={year} disabled={busy || completed}
              onChange={event => { setYear(event.target.value); setView(null); setError(""); }} />
          </label>
          <label className="space-y-1 text-sm font-medium">
            <span className="block">목적 주기</span>
            <Select options={CARRYOVER_PERIODS.map(value => ({ value, label: value }))}
              value={period} disabled={busy || completed}
              onChange={event => {
                if (isCarryoverPeriod(event.target.value)) setPeriod(event.target.value);
                setView(null);
                setError("");
              }} />
          </label>
          <p className="pb-2 text-sm" aria-live="polite">
            <CarryoverSemesterDisplay sourceYear={source.year} sourcePeriod={source.period} year={year} period={period} />
          </p>
        </div>
        {!valid && <p className="text-sm text-red-700">현재 반기와 원본 반기보다 이후인 주기를 선택해 주세요.</p>}
        {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
        <p aria-live="polite" className="text-sm font-medium">
          선택 {rows.length}건
          {view?.stage === "preview" && ` · 가능 ${count("eligible")}건 · 제외 ${count("excluded")}건`}
          {completed && ` · 성공 ${count("carried")}건 · 제외 ${count("excluded")}건 · 실패 ${count("failed")}건`}
          {view?.stage === "preview" && count("failed") > 0 && " · 확인 실패 " + count("failed") + "건"}
          {completed && count("unverified") > 0 && " · 미확인 " + count("unverified") + "건"}
        </p>
        <div className="max-h-72 overflow-auto rounded border border-slate-200">
          <table className="w-full text-left text-sm">
            <thead className="sticky top-0 bg-slate-50">
              <tr><th scope="col" className="p-2">사업장</th><th scope="col" className="p-2">결과</th></tr>
            </thead>
            <tbody>
              {rows.map(row => {
                const result = resultsById.get(row.id);
                return (
                  <tr key={row.id} className="border-t border-slate-100">
                    <td className="p-2">{row.business_name} <span className="text-slate-500">({row.code})</span></td>
                    <td className="p-2">{result ? [labels[result.result], result.reason].filter(Boolean).join(" · ") : "확인 전"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="flex justify-end gap-2">
          {completed && count("carried") > 0 && <Button variant="secondary"
            onClick={() => onDestination(destination)}>목적 주기 보기</Button>}
          <Button variant="secondary" disabled={busy} onClick={onClose}>{completed ? "닫기" : "취소"}</Button>
          {!completed && (view?.stage === "preview"
            ? <Button disabled={busy || !count("eligible")} onClick={() => void request("apply")}>이월 확정 ({count("eligible")})</Button>
            : <Button disabled={busy || !valid} onClick={() => void request("preview")}>{busy ? "확인 중" : "가능 여부 확인"}</Button>)}
        </div>
      </div>
    </Modal>
  );
}
