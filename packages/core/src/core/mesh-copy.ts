// compass: interocitor.mailbox-sync.sync-lifecycle

import type { ConnectedStoreCredentials } from "./connected-stores.ts";
import type { FileRef, Row } from "./types.ts";
import { cleanFilePath } from "./stored-file.ts";
import { rowToTyped } from "./table.ts";

export interface MeshCopyOptions {
  /** Additional durable paths whose files are not referenced by a live row. */
  filePaths?: readonly string[];
  /** Return the existing extra key for a sealed file. The same seal is retained. */
  resolveSealKey?: (taint: string, path: string) => CryptoKey | Promise<CryptoKey>;
}

export interface MeshCopyResult {
  sourceMeshId: string;
  destinationMeshId: string;
  rows: number;
  files: number;
}

/**
 * @internal Current live state, excluding CRDT clocks and local-cache metadata.
 * Rows without a clocked column publish no change and never replicate, so they are skipped.
 */
export function meshCopyRows(
  rows: readonly Row[],
): { table: string; rowId: string; values: Record<string, unknown> }[] {
  const live = rows
    .filter((row) => !row._meta.deleted && Object.values(row.payload).some((entry) => entry?.hlc))
    .map((row) => ({
      table: row._meta.table,
      rowId: row._meta.rowId,
      values: rowToTyped<Record<string, unknown>>(row),
    }));
  // eslint-disable-next-line unicorn/no-array-sort -- ES2022 runtime support.
  live.sort((a, b) => {
    const left = JSON.stringify([a.table, a.rowId]);
    const right = JSON.stringify([b.table, b.rowId]);
    return left < right ? -1 : Number(left > right);
  });
  return structuredClone(live);
}

/** @internal Canonicalize JSON-compatible data for checkpoint and readback comparisons. */
export function meshCopyJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return item;
    // eslint-disable-next-line unicorn/no-array-sort -- ES2022 runtime support.
    const keys = Object.keys(item).sort();
    return Object.fromEntries(keys.map((key) => [key, item[key]]));
  });
}

/** @internal Compare connected-store entries without registry timestamps. */
export function meshCopyStoreJson(entry: ConnectedStoreCredentials): string {
  const { createdAt: _createdAt, updatedAt: _updatedAt, ...credentials } = entry;
  return meshCopyJson(credentials);
}

/** @internal Find same-mesh file references in nested row values. */
export function meshCopyFileReferences(values: readonly unknown[]): Map<string, FileRef> {
  const found = new Map<string, FileRef>();
  const seen = new WeakSet<object>();
  const pending: unknown[] = [...values];
  while (pending.length > 0) {
    const item = pending.pop();
    if (item === null || typeof item !== "object" || seen.has(item)) continue;
    seen.add(item);
    const value = item as Partial<FileRef>;
    if (
      typeof value.path === "string" &&
      typeof value.digest === "string" &&
      /^[a-f0-9]{64}$/.test(value.digest) &&
      typeof value.size === "number" &&
      Number.isSafeInteger(value.size) &&
      value.size >= 0
    ) {
      const path = cleanFilePath(value.path);
      const existing = found.get(path);
      if (existing && existing.digest !== value.digest)
        throw new Error(`Conflicting file references for ${path}`);
      found.set(path, { ...value, path } as FileRef);
    } else {
      for (const child of Object.values(item)) pending.push(child);
    }
  }
  return found;
}
