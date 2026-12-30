import assert from "node:assert/strict";
import test from "node:test";
import { parseUnpaidContact } from "../lib/journal/unpaid-contact";
import { isValidMobileNumber, unpaidRecipient } from "../lib/sales/unpaid-recipient";

test("미수담당자 저장은 빈값과 미전송을 구분하고 일반 담당자와 분리한다", () => {
  assert.deepEqual(parseUnpaidContact({ manager_name: "일반", manager_mobile: "01000000000" }).fields, {});
  assert.deepEqual(parseUnpaidContact({ unpaid_manager_name: " 미수 ", unpaid_manager_mobile: " 010-0000-1111 " }).fields,
    { unpaid_manager_name: "미수", unpaid_manager_mobile: "010-0000-1111" });
  assert.deepEqual(parseUnpaidContact({ unpaid_manager_name: "  ", unpaid_manager_mobile: null }).fields,
    { unpaid_manager_name: null, unpaid_manager_mobile: null });
  assert.deepEqual(parseUnpaidContact({ unpaid_manager_name: "변경" }).fields, { unpaid_manager_name: "변경" });
  assert.ok(parseUnpaidContact({ unpaid_manager_mobile: 1000000000 }).error);
  assert.ok(parseUnpaidContact({ unpaid_manager_name: "가".repeat(101) }).error);
  assert.ok(parseUnpaidContact({ unpaid_manager_mobile: "0".repeat(21) }).error);
});

test("미수담당 연락처가 유효할 때만 전용 수신자를 만들고 기존 담당자의 이름·직위를 섞지 않는다", () => {
  const journal = { manager_name: "일반", manager_position: "대리", unpaid_manager_mobile: "010-0000-2222" };
  assert.deepEqual(unpaidRecipient({ ...journal, unpaid_manager_name: "미수" }),
    { phone: "010-0000-2222", managerName: "미수", managerPosition: "" });
  assert.equal(unpaidRecipient(journal)?.managerName, "");
  for (const value of [null, undefined, "  ", "042-000-0000", "010-123", "01011112222#"]) {
    assert.equal(unpaidRecipient({ unpaid_manager_name: "이름만", unpaid_manager_mobile: value }), null);
  }
  for (const prefix of ["010", "011", "016", "017", "018", "019"]) {
    assert.equal(isValidMobileNumber(prefix + " 000 2222"), true);
  }
});
