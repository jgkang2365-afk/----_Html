const PAGE_SIZE = 1000;
const FILTER_CHUNK_SIZE = 100;

type Page<T> = {
  data: T[] | null;
  count?: number | null;
  error: { message?: string; code?: string } | null;
};

/** Read every ordered page or fail before exposing an incomplete result. */
export async function readSummaryPages<T>(
  source: string,
  fetchPage: (from: number, to: number) => PromiseLike<Page<T>>,
  identity: (row: T) => unknown,
): Promise<T[]> {
  const rows: T[] = [];
  const ids = new Set<string>();
  let expectedCount: number | null = null;
  for (;;) {
    const { data, error, count } = await fetchPage(rows.length, rows.length + PAGE_SIZE - 1);
    if (error) throw Object.assign(new Error(`${source} 조회 실패: ${error.message}`), { code: error.code });
    if (!Array.isArray(data) || data.length > PAGE_SIZE) throw new Error(`${source} 페이지 응답이 올바르지 않습니다.`);
    if (typeof count !== "number" || (expectedCount !== null && count !== expectedCount)) {
      throw new Error(`${source} 전체 건수를 확인할 수 없습니다. 다시 조회해 주세요.`);
    }
    expectedCount = count;
    for (const row of data) {
      const id = identity(row);
      if (id == null || id === "" || ids.has(String(id))) {
        throw new Error(`${source} 조회에 중복되거나 유효하지 않은 행이 있습니다. 다시 조회해 주세요.`);
      }
      ids.add(String(id));
      rows.push(row);
    }
    if (rows.length === expectedCount) return rows;
    if (!data.length || rows.length > expectedCount) {
      throw new Error(`${source} 전체 건수를 확인할 수 없습니다. 다시 조회해 주세요.`);
    }
  }
}

export async function readSummaryReferences<K, T>(
  keys: Iterable<K>,
  source: string,
  fetchPage: (keys: K[], from: number, to: number) => PromiseLike<Page<T>>,
  identity: (row: T) => unknown,
): Promise<T[]> {
  const uniqueKeys = [...new Set(keys)];
  const chunks: K[][] = [];
  for (let i = 0; i < uniqueKeys.length; i += FILTER_CHUNK_SIZE) {
    chunks.push(uniqueKeys.slice(i, i + FILTER_CHUNK_SIZE));
  }
  const rows: T[] = [];
  for (let i = 0; i < chunks.length; i += 4) {
    const pages = await Promise.all(chunks.slice(i, i + 4).map(chunk =>
      readSummaryPages(source, (from, to) => fetchPage(chunk, from, to), identity)
    ));
    for (const page of pages) rows.push(...page);
  }
  return rows;
}
