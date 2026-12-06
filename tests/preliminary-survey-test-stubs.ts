import { createRequire } from "node:module";

const requireLocal = createRequire(import.meta.url);

/** Replace a boundary before loading its caller, using the repository's tsx CJS loader. */
export function stubModule(id: string, replacement: object): () => void {
  const path = requireLocal.resolve(id);
  requireLocal(path);
  const entry = requireLocal.cache[path]!;
  const original = entry.exports;
  entry.exports = replacement;
  return () => { entry.exports = original; };
}
