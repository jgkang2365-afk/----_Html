import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth/session";
import { hasLaborOfficeExcelProof } from "@/lib/auth/labor-office-excel-proof";
import { createClient } from "@/lib/supabase/server";
import {
  compareLaborOfficeWorkbook, createLaborOfficeWorkbook, LABOR_OFFICE_EXCEL_MAX_BYTES,
  LaborOfficeWorkbookError, parseEffectiveDate, type ExcelDirectory, type ExcelPreview, type OfficeChange,
} from "@/lib/labor-offices/excel";
import { previewLaborOfficeImpact } from "@/lib/labor-offices/excel-impact";
import { readLaborOfficeToken, signLaborOfficeToken } from "@/lib/labor-offices/excel-signing";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";
export const maxDuration = 60;

interface PreviewToken {
  userId: number;
  requestId: string;
  expiresAt: number;
  date: string;
  fileName: string;
  revision: string;
  changes: Pick<OfficeChange, "officeCode" | "after">[];
}

class ExcelRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

async function authenticate() {
  const session = await getSession();
  if (!session || !Number.isSafeInteger(session.userId) || !await hasLaborOfficeExcelProof(session.userId)) {
    throw new ExcelRequestError("엑셀 기능을 사용하려면 다시 로그인해 주세요.", 401);
  }
  const supabase = await createClient();
  const { data: user, error } = await supabase.from("users").select("id,is_active").eq("id", session.userId).maybeSingle();
  if (error) throw error;
  if (!user || user.is_active === false) throw new ExcelRequestError("사용 중인 계정으로 다시 로그인해 주세요.", 401);
  return { supabase, userId: session.userId };
}

async function loadState(supabase: Awaited<ReturnType<typeof createClient>>, date?: string) {
  const { data, error } = await supabase.rpc("labor_office_excel_state", date ? { p_date: date } : {});
  if (error) throw error;
  return data as ExcelDirectory;
}

function fail(error: unknown) {
  if (error instanceof ExcelRequestError) return NextResponse.json({ error: error.message }, { status: error.status });
  if (error instanceof LaborOfficeWorkbookError) return NextResponse.json({ error: error.message }, { status: 400 });
  console.error("[labor-offices/excel]", error);
  return NextResponse.json({ error: "노동관서 엑셀 처리에 실패했습니다. 잠시 후 다시 시도해 주세요." }, { status: 500 });
}

export async function GET() {
  try {
    const { supabase } = await authenticate();
    const state = await loadState(supabase);
    const file = createLaborOfficeWorkbook(state.offices);
    return new NextResponse(new Uint8Array(file), {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(`노동관서_${state.date}.xlsx`)}`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) { return fail(error); }
}

export async function POST(request: NextRequest) {
  try {
    const { supabase, userId } = await authenticate();
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.startsWith("application/json")) {
      const body = await request.json().catch(() => null);
      const preview = typeof body?.token === "string" ? readLaborOfficeToken<PreviewToken>("preview", body.token) : null;
      if (!preview || preview.userId !== userId || preview.expiresAt <= Date.now()) {
        throw new ExcelRequestError("미리보기가 만료되었습니다. 파일을 다시 미리보기 해 주세요.", 409);
      }

      const { data, error } = await supabase.rpc("apply_labor_office_excel", {
        p_request_id: preview.requestId, p_actor_user_id: userId, p_file_name: preview.fileName,
        p_effective_on: preview.date, p_revision: preview.revision, p_changes: preview.changes,
      });
      if (error?.code === "40001") {
        throw new ExcelRequestError("미리보기 이후 관서 정보가 바뀌었거나 이후 시행 예정인 변경이 있습니다. 파일과 시행일을 다시 확인해 주세요.", 409);
      }
      if (error?.code === "22023") throw new ExcelRequestError("시행일 또는 엑셀 내용이 유효하지 않습니다. 미리보기를 다시 실행해 주세요.", 409);
      if (error?.code === "42501") throw new ExcelRequestError("사용 중인 계정으로 다시 로그인해 주세요.", 401);
      if (error) throw error;
      return NextResponse.json(data);
    }

    if (!contentType.startsWith("multipart/form-data")) throw new ExcelRequestError(".xlsx 파일을 선택해 주세요.", 400);
    if (Number(request.headers.get("content-length")) > LABOR_OFFICE_EXCEL_MAX_BYTES + 16_384) {
      throw new ExcelRequestError("1MB 이하의 .xlsx 파일을 선택해 주세요.", 413);
    }
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!file || typeof file === "string" || !file.name.toLowerCase().endsWith(".xlsx") || file.size > LABOR_OFFICE_EXCEL_MAX_BYTES) {
      throw new ExcelRequestError("1MB 이하의 .xlsx 파일을 선택해 주세요.", 400);
    }
    const requestedDate = form?.get("effectiveOn");
    const date = typeof requestedDate === "string" && requestedDate ? parseEffectiveDate(requestedDate) : undefined;
    const today = new Intl.DateTimeFormat("sv-SE", { timeZone: "Asia/Seoul" }).format(new Date());
    if (date === null || (date && date < today)) throw new ExcelRequestError("시행일은 오늘 이후 날짜로 선택해 주세요.", 400);

    const state = await loadState(supabase, date);
    const { changes, errors } = compareLaborOfficeWorkbook(Buffer.from(await file.arrayBuffer()), state.offices);
    const canApply = changes.length > 0 && errors.length === 0;
    const impact = canApply ? await previewLaborOfficeImpact(supabase, state, changes) : null;
    const token = canApply ? signLaborOfficeToken("preview", {
      userId, requestId: randomUUID(), expiresAt: Date.now() + 30 * 60 * 1000,
      date: state.date, fileName: file.name.slice(0, 255), revision: state.revision,
      changes: changes.map(({ officeCode, after }) => ({ officeCode, after })),
    } satisfies PreviewToken) : null;

    return NextResponse.json({ changes, errors, impact, date: state.date, token } satisfies ExcelPreview);
  } catch (error) { return fail(error); }
}
