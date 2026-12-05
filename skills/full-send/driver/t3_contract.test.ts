import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { startFakeT3Server } from "./fake_t3.ts";
import {
  FixtureSanitizer,
  findFixtureSanitizationViolations,
  REQUIRED_RECORDED_EXCHANGES,
  sanitizeObservedEnvelope,
  type FixtureManifest,
  type RecordedExchange,
  type ToolFixtureFile,
} from "./record_t3_fixtures.ts";

const DRIVER_DIR = resolve(dirname(import.meta.path));
const FIXTURE_DIR = join(DRIVER_DIR, "fixtures", "t3");

const EXPECTED_FIXTURE_TOOLS: ReadonlyArray<string> = Object.keys(REQUIRED_RECORDED_EXCHANGES).sort();
const EXPECTED_DRIVER_TOOLS: ReadonlyArray<string> = [
  "orchestrator_capabilities",
  "t3_pending_request",
  "t3_project_create",
  "t3_project_delete",
  "t3_project_list",
  "t3_thread_interrupt",
  "t3_thread_launch",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_send",
  "t3_thread_wait",
];

const ID_FIELDS = new Set([
  "id",
  "threadId",
  "runId",
  "projectId",
  "messageId",
  "itemId",
  "sourceThreadId",
  "requestId",
  "latestRunId",
  "activeRunId",
  "providerInstanceId",
]);

function jsonKind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

export interface ShapeCompareOptions {
  /** Normalized array paths (e.g. `foo.providers`) matched bidirectionally across element variants. */
  readonly relaxedArrayLengthPaths?: ReadonlySet<string>;
  /** For relaxed arrays, optional discriminator key (e.g. `type`) whose exact value must match between paired elements. */
  readonly arrayDiscriminatorAtPath?: ReadonlyMap<string, ReadonlyArray<string>>;
  /** Paths where optional keys (present on only some real entries, like model.label / model.options) may vary per element. */
  readonly optionalKeysAtPath?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Paths whose key MUST exist on both sides and whose value may be null or the given primitive type. */
  readonly nullableTypeAtPath?: ReadonlyMap<string, string>;
}

function discriminatorsMatch(
  realElem: unknown,
  fakeElem: unknown,
  discriminators: ReadonlyArray<string> | undefined,
): boolean {
  if (!discriminators || discriminators.length === 0) return true;
  if (typeof realElem !== "object" || realElem === null || typeof fakeElem !== "object" || fakeElem === null) {
    return false;
  }
  const rObj = realElem as Record<string, unknown>;
  const fObj = fakeElem as Record<string, unknown>;
  return discriminators.every((k) => rObj[k] === fObj[k]);
}

function collectShapeMismatches(
  real: unknown,
  fake: unknown,
  path: string,
  opts: ShapeCompareOptions,
  out: string[],
): void {
  const rk = jsonKind(real);
  const fk = jsonKind(fake);
  const normalizedPath = path.replace(/\[\d+\]/gu, "[]");
  const allowedNullableKind = opts.nullableTypeAtPath?.get(normalizedPath);
  if (rk !== fk) {
    if (
      allowedNullableKind &&
      ((rk === "null" && fk === allowedNullableKind) || (fk === "null" && rk === allowedNullableKind))
    ) {
      return;
    }
    out.push(`${path}: type mismatch (real=${rk}, fake=${fk})`);
    return;
  }
  if (rk === "string") {
    const fieldName = path.split(".").at(-1)?.replace(/\[\d+\]$/u, "") ?? "";
    if (ID_FIELDS.has(fieldName) && (real as string).length > 0 && (fake as string).trim().length === 0) {
      out.push(`${path}: ID field must be a non-empty string`);
    }
    return;
  }
  if (rk === "array") {
    const rArr = real as ReadonlyArray<unknown>;
    const fArr = fake as ReadonlyArray<unknown>;
    const relaxed = opts.relaxedArrayLengthPaths?.has(normalizedPath) ?? false;
    const discriminators = opts.arrayDiscriminatorAtPath?.get(normalizedPath);
    if (rArr.length === 0) {
      if (fArr.length !== 0 && !relaxed) {
        out.push(`${path}: expected empty array matching fixture, got length ${fArr.length}`);
      }
      return;
    }
    if (fArr.length === 0) {
      out.push(`${path}: real fixture has ${rArr.length} element(s), but fake returned empty array`);
      return;
    }
    if (!relaxed) {
      if (rArr.length !== fArr.length) {
        out.push(`${path}: array length mismatch (real=${rArr.length}, fake=${fArr.length})`);
        return;
      }
      for (let i = 0; i < rArr.length; i += 1) {
        if (!discriminatorsMatch(rArr[i], fArr[i], discriminators)) {
          out.push(`${path}[${i}]: discriminator mismatch (${(discriminators ?? []).join(",")})`);
          continue;
        }
        collectShapeMismatches(rArr[i], fArr[i], `${path}[${i}]`, opts, out);
      }
      return;
    }
    // Bidirectional matching for relaxed arrays:
    // 1) Every element in fake must match at least one real element (including discriminators).
    for (let i = 0; i < fArr.length; i += 1) {
      const fElem = fArr[i];
      let matched = false;
      let bestErrs: string[] | undefined;
      for (const rElem of rArr) {
        if (!discriminatorsMatch(rElem, fElem, discriminators)) continue;
        const errs: string[] = [];
        collectShapeMismatches(rElem, fElem, `${path}[${i}]`, opts, errs);
        if (errs.length === 0) {
          matched = true;
          break;
        }
        if (!bestErrs || errs.length < bestErrs.length) bestErrs = errs;
      }
      if (!matched) {
        out.push(
          ...(bestErrs ?? [
            `${path}[${i}]: fake element has no matching recorded variant (discriminators=${(discriminators ?? []).join(",")})`,
          ]),
        );
      }
    }
    // 2) Every distinct recorded variant in real must be matched by at least one fake element.
    if (discriminators && discriminators.length > 0) {
      for (let i = 0; i < rArr.length; i += 1) {
        const rElem = rArr[i];
        const hasMatch = fArr.some((fElem) => {
          if (!discriminatorsMatch(rElem, fElem, discriminators)) return false;
          const errs: string[] = [];
          collectShapeMismatches(rElem, fElem, `${path}[${i}]`, opts, errs);
          return errs.length === 0;
        });
        if (!hasMatch) {
          const rRec = (typeof rElem === "object" && rElem !== null ? rElem : {}) as Record<string, unknown>;
          const label = discriminators.map((d) => `${d}=${JSON.stringify(rRec[d])}`).join(", ");
          out.push(`${path}: recorded variant (${label}) missing from fake response`);
        }
      }
    }
    return;
  }
  if (rk === "object") {
    const rObj = real as Record<string, unknown>;
    const fObj = fake as Record<string, unknown>;
    const optionalKeys = opts.optionalKeysAtPath?.get(normalizedPath) ?? new Set<string>();
    const rKeys = Object.keys(rObj).sort();
    const fKeys = Object.keys(fObj).sort();
    for (const k of rKeys) {
      if (!(k in fObj) && !optionalKeys.has(k)) {
        out.push(`${path}.${k}: missing in fake response`);
      }
    }
    for (const k of fKeys) {
      if (!(k in rObj) && !optionalKeys.has(k)) {
        out.push(`${path}.${k}: unexpected extra field in fake response (not in real T3 fixture)`);
      }
    }
    for (const k of rKeys) {
      if (k in fObj) {
        collectShapeMismatches(rObj[k], fObj[k], `${path}.${k}`, opts, out);
      }
    }
  }
}

