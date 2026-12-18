/**
 * 로그인 API
 * POST /api/auth/login
 * 쿠키 간섭 방지를 위해 SSR 클라이언트 대신 직접 Supabase JS 클라이언트 사용
 */

import { NextRequest, NextResponse } from "next/server";
import { verifyPassword } from "@/lib/utils/password";
import { setSessionCookie } from "@/lib/auth/session";
import { setAdminEditProof } from "@/lib/auth/admin-edit-proof";
import { setLaborOfficeExcelProof } from "@/lib/auth/labor-office-excel-proof";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    let { name, password, rememberMe } = body;
    name = typeof name === 'string' ? name.trim() : name;
    console.log(`[Login API] Login attempt for: '${name}' (password length: ${password?.length})`);

    if (!name || !password) {
      return NextResponse.json(
        { error: "이름과 비밀번호를 입력해주세요." },
        { status: 400 }
      );
    }

    const supabase = await createClient();

    // 사용자 조회
    const { data: user, error: userError } = await supabase
      .from("users")
      .select("id, name, role, password_hash, is_active")
      .eq("name", name)
      .single();

    console.log(`[Login API] DB query result - user: ${user ? user.name : 'null'}, error: ${userError ? userError.message : 'none'}`);

    if (userError || !user) {
      return NextResponse.json(
        { error: "이름 또는 비밀번호가 올바르지 않습니다." },
        { status: 401 }
      );
    }

    // 계정 활성 상태 체크
    if (user.is_active === false) {
      console.log(`[Login API] Login blocked for inactive user: ${name}`);
      return NextResponse.json(
        { error: "해당 사이트는 바이러스 감염으로 폭파되어 접속할 수 없습니다. 접속이 되면 바이러스에 감염된 것이니 보안을 검토하세요." },
        { status: 403 }
      );
    }

    if (!user.password_hash) {
      return NextResponse.json(
        { error: "비밀번호가 설정되지 않았습니다. 관리자에게 문의하세요." },
        { status: 401 }
      );
    }

    // 비밀번호 검증
    const isValid = await verifyPassword(password, user.password_hash);
    console.log(`[Login API] Password valid? ${isValid}`);

    if (!isValid) {
      return NextResponse.json(
        { error: "이름 또는 비밀번호가 올바르지 않습니다." },
        { status: 401 }
      );
    }

    // 세션 생성
    const response = NextResponse.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        role: user.role,
      },
    });

    // 세션 쿠키 설정
    setSessionCookie(response, {
      userId: user.id,
      name: user.name,
      role: user.role as "관리자" | "사용자",
    });
    setAdminEditProof(response, user.id, user.role);
    setLaborOfficeExcelProof(response, user.id);

    return response;
  } catch (error: any) {
    console.error("Login unexpected error:", error);
    return NextResponse.json(
      { 
        error: "로그인 중 오류가 발생했습니다.",
        details: error?.message || String(error)
      },
      { status: 500 }
    );
  }
}
