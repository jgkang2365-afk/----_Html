import { cookies } from "next/headers";
import type { NextResponse } from "next/server";
import { readLaborOfficeToken, signLaborOfficeToken } from "@/lib/labor-offices/excel-signing";

const COOKIE = "labor_office_excel_proof";
const MAX_AGE = 7 * 24 * 60 * 60;

export function setLaborOfficeExcelProof(response: NextResponse, userId: number) {
  const token = signLaborOfficeToken("login", { userId, expiresAt: Date.now() + MAX_AGE * 1000 });
  response.cookies.set(COOKIE, token, {
    httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax",
    maxAge: MAX_AGE, path: "/api/labor-offices/excel",
  });
}

export function clearLaborOfficeExcelProof(response: NextResponse) {
  response.cookies.set(COOKIE, "", { maxAge: 0, path: "/api/labor-offices/excel" });
}

export async function hasLaborOfficeExcelProof(userId: number) {
  const token = (await cookies()).get(COOKIE)?.value ?? "";
  const proof = readLaborOfficeToken<{ userId: number; expiresAt: number }>("login", token);
  return proof?.userId === userId && proof.expiresAt > Date.now();
}