function assertExactShapeMatch(
  real: unknown,
  fake: unknown,
  label: string,
  opts: ShapeCompareOptions = {},
): void {
  const mismatches: string[] = [];
  collectShapeMismatches(real, fake, label, opts, mismatches);
  if (mismatches.length > 0) {
    throw new Error(`Contract drift detected for ${label}:\n  - ${mismatches.join("\n  - ")}`);
  }
}

function validateAgainstJsonSchema(value: unknown, schema: Record<string, unknown>, path = "$"): string[] {
  const errors: string[] = [];
  if (Array.isArray(schema.anyOf)) {
    const branchResults = (schema.anyOf as Array<Record<string, unknown>>).map((branch) =>
      validateAgainstJsonSchema(value, branch, path),
    );
    if (branchResults.some((errs) => errs.length === 0)) {
      return [];
    }
    return [`${path}: value did not match anyOf schema (${branchResults.map((e) => e[0]).join(" | ")})`];
  }
  const type = schema.type;
  if (type === "null") {
    if (value !== null) errors.push(`${path}: expected null, got ${jsonKind(value)}`);
    return errors;
  }
  if (type === "string") {
    if (typeof value !== "string") {
      errors.push(`${path}: expected string, got ${jsonKind(value)}`);
    } else {
      if (typeof schema.minLength === "number" && value.length < schema.minLength) {
        errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
      }
      if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
        errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
      }
    }
  } else if (type === "boolean") {
    if (typeof value !== "boolean") errors.push(`${path}: expected boolean, got ${jsonKind(value)}`);
  } else if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${path}: expected integer, got ${jsonKind(value)}`);
    } else {
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        errors.push(`${path}: integer ${value} < minimum ${schema.minimum}`);
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        errors.push(`${path}: integer ${value} > maximum ${schema.maximum}`);
      }
    }
  } else if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`${path}: expected number, got ${jsonKind(value)}`);
    } else {
      if (typeof schema.minimum === "number" && value < schema.minimum) {
        errors.push(`${path}: number ${value} < minimum ${schema.minimum}`);
      }
      if (typeof schema.maximum === "number" && value > schema.maximum) {
        errors.push(`${path}: number ${value} > maximum ${schema.maximum}`);
      }
    }
  } else if (type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${jsonKind(value)}`);
      return errors;
    }
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (typeof schema.items === "object" && schema.items !== null) {
      for (let i = 0; i < value.length; i += 1) {
        errors.push(...validateAgainstJsonSchema(value[i], schema.items as Record<string, unknown>, `${path}[${i}]`));
      }
    }
  } else if (type === "object") {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object, got ${jsonKind(value)}`);
      return errors;
    }
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required as string[]) {
        if (!(reqKey in obj)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    const props =
      typeof schema.properties === "object" && schema.properties !== null
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (k in obj) {
        errors.push(...validateAgainstJsonSchema(obj[k], propSchema, `${path}.${k}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          errors.push(`${path}.${k}: additionalProperties=false forbids key '${k}'`);
        }
      }
    } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
      for (const k of Object.keys(obj)) {
        if (!(k in props)) {
          errors.push(
            ...validateAgainstJsonSchema(obj[k], schema.additionalProperties as Record<string, unknown>, `${path}.${k}`),
          );
        }
      }
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }
  return errors;
}

class RawFakeMcpCaller {
  private readonly mcpUrl: string;
  private readonly token: string;
  private sessionId: string | undefined;
  private nextId = 1;

  constructor(mcpUrl: string, token: string) {
    this.mcpUrl = mcpUrl;
    this.token = token;
  }

  async rpcRaw(
    method: string,
    params?: Record<string, unknown>,
    opts?: { readonly isNotification?: boolean; readonly extraHeaders?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    const id = opts?.isNotification ? undefined : this.nextId++;
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(opts?.extraHeaders ?? {}),
    };
    if (this.sessionId) {
      headers["mcp-session-id"] = this.sessionId;
      headers["mcp-protocol-version"] = "2025-06-18";
    }
    const body: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (id !== undefined) body.id = id;
    if (params !== undefined) body.params = params;
    const res = await fetch(this.mcpUrl, { method: "POST", headers, body: JSON.stringify(body) });
    const newSid = res.headers.get("mcp-session-id");
    if (newSid) this.sessionId = newSid;
    expect(res.ok).toBe(true);
    if (opts?.isNotification || res.status === 202) return {};
    const parsed = (await res.json()) as Record<string, unknown>;
    expect(parsed.jsonrpc).toBe("2.0");
    expect(parsed.id).toBe(id);
    return parsed;
  }

  async rpc(
    method: string,
    params?: Record<string, unknown>,
    opts?: { readonly isNotification?: boolean; readonly extraHeaders?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    const parsed = await this.rpcRaw(method, params, opts);
    if (opts?.isNotification) return {};
    expect(parsed.error).toBeUndefined();
    return parsed.result as Record<string, unknown>;
  }

  async callToolExpectRpcError(
    name: string,
    args: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<{ readonly error: Record<string, unknown> }> {
    const parsed = await this.rpcRaw("tools/call", { name, arguments: args }, { extraHeaders });
    expect(parsed.result).toBeUndefined();
    expect(typeof parsed.error).toBe("object");
    expect(parsed.error).not.toBeNull();
    return { error: parsed.error as Record<string, unknown> };
  }

  async callToolEnvelope(
    name: string,
    args: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): Promise<{ readonly envelope: Record<string, unknown>; readonly structured: Record<string, unknown> }> {
    const envelope = await this.rpc("tools/call", { name, arguments: args }, { extraHeaders });
    const content = envelope.content as Array<{ type: string; text: string }>;
    expect(Array.isArray(content)).toBe(true);
    expect(content.length).toBe(1);
    expect(content[0]!.type).toBe("text");
    expect(envelope.isError).toBe(false);
    const structured = envelope.structuredContent as Record<string, unknown>;
    expect(JSON.parse(content[0]!.text)).toEqual(structured);
    return { envelope, structured };
  }

  async close(): Promise<void> {
    if (!this.sessionId) return;
    await fetch(this.mcpUrl, {
      method: "DELETE",
      headers: { authorization: `Bearer ${this.token}`, "mcp-session-id": this.sessionId },
    });
    this.sessionId = undefined;
  }
}

function loadManifest(): FixtureManifest {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, "manifest.json"), "utf8")) as FixtureManifest;
}

