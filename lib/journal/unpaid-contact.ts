export interface UnpaidContact {
  unpaid_manager_name?: string | null;
  unpaid_manager_mobile?: string | null;
}

// 미전송 필드는 기존 값을 유지하고, 명시적으로 비운 필드만 지운다.
export function parseUnpaidContact(body: Record<string, unknown>) {
  const fields: UnpaidContact = {};
  for (const key of ["unpaid_manager_name", "unpaid_manager_mobile"] as const) {
    const value = body[key];
    if (value === undefined) continue;
    const name = key === "unpaid_manager_name";
    const limit = name ? 100 : 20;
    if (value !== null && (typeof value !== "string" || value.trim().length > limit)) {
      return { error: `${name ? "미수담당자" : "미수담당 연락처"}는 ${limit}자 이내로 입력해 주세요.` };
    }
    fields[key] = value?.trim() || null;
  }
  return { fields };
}
