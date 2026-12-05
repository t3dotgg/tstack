/**
 * Zero-dependency codec and value-decoding helpers for the fullsend driver.
 *
 * Used across the journal boundary (Step 2), T3 MCP port (Step 3), and
 * unified schema/validator definitions (Step 8).
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Return a shallow object copy omitting keys whose value is strictly `undefined`.
 * Preserves `0`, `false`, `""`, and `null`.
 */
export type OmitUndefinedResult<T extends Record<string, unknown>> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

function setOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  if (key === "__proto__") {
    Object.defineProperty(target, key, {
      value,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

export function omitUndefined<T extends Record<string, unknown>>(obj: T): OmitUndefinedResult<T> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      setOwnDataProperty(out, k, v);
    }
  }
  return out as OmitUndefinedResult<T>;
}

// --- Lenient field readers (return undefined on mismatch) ---

export function readString(raw: unknown): string | undefined {
  return typeof raw === "string" ? raw : undefined;
}

export function readNonEmpty(raw: unknown): string | undefined {
  return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

export function readTrimmed(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function readNumber(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

export function readInt(raw: unknown, min?: number): number | undefined {
  if (typeof raw !== "number" || !Number.isInteger(raw)) return undefined;
  if (min !== undefined && raw < min) return undefined;
  return raw;
}

export function readBool(raw: unknown): boolean | undefined {
  return typeof raw === "boolean" ? raw : undefined;
}

export function readEnum<const T extends readonly string[]>(raw: unknown, values: T): T[number] | undefined {
  return typeof raw === "string" && (values as readonly string[]).includes(raw) ? (raw as T[number]) : undefined;
}

export function readStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) return undefined;
  return [...(raw as string[])];
}

export function readNonEmptyTrimmedStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string" && item.trim().length > 0)) {
    return undefined;
  }
  return [...(raw as string[])];
}

export function readRecord(raw: unknown): Readonly<Record<string, unknown>> | undefined {
  return isRecord(raw) ? raw : undefined;
}
