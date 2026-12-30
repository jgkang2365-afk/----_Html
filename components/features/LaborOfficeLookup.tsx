"use client";

import { useState } from "react";
import { Alert } from "@/components/ui/Alert";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { LoadingSpinner } from "@/components/ui/LoadingSpinner";
import { LaborOfficeExcel } from "@/components/features/LaborOfficeExcel";

interface ResultRow {
  officeCode: string;
  officeName: string;
  jurisdictionReference: string;
  phone: string;
  fax: string;
}

const CHILGOK_AREAS = [
  { label: "일반 지역", query: "경북 칠곡군" },
  { label: "석적읍 중리 구미국가산업단지", query: "경북 칠곡군 석적읍 중리 구미국가산업단지" },
];

export function LaborOfficeLookup() {
  const [draft, setDraft] = useState("");
  const [activeQuery, setActiveQuery] = useState("");
  const [status, setStatus] = useState<"matched" | "ambiguous" | "unmatched" | null>(null);
  const [rows, setRows] = useState<ResultRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const chilgokQuery = activeQuery.normalize("NFKC").replace(/[\s&]/g, "");
  const showAreaOptions = /^(?:경북|경상북도)?칠곡군?(?:석적읍(?:중리)?)?(?:구미국가산업단지)?$/.test(chilgokQuery);

  const search = async (query = draft.trim()) => {
    if (loading) return;
    setActiveQuery(query);
    setError(null); setRows([]); setStatus(null);
    if (!query) return;
    setLoading(true);
    try {
      const response = await fetch(`/api/preliminary-survey-v2/labor-offices?query=${encodeURIComponent(query)}`, { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "노동관서 조회 실패");
      setRows(result.results ?? []); setStatus(result.status);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "노동관서 조회 실패");
    } finally { setLoading(false); }
  };
  const reset = () => { setDraft(""); setActiveQuery(""); setRows([]); setStatus(null); setError(null); };

  return <div className="space-y-3">
    <LaborOfficeExcel onApplied={() => { if (activeQuery) void search(activeQuery); }} />
    <Card className="p-3"><div className="flex items-end gap-2">
      <label className="min-w-0 flex-1 text-xs font-medium text-text-700">행정구역 또는 도로명 주소<input aria-label="행정구역 또는 도로명 주소" value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); void search(); } }} className="mt-1 h-9 w-full rounded-md border border-surface-300 bg-white px-3 text-sm focus:border-primary-500 focus:outline-none focus:ring-1 focus:ring-primary-500" placeholder="대전 동구, 부산&amp;동구, 충남 아산시" /></label>
      <Button className="h-9 px-3 text-xs" onClick={() => void search()} disabled={loading}>검색</Button><Button variant="secondary" className="h-9 px-3 text-xs" onClick={reset} disabled={loading}>초기화</Button>
    </div>
      {showAreaOptions && <div role="group" aria-label="칠곡군 소재지 구분" className="mt-2 flex flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-text-700">칠곡군 소재지</span>
        {CHILGOK_AREAS.map(area => {
          const selected = chilgokQuery.endsWith("구미국가산업단지") === area.query.endsWith("구미국가산업단지");
          return <Button key={area.query} type="button" size="sm" aria-pressed={selected}
            variant={selected ? "primary" : "secondary"} disabled={loading}
            onClick={() => { setDraft(area.query); void search(area.query); }}>
            {area.label}
          </Button>;
        })}
      </div>}
    </Card>
    {error && <Alert variant="error">{error}</Alert>}
    {status === "ambiguous" && <Alert variant="warning">시·도와 시·군·구를 함께 입력해 주세요. 예를 들어 ‘동구’는 ‘대전 동구’ 또는 ‘부산 동구’로 검색하세요.</Alert>}
    <Card className="p-0">{loading ? <div className="flex h-32 items-center justify-center"><LoadingSpinner /></div> : <div className="max-h-[calc(100vh-250px)] overflow-auto">
      <table className="w-full table-fixed text-sm"><thead className="sticky top-0 z-20 bg-surface-50 text-left text-text-700 shadow-sm"><tr><th className="w-[30%] px-3 py-2 font-semibold">담당 노동관서</th><th className="w-[40%] px-3 py-2 font-semibold">관할 기준</th><th className="w-[15%] px-3 py-2 font-semibold">전화</th><th className="w-[15%] px-3 py-2 font-semibold">팩스</th></tr></thead>
      <tbody className="divide-y divide-surface-200">{rows.map((row) => <tr key={row.officeCode} className="hover:bg-primary-50/40"><td className="break-keep px-3 py-2 font-medium text-text-900" title={row.officeName}>{row.officeName}</td><td className="break-keep px-3 py-2" title={row.jurisdictionReference}>{row.jurisdictionReference}</td><td className="px-3 py-2">{row.phone}</td><td className="px-3 py-2">{row.fax}</td></tr>)}</tbody></table>
      {activeQuery && status === "unmatched" && <div className="p-10 text-center text-text-500">일치하는 노동관서를 찾지 못했습니다. 행정구역을 더 구체적으로 입력해 주세요.</div>}
      {!activeQuery && <div className="p-10 text-center text-text-500">시·도와 시·군·구, 도로명 주소 또는 관서명을 입력해 주세요.</div>}
    </div>}</Card>
  </div>;
}
