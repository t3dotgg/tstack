/**
 * Zero-dependency codec and value-decoding helpers for the fullsend driver.
 *
 * Used across the journal boundary (Step 2), T3 MCP port (Step 3), and
 * unified schema/validator definitions (Step 8).
 */

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: string };

export interface Codec<T> {
  parse(raw: unknown): ParseResult<T>;
}

export type Infer<C> = C extends Codec<infer T> ? T : never;

export function ok<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

export function fail<T = never>(error: string): ParseResult<T> {
  return { ok: false, error };
}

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

// --- Primitive & combinator codecs ---

export const c = {
  unknown(): Codec<unknown> {
    return { parse: (raw) => ok(raw) };
  },

  string(): Codec<string> {
    return {
      parse: (raw) => (typeof raw === "string" ? ok(raw) : fail("expected string")),
    };
  },

  nonEmptyString(): Codec<string> {
    return {
      parse: (raw) => (typeof raw === "string" && raw.length > 0 ? ok(raw) : fail("expected non-empty string")),
    };
  },

  trimmedString(): Codec<string> {
    return {
      parse: (raw) => {
        if (typeof raw !== "string") return fail("expected string");
        const trimmed = raw.trim();
        return trimmed.length > 0 ? ok(trimmed) : fail("expected non-empty trimmed string");
      },
    };
  },

  number(): Codec<number> {
    return {
      parse: (raw) => (typeof raw === "number" && Number.isFinite(raw) ? ok(raw) : fail("expected finite number")),
    };
  },

  int(opts?: { readonly min?: number; readonly max?: number }): Codec<number> {
    return {
      parse: (raw) => {
        if (typeof raw !== "number" || !Number.isInteger(raw)) return fail("expected integer");
        if (opts?.min !== undefined && raw < opts.min) return fail(`expected integer >= ${opts.min}`);
        if (opts?.max !== undefined && raw > opts.max) return fail(`expected integer <= ${opts.max}`);
        return ok(raw);
      },
    };
  },

  boolean(): Codec<boolean> {
    return {
      parse: (raw) => (typeof raw === "boolean" ? ok(raw) : fail("expected boolean")),
    };
  },

  literal<const V extends string | number | boolean | null>(expected: V): Codec<V> {
    return {
      parse: (raw) => (raw === expected ? ok(expected) : fail(`expected literal ${JSON.stringify(expected)}`)),
    };
  },

  oneOf<const T extends readonly (string | number)[]>(values: T): Codec<T[number]> {
    const allowed = new Set<unknown>(values);
    return {
      parse: (raw) =>
        allowed.has(raw) ? ok(raw as T[number]) : fail(`expected one of ${values.map((v) => JSON.stringify(v)).join(", ")}`),
    };
  },

  nullable<T>(inner: Codec<T>): Codec<T | null> {
    return {
      parse: (raw) => (raw === null ? ok(null) : inner.parse(raw)),
    };
  },

  optional<T>(inner: Codec<T>): Codec<T | undefined> {
    return {
      parse: (raw) => (raw === undefined ? ok(undefined) : inner.parse(raw)),
    };
  },

  array<T>(item: Codec<T>): Codec<T[]> {
    return {
      parse: (raw) => {
        if (!Array.isArray(raw)) return fail("expected array");
        const out: T[] = [];
        for (let i = 0; i < raw.length; i += 1) {
          const res = item.parse(raw[i]);
          if (!res.ok) return fail(`[${i}]: ${res.error}`);
          out.push(res.value);
        }
        return ok(out);
      },
    };
  },

  record<T>(value: Codec<T>): Codec<Record<string, T>> {
    return {
      parse: (raw) => {
        if (!isRecord(raw)) return fail("expected object");
        const out = Object.create(null) as Record<string, T>;
        for (const [k, v] of Object.entries(raw)) {
          const res = value.parse(v);
          if (!res.ok) return fail(`.${k}: ${res.error}`);
          out[k] = res.value;
        }
        return ok(out);
      },
    };
  },

  object<S extends Record<string, Codec<unknown>>>(
    shape: S,
  ): Codec<{ [K in keyof S]: Infer<S[K]> }> {
    const entries = Object.entries(shape);
    return {
      parse: (raw) => {
        if (!isRecord(raw)) return fail("expected object");
        const out = Object.create(null) as Record<string, unknown>;
        for (const [k, codec] of entries) {
          const val = Object.prototype.hasOwnProperty.call(raw, k) ? raw[k] : undefined;
          const res = codec.parse(val);
          if (!res.ok) return fail(`.${k}: ${res.error}`);
          if (res.value !== undefined) {
            out[k] = res.value;
          }
        }
        return ok(out as { [K in keyof S]: Infer<S[K]> });
      },
    };
  },

  refine<T>(inner: Codec<T>, predicate: (value: T) => boolean, message: string): Codec<T> {
    return {
      parse: (raw) => {
        const res = inner.parse(raw);
        if (!res.ok) return res;
        return predicate(res.value) ? res : fail(message);
      },
    };
  },

  map<A, B>(inner: Codec<A>, fn: (value: A) => B): Codec<B> {
    return {
      parse: (raw) => {
        const res = inner.parse(raw);
        return res.ok ? ok(fn(res.value)) : res;
      },
    };
  },
} as const;

// --- Lenient field readers (return undefined on mismatch) ---

export function decode<T>(codec: Codec<T>, raw: unknown): T | undefined {
  const res = codec.parse(raw);
  return res.ok ? res.value : undefined;
}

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
