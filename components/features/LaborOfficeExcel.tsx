"use client";

import { useRef, useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import type { ExcelPreview, OfficeFields } from "@/lib/labor-offices/excel";

const EXCEL_ENDPOINT = "/api/labor-offices/excel";
const FIELDS: [keyof OfficeFields, string][] = [
  ["current_official_name", "공식 명칭"], ["current_short_name", "약칭"], ["jurisdiction_reference", "관할 기준"],
  ["phone", "전화"], ["fax", "팩스"], ["is_active", "상태"],
];

function displayValue(value: OfficeFields[keyof OfficeFields] | undefined) {
  if (typeof value === "boolean") return value ? "사용" : "사용 중지";
  return value || "—";
}

export function LaborOfficeExcel({ onApplied }: { onApplied: () => void }) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [date, setDate] = useState("");
  const [preview, setPreview] = useState<ExcelPreview | null>(null);
  const [busy, setBusy] = useState<"download" | "preview" | "apply" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  async function download() {
    setError(null);
    setBusy("download");
    try {
      const response = await fetch(EXCEL_ENDPOINT, { cache: "no-store" });
      if (!response.ok) throw new Error((await response.json()).error || "엑셀 내려받기에 실패했습니다.");
      const fileName = response.headers.get("Content-Disposition")?.split("UTF-8''")[1];
      const url = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = url;
      link.download = fileName ? decodeURIComponent(fileName) : "노동관서.xlsx";
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "엑셀 내려받기에 실패했습니다.");
    } finally { setBusy(null); }
  }

  async function loadPreview() {
    if (!file) return;
    setBusy("preview");
    setError(null);
    setSuccess(null);
    setPreview(null);
    try {
      const form = new FormData();
      form.set("file", file);
      if (date) form.set("effectiveOn", date);
      const response = await fetch(EXCEL_ENDPOINT, { method: "POST", body: form });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "엑셀 미리보기에 실패했습니다.");
      setPreview(result);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "엑셀 미리보기에 실패했습니다.");
    } finally { setBusy(null); }
  }

  async function apply() {
    if (!preview?.token) return;
    setBusy("apply");
    setError(null);
    try {
      const response = await fetch(EXCEL_ENDPOINT, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token: preview.token }),
      });
      const result = await response.json();
      if (response.status === 409) setPreview(null);
      if (!response.ok) throw new Error(result.error || "노동관서 변경 적용에 실패했습니다.");
      setSuccess(`${result.effectiveOn} ${result.scheduled ? "시행 예약" : "적용"} 완료 · 신규 ${result.created}건 · 변경 ${result.updated}건`);
      setFile(null);
      setDate("");
      setPreview(null);
      onApplied();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "노동관서 변경 적용에 실패했습니다.");
    } finally { setBusy(null); }
  }

  return <div className="space-y-2">
    <div className="flex flex-wrap items-center gap-2">
      <Button variant="secondary" className="h-9" disabled={!!busy} onClick={() => void download()}>
        {busy === "download" ? "내려받는 중…" : "엑셀 내려받기"}
      </Button>
      <Button variant="secondary" className="h-9" disabled={!!busy} onClick={() => input.current?.click()}>엑셀 업로드</Button>
      <input ref={input} type="file" accept=".xlsx" className="hidden" onChange={(event) => {
        const selected = event.target.files?.[0];
        event.target.value = "";
        if (selected) { setFile(selected); setPreview(null); setError(null); setSuccess(null); }
      }} />
    </div>
    {error && <Alert variant="error">{error}</Alert>}
    {success && <Alert variant="success">{success}</Alert>}
    {file && <Card className="space-y-3 p-3" aria-busy={!!busy}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm" title={file.name}>{file.name}</span>
        <label className="flex items-center gap-2 text-sm">시행일
          <input type="date" disabled={!!busy} value={date} onChange={(event) => { setDate(event.target.value); setPreview(null); }}
            className="h-9 min-w-36 rounded-md border border-surface-300 bg-white px-2" />
        </label>
        <Button variant={preview?.token ? "secondary" : "primary"} className="h-9" disabled={!!busy} onClick={() => void loadPreview()}>
          {busy === "preview" ? "확인 중…" : "미리보기"}
        </Button>
        <Button variant="secondary" className="h-9" disabled={!!busy} onClick={() => { setFile(null); setDate(""); setPreview(null); setError(null); }}>닫기</Button>
      </div>
      {!preview && <p className="text-xs text-text-500">시행일을 비워 두면 오늘 적용합니다. 신규 관서는 빈 행에 추가하고, 폐지 관서는 상태를 ‘사용 중지’로 입력하세요.</p>}

      {preview?.errors.length ? <Alert variant="error" title={`엑셀 확인 필요 ${preview.errors.length}건`}>
        <ul className="max-h-44 list-disc overflow-y-auto pl-4">{preview.errors.map((message) => <li key={message}>{message}</li>)}</ul>
      </Alert> : null}
      {preview && !preview.changes.length && !preview.errors.length && <p className="text-sm text-text-700">엑셀에 적용할 변경이 없습니다.</p>}
      {preview && preview.changes.length > 0 && <>
        <h2 className="text-sm font-semibold">관서 변경 {preview.changes.length}건 · 시행일 {preview.date}</h2>
        <div className="max-h-64 overflow-y-auto rounded-md border border-surface-200">
          <table className="w-full table-fixed text-left text-sm">
            <thead className="sticky top-0 bg-surface-50 shadow-sm"><tr>
              <th className="w-16 px-2 py-2">엑셀 행</th><th className="w-1/4 px-2 py-2">노동관서</th><th className="px-2 py-2">변경 전 → 변경 후</th>
            </tr></thead>
            <tbody className="divide-y divide-surface-200">{preview.changes.map(({ row, before, after }) => <tr key={row} className="align-top">
              <td className="px-2 py-2">{row}</td>
              <td className="break-words px-2 py-2">{before?.current_official_name ?? after.current_official_name}<small className="block text-text-500">{before ? "변경" : "신규"}</small></td>
              <td className="break-words px-2 py-2">{FIELDS.filter(([field]) => before ? before[field] !== after[field] : after[field] !== null).map(([field, label]) =>
                <div key={field} className="whitespace-pre-wrap"><span className="font-medium">{label}</span>{" · "}{before ? `${displayValue(before[field])} → ` : ""}{displayValue(after[field])}</div>)}</td>
            </tr>)}</tbody>
          </table>
        </div>
        {preview.impact && <details open={preview.impact.ambiguous + preview.impact.unmatched > 0}>
          <summary className="cursor-pointer text-sm font-medium">
            측정대상 주소 {preview.impact.checked}건 확인 · 관서 변경 {preview.impact.changed}건 · 판정 불명확 {preview.impact.ambiguous}건 · 미일치 {preview.impact.unmatched}건
          </summary>
          {preview.impact.examples.length > 0 && <div className="mt-2 max-h-44 overflow-y-auto rounded-md border border-surface-200">
            <table className="w-full table-fixed text-left text-xs">
              <thead className="sticky top-0 bg-surface-50 shadow-sm"><tr><th className="w-1/2 px-2 py-2">사업장 · 주소</th><th className="px-2 py-2">변경 전 → 변경 후</th></tr></thead>
              <tbody className="divide-y divide-surface-200">{preview.impact.examples.map((impact, index) => <tr key={index}>
                <td className="break-words px-2 py-2">{impact.businessName} · {impact.address}</td><td className="break-words px-2 py-2">{impact.before} → {impact.after}</td>
              </tr>)}</tbody>
            </table>
          </div>}
          {preview.impact.changed + preview.impact.ambiguous + preview.impact.unmatched > preview.impact.examples.length && <p className="mt-1 text-xs text-text-500">영향받는 주소 중 최대 50건을 표시합니다.</p>}
        </details>}
        {preview.token && <div className="flex justify-end">
          <Button className="h-9" disabled={!!busy} onClick={() => void apply()}>{busy === "apply" ? "적용 중…" : "적용"}</Button>
        </div>}
      </>}
    </Card>}
  </div>;
}
