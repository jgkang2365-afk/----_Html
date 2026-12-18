import { createHmac, timingSafeEqual } from "node:crypto";

type TokenPurpose = "login" | "row" | "preview";

function sign(purpose: TokenPurpose, body: string) {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new Error("노동관서 엑셀 기능의 서버 설정을 확인해 주세요.");
  return createHmac("sha256", secret).update(`labor-office-excel:v1:${purpose}:${body}`).digest();
}

export function signLaborOfficeToken(purpose: TokenPurpose, value: unknown) {
  const body = Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${body}.${sign(purpose, body).toString("base64url")}`;
}

export function readLaborOfficeToken<T>(purpose: TokenPurpose, token: string): T | null {
  const [body, signature, extra] = token.split(".");
  if (!body || !signature || extra !== undefined) return null;
  const actual = Buffer.from(signature, "base64url");
  const expected = sign(purpose, body);
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return null;
  return JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T;
}
