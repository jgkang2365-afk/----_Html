import type { UnpaidContact } from "@/lib/journal/unpaid-contact";

export function isValidMobileNumber(value?: string | null): boolean {
  return !!value && /^01[016789]\d{7,8}$/.test(value.replace(/[-\s]/g, ""));
}

export function unpaidRecipient(journal: UnpaidContact) {
  const phone = journal.unpaid_manager_mobile?.trim();
  if (!phone || !isValidMobileNumber(phone)) return null;
  // 이름이나 직위가 없을 때 다른 담당자의 정보와 섞지 않는다.
  return { phone, managerName: journal.unpaid_manager_name?.trim() || "", managerPosition: "" };
}