function loadToolFixture(tool: string): ToolFixtureFile {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${tool}.json`), "utf8")) as ToolFixtureFile;
}

function getExchange(fixture: ToolFixtureFile, name: string): RecordedExchange {
  const found = fixture.exchanges.find((e) => e.name === name);
  if (!found) {
    throw new Error(`Missing exchange '${name}' in fixture '${fixture.tool}.json'.`);
  }
  return found;
}

function discoverDriverCalledTools(): ReadonlyArray<string> {
  const tools = new Set<string>();
  const callToolRe = /\.callTool\(\s*["']([a-z0-9_]+)["']/gu;
  for (const entry of readdirSync(DRIVER_DIR)) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts") || entry === "record_t3_fixtures.ts") continue;
    const src = readFileSync(join(DRIVER_DIR, entry), "utf8");
    for (const match of src.matchAll(callToolRe)) {
      if (match[1]) tools.add(match[1]);
    }
  }
  return [...tools].sort();
}

describe("T3 MCP real-traffic contract tests", () => {
  test("exact manifest/tool/exchange inventories, zero secrets/PII, and sanitizer never echoes matched values", () => {
    const manifest = loadManifest();
    const initFix = loadToolFixture("initialize");
    const initHandshake = getExchange(initFix, "handshake");
    const handshakeInfo = initHandshake.response.serverInfo as { version: string };

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.t3ServerVersion).toBe(handshakeInfo.version);
    expect(manifest.mcpProtocolVersion).toBe(initHandshake.response.protocolVersion);
    expect(manifest.tools).toEqual(EXPECTED_FIXTURE_TOOLS);

    const diskFiles = readdirSync(FIXTURE_DIR).sort();
    expect(diskFiles).toEqual(["manifest.json", ...EXPECTED_FIXTURE_TOOLS.map((t) => `${t}.json`)].sort());

    const extraForbidden = ["bhamlin", "bretthamlin", "t3dotgg"];
    for (const tool of EXPECTED_FIXTURE_TOOLS) {
      const doc = loadToolFixture(tool);
      expect(doc.schemaVersion).toBe(1);
      expect(doc.tool).toBe(tool);
      expect(doc.exchanges.map((e) => e.name)).toEqual([...REQUIRED_RECORDED_EXCHANGES[tool]!]);
      expect(findFixtureSanitizationViolations(doc, extraForbidden)).toEqual([]);
    }

    // Verify every driver-called tool matches the exact audited inventory.
    expect(discoverDriverCalledTools()).toEqual(EXPECTED_DRIVER_TOOLS);

    // Negative check: scanner catches refresh/access/session tokens (including inside nested JSON strings),
    // /opt paths, operator names, emails, bearer tokens WITHOUT echoing values.
    const sensitiveSample = {
      refresh_token: "rt_superSecretRefreshToken999999",
      accessToken: "opaqueAccessTokenValue12345",
      sessionToken: "opaqueSessionTokenValue67890",
      nestedJsonPayload: JSON.stringify({
        refresh_token: "opaqueNestedRefreshVal98765",
        accessToken: "opaqueNestedAccessVal54321",
      }),
      auth: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdef1234567890",
      email: "alice.operator@example.org",
      homePath: "/Users/alice/secret-workspace/repo",
      optPath: "/opt/internal-tool/bin/run",
      volPath: "/Volumes/External/dev/repo",
      operatorNote: "Run started by AliceOperator",
    };
    const rawViolations = findFixtureSanitizationViolations(sensitiveSample, ["AliceOperator"]);
    expect(rawViolations.map((v) => v.category).sort()).toEqual([
      "bearer_token",
      "email_address",
      "local_opt_path",
      "local_user_home_path",
      "local_volume_path",
      "oauth_refresh_or_access_token",
      "operator_or_local_identifier",
      "sensitive_token_field",
      "sensitive_token_field",
      "sensitive_token_field",
      "sensitive_token_field",
      "sensitive_token_field",
      "signed_bearer_payload",
    ]);
    expect(rawViolations.map((v) => v.path)).toContain("$.accessToken");
    expect(rawViolations.map((v) => v.path)).toContain("$.sessionToken");
    expect(rawViolations.map((v) => v.path)).toContain("$.nestedJsonPayload<json>.refresh_token");
    expect(rawViolations.map((v) => v.path)).toContain("$.nestedJsonPayload<json>.accessToken");
    const violationText = JSON.stringify(rawViolations);
    expect(violationText).not.toContain("rt_superSecretRefreshToken999999");
    expect(violationText).not.toContain("opaqueAccessTokenValue12345");
    expect(violationText).not.toContain("opaqueSessionTokenValue67890");
    expect(violationText).not.toContain("opaqueNestedRefreshVal98765");
    expect(violationText).not.toContain("opaqueNestedAccessVal54321");
    expect(violationText).not.toContain("alice.operator@example.org");
    expect(violationText).not.toContain("AliceOperator");
    expect(violationText).not.toContain("/opt/internal-tool");

    const sanitizer = new FixtureSanitizer(["/Users/alice/secret-workspace"], ["AliceOperator"]);
    const scrubbed = sanitizer.sanitizeValue({
      ...sensitiveSample,
      msgId: "message:provider:codex:native-item:msg_deadbeef12345678",
      link: "https://app.t3.codes/threads/11111111-2222-4333-8444-555555555555/mcp%3Alaunch%3Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }) as Record<string, string>;
    expect(scrubbed.refresh_token).toBe("[REDACTED]");
    expect(scrubbed.accessToken).toBe("[REDACTED]");
    expect(scrubbed.sessionToken).toBe("[REDACTED]");
    expect(JSON.parse(scrubbed.nestedJsonPayload!)).toEqual({
      refresh_token: "[REDACTED]",
      accessToken: "[REDACTED]",
    });
    expect(scrubbed.auth).toBe("Bearer [REDACTED]");
    expect(scrubbed.email).toBe("[REDACTED_EMAIL]");
    expect(scrubbed.homePath).toBe("/tmp/t3-fixture-workspace/repo");
    expect(scrubbed.optPath).toBe("/tmp/t3-fixture-workspace");
    expect(scrubbed.volPath).toBe("/tmp/t3-fixture-workspace");
    expect(scrubbed.operatorNote).toBe("Run started by [REDACTED_OPERATOR]");
    expect(scrubbed.msgId).toBe("message:provider:fixture-msg-1");
    expect(scrubbed.link).toBe("https://app.t3.codes/threads/fixture-env-1/mcp%3Alaunch%3Afixture-thread-1");
    expect(findFixtureSanitizationViolations(scrubbed, ["alice", "AliceOperator"])).toEqual([]);

    // Verify observed envelope sanitizer preserves unknown envelope fields and extra content blocks verbatim.
    const rawEnvelope = {
      content: [
        { type: "text", text: JSON.stringify({ id: "mcp:11111111-2222-4333-8444-555555555555", accessToken: "secret-123" }) },
        { type: "resource", uri: "file:///Users/alice/secret-workspace/doc.md" },
      ],
      structuredContent: { id: "mcp:11111111-2222-4333-8444-555555555555", accessToken: "secret-123" },
      isError: false,
      _meta: { traceId: "trace-1", sessionToken: "secret-456" },
    };
    const scrubbedEnv = sanitizeObservedEnvelope(rawEnvelope, sanitizer);
    expect(Object.keys(scrubbedEnv).sort()).toEqual(["_meta", "content", "isError", "structuredContent"]);
    expect((scrubbedEnv.content as unknown[]).length).toBe(2);
    expect((scrubbedEnv._meta as Record<string, unknown>).sessionToken).toBe("[REDACTED]");
    expect((scrubbedEnv.structuredContent as Record<string, unknown>).accessToken).toBe("[REDACTED]");
    expect(findFixtureSanitizationViolations(scrubbedEnv, ["alice", "AliceOperator"])).toEqual([]);
  });

  test("shape comparator & schema validator catch drift: missing/extra fields, wrong nesting, dropped variant, array vs object, bounds, and additionalProperties", () => {
    const real = {
      thread: { threadId: "t-1", pendingRequestCount: 0 },
      items: [
        { itemId: "i-1", type: "user_message", text: "hi" },
        { itemId: "i-2", type: "command_execution", text: "ok" },
      ],
      nextPosition: 1,
    };
    const discOpts: ShapeCompareOptions = {
      relaxedArrayLengthPaths: new Set(["case.items"]),
      arrayDiscriminatorAtPath: new Map([["case.items", ["type"]]]),
    };
    expect(() => assertExactShapeMatch(real, structuredClone(real), "case", discOpts)).not.toThrow();
    // Dropping a recorded variant (`command_execution`) MUST fail!
    expect(() =>
      assertExactShapeMatch(
        real,
        { ...real, items: [{ itemId: "i-1", type: "user_message", text: "hi" }] },
        "case",
        discOpts,
      ),
    ).toThrow(/recorded variant \(type="command_execution"\) missing/u);
    expect(() => assertExactShapeMatch(real, { ...real, extraFakeField: true }, "case")).toThrow(
      /unexpected extra field/u,
    );
    expect(() =>
      assertExactShapeMatch(real, { thread: { threadId: "t-1" }, items: real.items, nextPosition: 1 }, "case"),
    ).toThrow(/missing in fake response/u);
    expect(() =>
      assertExactShapeMatch(real, { threadId: "t-1", pendingRequestCount: 0, items: real.items, nextPosition: 1 }, "case"),
    ).toThrow(/missing in fake response/u);
    expect(() =>
      assertExactShapeMatch(real, { ...real, items: { itemId: "i-1", type: "user_message", text: "hi" } }, "case"),
    ).toThrow(/type mismatch \(real=array, fake=object\)/u);
    expect(() =>
      assertExactShapeMatch(real, { ...real, thread: { threadId: "", pendingRequestCount: 0 } }, "case"),
    ).toThrow(/ID field must be a non-empty string/u);

    // Schema validator checks minimum, maximum, minLength, maxLength, maxItems, additionalProperties=false.
    const strictSchema = {
      type: "object",
      properties: {
        count: { type: "integer", minimum: 1, maximum: 5 },
        label: { type: "string", minLength: 2, maxLength: 4 },
        tags: { type: "array", maxItems: 2, items: { type: "string" } },
      },
      required: ["count", "tags"],
      additionalProperties: false,
    };
    expect(validateAgainstJsonSchema({ count: 1, label: "ok", tags: ["a"] }, strictSchema)).toEqual([]);
    expect(validateAgainstJsonSchema({ count: 0, tags: ["a"] }, strictSchema)).toEqual(["$.count: integer 0 < minimum 1"]);
    expect(validateAgainstJsonSchema({ count: 6, tags: ["a"] }, strictSchema)).toEqual(["$.count: integer 6 > maximum 5"]);
    expect(validateAgainstJsonSchema({ count: 1, label: "x", tags: ["a"] }, strictSchema)).toEqual([
      "$.label: string length 1 < minLength 2",
    ]);
    expect(validateAgainstJsonSchema({ count: 1, label: "too-long", tags: ["a"] }, strictSchema)).toEqual([
      "$.label: string length 8 > maxLength 4",
    ]);
    expect(validateAgainstJsonSchema({ count: 1, tags: ["a", "b", "c"] }, strictSchema)).toEqual([
      "$.tags: array length 3 > maxItems 2",
    ]);
    expect(validateAgainstJsonSchema({ count: 1, tags: ["a"], extra: true }, strictSchema)).toEqual([
      "$.extra: additionalProperties=false forbids key 'extra'",
    ]);
  });

  test("fake_t3.ts accepts and produces the exact MCP envelope and payload shape of every recorded real T3 fixture exchange", async () => {
    const manifest = loadManifest();
    const covered = new Set<string>();
    const verifyExchange = (
      fixture: ToolFixtureFile,
      ex: RecordedExchange,
      replayedArgs: Record<string, unknown>,
      fakeEnvelope: Record<string, unknown>,
      fakeStructured: Record<string, unknown>,
      opts?: ShapeCompareOptions,
    ) => {
      covered.add(`${fixture.tool}:${ex.name}`);
      // Validate BOTH recorded request arguments AND replayed arguments against captured inputSchema.
      if (fixture.inputSchema) {
        expect(
          validateAgainstJsonSchema(ex.request.params.arguments, fixture.inputSchema, `${fixture.tool}.${ex.name}.recordedReq`),
        ).toEqual([]);
        expect(validateAgainstJsonSchema(replayedArgs, fixture.inputSchema, `${fixture.tool}.${ex.name}.replayedReq`)).toEqual(
          [],
        );
      }
      // Validate fake response structuredContent against captured outputSchema.
      if (fixture.outputSchema) {
        expect(
          validateAgainstJsonSchema(fakeStructured, fixture.outputSchema, `${fixture.tool}.${ex.name}.outputSchema`),
        ).toEqual([]);
      }
      // Validate exact MCP result envelope keys (`content`, `structuredContent`, `isError`) AND exact structured shape.
      assertExactShapeMatch(ex.response, fakeEnvelope, `${fixture.tool}.${ex.name}`, opts);
    };

    const capsFix = loadToolFixture("orchestrator_capabilities");
    const capsEx = getExchange(capsFix, "default");
    const recordedCaps = structuredClone(
      capsEx.response.structuredContent as unknown as import("./t3.ts").OrchestratorCapabilities,
    );
    const projListFix = loadToolFixture("t3_project_list");
    const projListEx = getExchange(projListFix, "paginated_page");
    const recordedProjectList = (
      projListEx.response.structuredContent as {
        projects: Array<{
          id: string;
          title: string;
          workspaceRoot: string;
          repositoryIdentity?: Record<string, unknown> | null;
        }>;
      }
    ).projects;

    const fakeT3 = startFakeT3Server({
      capabilities: recordedCaps,
      requireRegisteredProject: true,
      projectListPageSize: 2,
      defaultOutput: { ok: true },
      initialProjects: recordedProjectList.map((p, idx) => ({
        id: `fake-init-project-${idx + 1}`,
        title: p.title,
        workspaceRoot: p.workspaceRoot,
        repositoryIdentity: p.repositoryIdentity ? structuredClone(p.repositoryIdentity) : null,
      })),
    });
    const caller = new RawFakeMcpCaller(fakeT3.mcpUrl, fakeT3.token);

    try {
      // 1. initialize (raw MCP handshake)
      const initFix = loadToolFixture("initialize");
      const initEx = getExchange(initFix, "handshake");
      const fakeInit = await caller.rpc("initialize", initEx.request.params);
      await caller.rpc("notifications/initialized", undefined, { isNotification: true });
      assertExactShapeMatch(initEx.response, fakeInit, "initialize.handshake");
      covered.add("initialize:handshake");

      // 2. orchestrator_capabilities (exact 1-to-1 match across every provider, model, option, runtimeModes, omittedModels, features)
      const capsArgs = structuredClone(capsEx.request.params.arguments as Record<string, unknown>);
      const fakeCaps = await caller.callToolEnvelope("orchestrator_capabilities", capsArgs);
      verifyExchange(capsFix, capsEx, capsArgs, fakeCaps.envelope, fakeCaps.structured);

      // 3. t3_project_create
      const projCreateFix = loadToolFixture("t3_project_create");
      const projCreateEx = getExchange(projCreateFix, "create_temp_project");
      const projCreateArgs = structuredClone(projCreateEx.request.params.arguments as Record<string, unknown>);
      const fakeProj = await caller.callToolEnvelope("t3_project_create", projCreateArgs);
      verifyExchange(projCreateFix, projCreateEx, projCreateArgs, fakeProj.envelope, fakeProj.structured);
      const projectId = String(fakeProj.structured.id);

      // 4. t3_project_list
      const projListArgs = structuredClone(projListEx.request.params.arguments as Record<string, unknown>);
      const fakeProjList = await caller.callToolEnvelope("t3_project_list", projListArgs);
      verifyExchange(projListFix, projListEx, projListArgs, fakeProjList.envelope, fakeProjList.structured);
      expect(fakeProjList.structured.nextCursor).toBe(2);

      // 5. t3_thread_launch (idle, deduplicated_replay, active — each replaying its OWN recorded request!)
      const launchFix = loadToolFixture("t3_thread_launch");
      const idleLaunchEx = getExchange(launchFix, "idle");
      const idleLaunchArgs = {
        ...(structuredClone(idleLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeIdleLaunch = await caller.callToolEnvelope("t3_thread_launch", idleLaunchArgs);
      verifyExchange(launchFix, idleLaunchEx, idleLaunchArgs, fakeIdleLaunch.envelope, fakeIdleLaunch.structured);
      expect(fakeIdleLaunch.structured.projectId).toBe(projectId);
      expect("deduplicated" in fakeIdleLaunch.structured).toBe(false);
      const idleThreadId = String(fakeIdleLaunch.structured.threadId);

      const dedupLaunchEx = getExchange(launchFix, "deduplicated_replay");
      const dedupLaunchArgs = {
        ...(structuredClone(dedupLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeDedupLaunch = await caller.callToolEnvelope("t3_thread_launch", dedupLaunchArgs);
      verifyExchange(launchFix, dedupLaunchEx, dedupLaunchArgs, fakeDedupLaunch.envelope, fakeDedupLaunch.structured);
      expect(fakeDedupLaunch.structured.threadId).toBe(idleThreadId);
      expect("deduplicated" in fakeDedupLaunch.structured).toBe(false);

      const activeLaunchEx = getExchange(launchFix, "active");
      const activeLaunchArgs = {
        ...(structuredClone(activeLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeActiveLaunch = await caller.callToolEnvelope("t3_thread_launch", activeLaunchArgs);
      verifyExchange(launchFix, activeLaunchEx, activeLaunchArgs, fakeActiveLaunch.envelope, fakeActiveLaunch.structured);
      expect(fakeActiveLaunch.structured.projectId).toBe(projectId);
      const activeThreadId = String(fakeActiveLaunch.structured.threadId);
      const activeRunId = String(fakeActiveLaunch.structured.runId);

      // Seed activeThread with exact recorded pre-submit items from the fixture (`activity_before_position`),
      // then exercise BOTH t3_submit_output exchanges:
      //   (a) wire external_client_rejected (-32601 JSON-RPC error without caller thread header)
      //   (b) activity_observed in-thread invocation + dynamic_tool activity item + wait output
      const submitFix = loadToolFixture("t3_submit_output");
      expect(submitFix.inputSchema).toBeUndefined();
      expect(submitFix.outputSchema).toBeUndefined();

      const extSubmitEx = getExchange(submitFix, "external_client_rejected");
      expect(extSubmitEx.source).toBe("wire");
      expect(extSubmitEx.responseKind).toBe("jsonrpc_error");
      const extSubmitArgs = structuredClone(extSubmitEx.request.params.arguments as Record<string, unknown>);
      const fakeExtSubmitErr = await caller.callToolExpectRpcError("t3_submit_output", extSubmitArgs);
      assertExactShapeMatch(extSubmitEx.response, fakeExtSubmitErr, "t3_submit_output.external_client_rejected");
      expect(fakeExtSubmitErr.error).toEqual(extSubmitEx.response.error as Record<string, unknown>);
      covered.add("t3_submit_output:external_client_rejected");

      const submitEx = getExchange(submitFix, "observed_in_thread_activity");
      expect(submitEx.source).toBe("activity_observed");
      expect(submitEx.responseKind).toBe("activity_observed");
      const observedExpected = submitEx.response as Record<string, unknown>;
      const readFix = loadToolFixture("t3_thread_read");
      const actBeforeSeedItems = (
        getExchange(readFix, "activity_before_position").response.structuredContent as {
          items: Array<Record<string, unknown>>;
        }
      ).items.map((item) => ({
        type: String(item.type),
        status: String(item.status),
        title: (item.title as string | null) ?? null,
        text: String(item.text ?? ""),
        messageId: item.messageId === null ? null : activeThreadId,
        createdBy: (item.createdBy as "user" | "agent" | "system" | null) ?? null,
        creationSource: (item.creationSource as "web" | "mobile" | "mcp" | "provider" | "server" | null) ?? null,
      }));
      fakeT3.setThreadState(activeThreadId, {
        activityItems: actBeforeSeedItems,
      });

      // 6. t3_submit_output: replay the recorded in-thread request directly against fake_t3.ts in caller thread context!
      const submitArgs = structuredClone(submitEx.request.params.arguments as Record<string, unknown>);
      const fakeSubmitCall = await caller.callToolEnvelope("t3_submit_output", submitArgs, {
        "x-t3-thread-id": activeThreadId,
      });
      assertExactShapeMatch(
        observedExpected.toolOutput,
        fakeSubmitCall.structured,
        "t3_submit_output.observed_in_thread_activity.toolOutput",
      );
      expect(fakeSubmitCall.structured.runId).toBe(activeRunId);

      // Append trailing items after the dynamic_tool item from recorded activity_default so all views/positions match 1-to-1
      const activeBeforeTail = await caller.callToolEnvelope("t3_thread_read", {
        threadId: activeThreadId,
        view: "activity",
        afterPosition: -1,
        limit: 100,
        maxCharsPerItem: 20_000,
      });
      const existingItems = (activeBeforeTail.structured.items as Array<Record<string, unknown>>).map((i) => ({
        type: String(i.type),
        status: String(i.status),
        title: (i.title as string | null) ?? null,
        text: String(i.text ?? ""),
        messageId: (i.messageId as string | null) ?? null,
        createdBy: (i.createdBy as "user" | "agent" | "system" | null) ?? null,
        creationSource: (i.creationSource as "web" | "mobile" | "mcp" | "provider" | "server" | null) ?? null,
      }));
      const recordedDefaultTail = (
        getExchange(readFix, "activity_default").response.structuredContent as {
          items: Array<Record<string, unknown>>;
        }
      ).items.filter((i) => Number(i.position) >= existingItems.length);
      fakeT3.setThreadState(activeThreadId, {
        activityItems: [
          ...existingItems,
          ...recordedDefaultTail.map((item, idx) => ({
            type: String(item.type),
            status: String(item.status),
            title: (item.title as string | null) ?? null,
            text: String(item.text ?? ""),
            messageId: item.messageId === null ? null : `message:provider:fake-msg-seeded-${idx + 2}`,
            createdBy: (item.createdBy as "user" | "agent" | "system" | null) ?? null,
            creationSource: (item.creationSource as "web" | "mobile" | "mcp" | "provider" | "server" | null) ?? null,
          })),
        ],
      });

      const activeAfterSubmit = await caller.callToolEnvelope("t3_thread_read", {
        threadId: activeThreadId,
        view: "activity",
        afterPosition: -1,
        limit: 100,
        maxCharsPerItem: 20_000,
      });
      const fakeSubmitItem = (activeAfterSubmit.structured.items as Array<Record<string, unknown>>).find(
        (i) => i.type === "dynamic_tool" && typeof i.text === "string" && i.text.includes("t3_submit_output"),
      );
      expect(fakeSubmitItem).toBeDefined();
      assertExactShapeMatch(
        observedExpected.activityItem,
        fakeSubmitItem!,
        "t3_submit_output.observed_in_thread_activity.activityItem",
      );
      const fakeSubmitParsed = JSON.parse(String(fakeSubmitItem!.text)) as Record<string, unknown>;
      assertExactShapeMatch(
        observedExpected.parsedText,
        fakeSubmitParsed,
        "t3_submit_output.observed_in_thread_activity.parsedText",
      );
      expect(fakeSubmitParsed.toolName).toBe("t3-code.t3_submit_output");
      expect((fakeSubmitParsed.output as Record<string, unknown>).runId).toBe(activeRunId);
      covered.add("t3_submit_output:observed_in_thread_activity");

      // 7. t3_thread_wait (idle, timed_out, completed_with_output)
      const waitFix = loadToolFixture("t3_thread_wait");
      const idleWaitEx = getExchange(waitFix, "idle");
      const idleWaitArgs = {
        ...(structuredClone(idleWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakeIdleWait = await caller.callToolEnvelope("t3_thread_wait", idleWaitArgs);
      verifyExchange(waitFix, idleWaitEx, idleWaitArgs, fakeIdleWait.envelope, fakeIdleWait.structured);
      expect(fakeIdleWait.structured.threadId).toBe(idleThreadId);
      expect(fakeIdleWait.structured.runId).toBeNull();

      const timeoutWaitEx = getExchange(waitFix, "timed_out");
      const timeoutWaitArgs = {
        ...(structuredClone(timeoutWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      };
      fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "starting" });
      const fakeTimeoutWait = await caller.callToolEnvelope("t3_thread_wait", timeoutWaitArgs);
      verifyExchange(waitFix, timeoutWaitEx, timeoutWaitArgs, fakeTimeoutWait.envelope, fakeTimeoutWait.structured);
      expect(fakeTimeoutWait.structured.threadId).toBe(activeThreadId);
      expect(fakeTimeoutWait.structured.runId).toBe(activeRunId);

      const completedWaitEx = getExchange(waitFix, "completed_with_output");
      const completedWaitArgs = {
        ...(structuredClone(completedWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      };
      const fakeCompletedWait = await caller.callToolEnvelope("t3_thread_wait", completedWaitArgs);
      verifyExchange(waitFix, completedWaitEx, completedWaitArgs, fakeCompletedWait.envelope, fakeCompletedWait.structured);
      expect(fakeCompletedWait.structured.output).toEqual(observedExpected.waitOutput);

      // 8. t3_thread_read (all 6 views/paginations with exact positional, discriminator, and pagination position matching!)
      const msgReadEx = getExchange(readFix, "messages_default");
      const msgReadArgs = {
        ...(structuredClone(msgReadEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeMsgRead = await caller.callToolEnvelope("t3_thread_read", msgReadArgs);
      verifyExchange(readFix, msgReadEx, msgReadArgs, fakeMsgRead.envelope, fakeMsgRead.structured, {
        arrayDiscriminatorAtPath: new Map([
          ["t3_thread_read.messages_default.structuredContent.items", ["type", "status"]],
        ]),
      });
      const expectedMsgRead = msgReadEx.response.structuredContent as Record<string, unknown>;
      expect((fakeMsgRead.structured.thread as Record<string, unknown>).threadId).toBe(activeThreadId);
      expect(fakeMsgRead.structured.nextPosition).toBe(expectedMsgRead.nextPosition);
      expect(fakeMsgRead.structured.hasMore).toBe(expectedMsgRead.hasMore);
      expect(fakeMsgRead.structured.earlierPosition).toBe(expectedMsgRead.earlierPosition);
      expect("status" in fakeMsgRead.structured).toBe(false);

      const actAfterEx = getExchange(readFix, "activity_after_position");
      const actAfterArgs = {
        ...(structuredClone(actAfterEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeActAfter = await caller.callToolEnvelope("t3_thread_read", actAfterArgs);
      verifyExchange(
        readFix,
        actAfterEx,
        actAfterArgs,
        fakeActAfter.envelope,
        fakeActAfter.structured,
        {
          arrayDiscriminatorAtPath: new Map([
            ["t3_thread_read.activity_after_position.structuredContent.items", ["type", "status"]],
          ]),
        },
      );
      const expectedAfter = actAfterEx.response.structuredContent as Record<string, unknown>;
      expect(fakeActAfter.structured.hasMore).toBe(expectedAfter.hasMore);
      expect(fakeActAfter.structured.earlierPosition).toBe(expectedAfter.earlierPosition);
      expect(fakeActAfter.structured.nextPosition).toBe(expectedAfter.nextPosition);
      expect((fakeActAfter.structured.items as Array<{ position: number }>).map((i) => i.position)).toEqual(
        (expectedAfter.items as Array<{ position: number }>).map((i) => i.position),
      );

      const actDefaultEx = getExchange(readFix, "activity_default");
      const actDefaultArgs = {
        ...(structuredClone(actDefaultEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeActDefault = await caller.callToolEnvelope("t3_thread_read", actDefaultArgs);
      verifyExchange(
        readFix,
        actDefaultEx,
        actDefaultArgs,
        fakeActDefault.envelope,
        fakeActDefault.structured,
        {
          arrayDiscriminatorAtPath: new Map([
            ["t3_thread_read.activity_default.structuredContent.items", ["type", "status"]],
          ]),
        },
      );
      const expectedDefault = actDefaultEx.response.structuredContent as Record<string, unknown>;
      expect(fakeActDefault.structured.hasMore).toBe(expectedDefault.hasMore);
      expect(fakeActDefault.structured.earlierPosition).toBe(expectedDefault.earlierPosition);
      expect(fakeActDefault.structured.nextPosition).toBe(expectedDefault.nextPosition);
      expect((fakeActDefault.structured.items as Array<{ position: number }>).map((i) => i.position)).toEqual(
        (expectedDefault.items as Array<{ position: number }>).map((i) => i.position),
      );

      const actBeforeEx = getExchange(readFix, "activity_before_position");
      // Replay exact recorded beforePosition verbatim — only generated threadId is remapped!
      const actBeforeArgs = {
        ...(structuredClone(actBeforeEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeActBefore = await caller.callToolEnvelope("t3_thread_read", actBeforeArgs);
      verifyExchange(
        readFix,
        actBeforeEx,
        actBeforeArgs,
        fakeActBefore.envelope,
        fakeActBefore.structured,
        {
          arrayDiscriminatorAtPath: new Map([
            ["t3_thread_read.activity_before_position.structuredContent.items", ["type", "status"]],
          ]),
        },
      );
      const expectedBefore = actBeforeEx.response.structuredContent as Record<string, unknown>;
      expect((fakeActBefore.structured.items as Array<{ position: number }>).map((i) => i.position)).toEqual(
        (expectedBefore.items as Array<{ position: number }>).map((i) => i.position),
      );
      expect(fakeActBefore.structured.nextPosition).toBe(expectedBefore.nextPosition);
      expect(fakeActBefore.structured.hasMore).toBe(expectedBefore.hasMore);
      expect(fakeActBefore.structured.earlierPosition).toBe(expectedBefore.earlierPosition);

      const contEx = getExchange(readFix, "activity_item_continuation");
      const contArgs = {
        ...(structuredClone(contEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
        itemId: String(fakeSubmitItem!.itemId),
      };
      const fakeCont = await caller.callToolEnvelope("t3_thread_read", contArgs);
      verifyExchange(readFix, contEx, contArgs, fakeCont.envelope, fakeCont.structured);
      expect("item" in fakeCont.structured).toBe(false);
      expect("text" in fakeCont.structured).toBe(false);
      expect((fakeCont.structured.items as Array<Record<string, unknown>>)[0]!.itemId).toBe(fakeSubmitItem!.itemId);

      // 9. t3_thread_send (queue + deduplicated_replay — each replaying its OWN recorded request!)
      const sendFix = loadToolFixture("t3_thread_send");
      const sendQueueEx = getExchange(sendFix, "queue");
      const sendQueueArgs = {
        ...(structuredClone(sendQueueEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeSend = await caller.callToolEnvelope("t3_thread_send", sendQueueArgs);
      verifyExchange(sendFix, sendQueueEx, sendQueueArgs, fakeSend.envelope, fakeSend.structured);
      expect(fakeSend.structured.threadId).toBe(activeThreadId);
      expect("deduplicated" in fakeSend.structured).toBe(false);

      const sendDedupEx = getExchange(sendFix, "deduplicated_replay");
      const sendDedupArgs = {
        ...(structuredClone(sendDedupEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeSendDedup = await caller.callToolEnvelope("t3_thread_send", sendDedupArgs);
      verifyExchange(sendFix, sendDedupEx, sendDedupArgs, fakeSendDedup.envelope, fakeSendDedup.structured);
      expect(fakeSendDedup.structured.runId).toBe(fakeSend.structured.runId);
      expect(fakeSendDedup.structured.messageId).toBe(fakeSend.structured.messageId);
      expect("deduplicated" in fakeSendDedup.structured).toBe(false);

      // 10. t3_thread_list (by_project)
      const listThreadsFix = loadToolFixture("t3_thread_list");
      const listThreadsEx = getExchange(listThreadsFix, "by_project");
      const listThreadsArgs = {
        ...(structuredClone(listThreadsEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeListThreads = await caller.callToolEnvelope("t3_thread_list", listThreadsArgs);
      verifyExchange(listThreadsFix, listThreadsEx, listThreadsArgs, fakeListThreads.envelope, fakeListThreads.structured);
      expect(fakeListThreads.structured.projectId).toBe(projectId);
      expect(fakeListThreads.structured.total).toBe(2);

      // 11. t3_pending_request (list_empty, list_non_empty, read) + t3_thread_read.activity_waiting_request
      const pendFix = loadToolFixture("t3_pending_request");
      const listEmptyEx = getExchange(pendFix, "list_empty");
      const listEmptyArgs = {
        ...(structuredClone(listEmptyEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakePendEmpty = await caller.callToolEnvelope("t3_pending_request", listEmptyArgs);
      verifyExchange(pendFix, listEmptyEx, listEmptyArgs, fakePendEmpty.envelope, fakePendEmpty.structured);

      const qLaunch = await caller.callToolEnvelope("t3_thread_launch", {
        projectId,
        title: "fixture-pending-question",
        modelSelection: { provider: "antigravity", model: "gemini-4-neon" },
        runtimeMode: "full-access",
        interactionMode: "default",
        message: "Ask proceed question.",
      });
      const qThreadId = String(qLaunch.structured.threadId);
      const recordedReadResp = (getExchange(pendFix, "read").response.structuredContent as {
        requestId: string;
        questions: Array<{
          id: string;
          header: string;
          question: string;
          options: Array<{ label: string; description: string; value: string }>;
          required: boolean;
        }>;
      });
      // Seed exact recorded waiting-request activity item sequence (user_message, command_execution, dynamic_tool pending, user_input_request waiting)
      fakeT3.setThreadState(qThreadId, {
        status: "running",
        pendingRequestCount: 1,
        activityItems: [
          {
            type: "user_message",
            status: "completed",
            title: null,
            text: "Ask proceed question.",
            messageId: qThreadId,
            createdBy: "agent",
            creationSource: "mcp",
          },
          {
            type: "command_execution",
            status: "completed",
            title: "Workspace ready",
            text: "$ Preparing workspace\nWorkspace preparation completed.",
          },
          {
            type: "dynamic_tool",
            status: "pending",
            title: "Run ask_question",
            text: JSON.stringify({ toolName: "Run ask_question", input: { questions: recordedReadResp.questions } }, null, 2),
          },
          {
            type: "user_input_request",
            status: "waiting",
            title: null,
            text: JSON.stringify(recordedReadResp.questions, null, 2),
          },
        ],
        pendingRequests: [
          {
            requestId: "fake-runtime-request-1",
            questions: recordedReadResp.questions,
          },
        ],
      });

      const listNonEmptyEx = getExchange(pendFix, "list_non_empty");
      const listNonEmptyArgs = {
        ...(structuredClone(listNonEmptyEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
      };
      const fakePendList = await caller.callToolEnvelope("t3_pending_request", listNonEmptyArgs);
      verifyExchange(pendFix, listNonEmptyEx, listNonEmptyArgs, fakePendList.envelope, fakePendList.structured);
      const pendingReqId = (fakePendList.structured.requestIds as string[])[0]!;

      const pendReadEx = getExchange(pendFix, "read");
      const pendReadArgs = {
        ...(structuredClone(pendReadEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
        requestId: pendingReqId,
      };
      const fakePendRead = await caller.callToolEnvelope("t3_pending_request", pendReadArgs);
      verifyExchange(pendFix, pendReadEx, pendReadArgs, fakePendRead.envelope, fakePendRead.structured);
      expect(fakePendRead.structured.requestId).toBe(pendingReqId);

      const actWaitingEx = getExchange(readFix, "activity_waiting_request");
      const actWaitingArgs = {
        ...(structuredClone(actWaitingEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
      };
      const fakeActWaiting = await caller.callToolEnvelope("t3_thread_read", actWaitingArgs);
      // Exact positional + discriminator match on ALL 4 recorded waiting activity variants (no relaxed length!)
      verifyExchange(readFix, actWaitingEx, actWaitingArgs, fakeActWaiting.envelope, fakeActWaiting.structured, {
        arrayDiscriminatorAtPath: new Map([
          ["t3_thread_read.activity_waiting_request.structuredContent.items", ["type", "status"]],
        ]),
      });
      expect((fakeActWaiting.structured.thread as Record<string, unknown>).pendingRequestCount).toBe(1);

      // 12. t3_thread_interrupt (no_active_run, active_run)
      const intFix = loadToolFixture("t3_thread_interrupt");
      const intIdleEx = getExchange(intFix, "no_active_run");
      const intIdleArgs = {
        ...(structuredClone(intIdleEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakeIntIdle = await caller.callToolEnvelope("t3_thread_interrupt", intIdleArgs);
      verifyExchange(intFix, intIdleEx, intIdleArgs, fakeIntIdle.envelope, fakeIntIdle.structured);
      expect(fakeIntIdle.structured.status).toBe("no_active_run");

      const intActiveEx = getExchange(intFix, "active_run");
      const intActiveArgs = {
        ...(structuredClone(intActiveEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
      };
      const fakeIntActive = await caller.callToolEnvelope("t3_thread_interrupt", intActiveArgs);
      verifyExchange(intFix, intActiveEx, intActiveArgs, fakeIntActive.envelope, fakeIntActive.structured);
      expect(fakeIntActive.structured.status).toBe("interrupt_requested");
      expect(fakeIntActive.structured.runId).toBe(qLaunch.structured.runId);

      // 13. t3_project_delete (force_delete)
      const projDelFix = loadToolFixture("t3_project_delete");
      const projDelEx = getExchange(projDelFix, "force_delete");
      const projDelArgs = {
        ...(structuredClone(projDelEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeProjDel = await caller.callToolEnvelope("t3_project_delete", projDelArgs);
      verifyExchange(projDelFix, projDelEx, projDelArgs, fakeProjDel.envelope, fakeProjDel.structured);
      expect(fakeProjDel.structured.id).toBe(projectId);
      expect(typeof fakeProjDel.structured.deletedAt).toBe("string");
      expect("deleted" in fakeProjDel.structured).toBe(false);

      // Assert EVERY exchange across EVERY fixture file in manifest.tools was verified
      const expectedExchanges = new Set<string>();
      for (const tool of manifest.tools) {
        const doc = loadToolFixture(tool);
        for (const ex of doc.exchanges) {
          expectedExchanges.add(`${tool}:${ex.name}`);
        }
      }
      expect([...covered].sort()).toEqual([...expectedExchanges].sort());
    } finally {
      await caller.close();
      fakeT3.stop();
    }
  });
});
