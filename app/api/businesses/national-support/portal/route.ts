import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth/get-user";
import { createAdminClient } from "@/lib/supabase/admin";

const reasonLabels: Record<string, string> = {
  portal_restricted: "공단 접근 제한",
  site_unavailable: "공단 연결 또는 응답 오류 반복",
  local_failure: "로컬 워커 또는 브라우저 오류",
};

export async function GET() {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  if (user.role !== "관리자") return NextResponse.json({ error: "관리자 권한이 필요합니다." }, { status: 403 });
  const { data, error } = await createAdminClient().from("national_support_portal_gate")
    .select("paused_reason,resume_after,changed_at").single();
  if (error) return NextResponse.json({ error: "공단 접근 상태를 확인할 수 없습니다." }, { status: 500 });
  return NextResponse.json({
    paused: Boolean(data.paused_reason),
    reason: data.paused_reason ? reasonLabels[data.paused_reason] : null,
    resumeAfter: data.resume_after,
    changedAt: data.changed_at,
  });
}

export async function POST(request: Request) {
  const user = await getUser();
  if (!user) return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  if (user.role !== "관리자") return NextResponse.json({ error: "관리자 권한이 필요합니다." }, { status: 403 });
  const confirmation = await request.json().catch(() => null);
  if (confirmation?.confirm !== true) {
    return NextResponse.json({ error: "중단 원인을 확인한 뒤 재개를 선택해 주세요." }, { status: 400 });
  }
  const { data, error } = await createAdminClient()
    .rpc("resume_national_support_portal", { p_actor_id: Number(user.id) });
  if (error) return NextResponse.json({ error: "공단 접근 상태를 변경할 수 없습니다." }, { status: 500 });
  if (!data) return NextResponse.json({ error: "현재 제한 시간 또는 중단 상태를 다시 확인해 주세요." }, { status: 409 });
  return NextResponse.json({ success: true });
}
