import assert from "node:assert/strict";
import test from "node:test";
import { readSummaryPages, readSummaryReferences } from "../lib/custom-query/complete-summary-rows";

const rows = Array.from({ length: 1175 }, (_, i) => ({ id: 9000 - i }));

test("reads the full result and advances by the actual response size at a server cap", async () => {
  const requests: number[] = [];
  const result = await readSummaryPages("요약", async (from, to) => {
    requests.push(from);
    return { data: rows.slice(from, Math.min(to + 1, from + 800)), count: rows.length, error: null };
  }, row => row.id);
  assert.deepEqual(requests, [0, 800]);
  assert.deepEqual(result, rows);
});

test("does not return partial rows on a failed, repeated or incomplete page", async () => {
  for (const [page, pattern] of [
    [{ data: null, count: null, error: { message: "timeout" } }, /timeout/],
    [{ data: [rows[999]], count: 1175, error: null }, /중복/],
    [{ data: [], count: 1175, error: null }, /전체 건수/],
    [{ data: [rows[1000]], count: 1174, error: null }, /전체 건수/],
  ] as const) {
    await assert.rejects(readSummaryPages("요약", async from => from
      ? { ...page, data: page.data && [...page.data] }
      : { data: rows.slice(0, 1000), count: 1175, error: null }, row => row.id), pattern);
  }
});

test("reference filters deduplicate keys and bound each request", async () => {
  const keys = rows.map(row => row.id);
  const found = await readSummaryReferences([...keys, keys[0]], "참조", async (batch, from) => {
    assert.ok(batch.length <= 100);
    assert.equal(from, 0);
    return { data: batch.map(id => ({ id })), count: batch.length, error: null };
  }, row => row.id);
  assert.deepEqual(found, rows);
});
