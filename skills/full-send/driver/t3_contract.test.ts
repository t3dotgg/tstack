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

function jsonKind(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  return typeof v;
}

/**
 * Recursive shape comparison: asserts exact same own keys (no missing/extra keys),
 * exact same JSON types (`null` / `array` / `object` / primitive), exact array lengths,
 * and identical nesting — without normalizing or guessing volatile values.
 */
export function assertSameShape(real: unknown, fake: unknown, path = "$"): void {
  const mismatches: string[] = [];
  const walk = (r: unknown, f: unknown, p: string): void => {
    const rk = jsonKind(r);
    const fk = jsonKind(f);
    if (rk !== fk) {
      mismatches.push(`${p}: type mismatch (real=${rk}, fake=${fk})`);
      return;
    }
    if (rk === "array") {
      const rArr = r as ReadonlyArray<unknown>;
      const fArr = f as ReadonlyArray<unknown>;
      if (rArr.length !== fArr.length) {
        mismatches.push(`${p}: array length mismatch (real=${rArr.length}, fake=${fArr.length})`);
        return;
      }
      for (let i = 0; i < rArr.length; i += 1) {
        walk(rArr[i], fArr[i], `${p}[${i}]`);
      }
      return;
    }
    if (rk === "object") {
      const rObj = r as Record<string, unknown>;
      const fObj = f as Record<string, unknown>;
      const rKeys = Object.keys(rObj).sort();
      const fKeys = Object.keys(fObj).sort();
      for (const k of rKeys) {
        if (!Object.prototype.hasOwnProperty.call(fObj, k)) {
          mismatches.push(`${p}.${k}: missing in fake response`);
        }
      }
      for (const k of fKeys) {
        if (!Object.prototype.hasOwnProperty.call(rObj, k)) {
          mismatches.push(`${p}.${k}: unexpected extra key in fake response`);
        }
      }
      for (const k of rKeys) {
        if (Object.prototype.hasOwnProperty.call(fObj, k)) {
          walk(rObj[k], fObj[k], `${p}.${k}`);
        }
      }
    }
  };
  walk(real, fake, path);
  if (mismatches.length > 0) {
    throw new Error(`Shape drift detected for ${path}:\n  - ${mismatches.join("\n  - ")}`);
  }
}

function assertLinkMatchesThreadId(link: unknown, threadId: unknown, label: string): void {
  if (typeof link !== "string" || typeof threadId !== "string" || threadId.length === 0) {
    throw new Error(`Invalid link/threadId for ${label}: link=${JSON.stringify(link)}, threadId=${JSON.stringify(threadId)}`);
  }
  const match = /^https:\/\/app\.t3\.codes\/threads\/[^/\s]+\/([^/\s]+)$/u.exec(link);
  if (!match) {
    throw new Error(`Malformed thread link for ${label}: ${JSON.stringify(link)}`);
  }
  const decodedThreadId = decodeURIComponent(match[1]!);
  if (decodedThreadId !== threadId) {
    throw new Error(
      `Link threadId mismatch for ${label}: link decodes to ${JSON.stringify(decodedThreadId)}, expected ${JSON.stringify(threadId)}`,
    );
  }
}

/**
 * Explicit ID-identity checks: every generated ID echoed in a response must match the exact
 * corresponding ID in the request (and every `link` must decode to its response `threadId`).
 */
export function assertRequestResponseIdBindings(
  replayedArgs: Record<string, unknown>,
  fakeStructured: Record<string, unknown>,
  label: string,
): void {
  const checkEq = (field: string, actual: unknown, expected: unknown): void => {
    if (actual !== expected) {
      throw new Error(
        `Request/response ID mismatch for ${label}.${field}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
      );
    }
  };

  if (typeof replayedArgs.projectId === "string") {
    if (Object.prototype.hasOwnProperty.call(fakeStructured, "projectId")) {
      checkEq("projectId", fakeStructured.projectId, replayedArgs.projectId);
    }
    if (Object.prototype.hasOwnProperty.call(fakeStructured, "id")) {
      checkEq("id", fakeStructured.id, replayedArgs.projectId);
    }
    if (Array.isArray(fakeStructured.threads)) {
      for (let i = 0; i < fakeStructured.threads.length; i += 1) {
        const t = fakeStructured.threads[i] as Record<string, unknown>;
        checkEq(`threads[${i}].projectId`, t.projectId, replayedArgs.projectId);
      }
    }
  }
  if (typeof replayedArgs.threadId === "string") {
    if (Object.prototype.hasOwnProperty.call(fakeStructured, "threadId")) {
      checkEq("threadId", fakeStructured.threadId, replayedArgs.threadId);
    }
    if (typeof fakeStructured.thread === "object" && fakeStructured.thread !== null) {
      checkEq("thread.threadId", (fakeStructured.thread as Record<string, unknown>).threadId, replayedArgs.threadId);
    }
    if (Array.isArray(fakeStructured.items)) {
      for (let i = 0; i < fakeStructured.items.length; i += 1) {
        const item = fakeStructured.items[i] as Record<string, unknown>;
        checkEq(`items[${i}].sourceThreadId`, item.sourceThreadId, replayedArgs.threadId);
      }
    }
  }
  if (typeof replayedArgs.runId === "string" && Object.prototype.hasOwnProperty.call(fakeStructured, "runId")) {
    checkEq("runId", fakeStructured.runId, replayedArgs.runId);
  }
  if (typeof replayedArgs.itemId === "string") {
    const items = Array.isArray(fakeStructured.items) ? (fakeStructured.items as Array<Record<string, unknown>>) : [];
    checkEq("items.length", items.length, 1);
    checkEq("items[0].itemId", items[0]?.itemId, replayedArgs.itemId);
  }
  if (typeof replayedArgs.requestId === "string" && Object.prototype.hasOwnProperty.call(fakeStructured, "requestId")) {
    checkEq("requestId", fakeStructured.requestId, replayedArgs.requestId);
  }
  // Link threadId integrity across root, nested thread, and thread lists
  if (
    Object.prototype.hasOwnProperty.call(fakeStructured, "link") &&
    Object.prototype.hasOwnProperty.call(fakeStructured, "threadId")
  ) {
    assertLinkMatchesThreadId(fakeStructured.link, fakeStructured.threadId, `${label}.link`);
  }
  if (typeof fakeStructured.thread === "object" && fakeStructured.thread !== null) {
    const th = fakeStructured.thread as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(th, "link") && Object.prototype.hasOwnProperty.call(th, "threadId")) {
      assertLinkMatchesThreadId(th.link, th.threadId, `${label}.thread.link`);
    }
  }
  if (Array.isArray(fakeStructured.threads)) {
    for (let i = 0; i < fakeStructured.threads.length; i += 1) {
      const t = fakeStructured.threads[i] as Record<string, unknown>;
      if (Object.prototype.hasOwnProperty.call(t, "link") && Object.prototype.hasOwnProperty.call(t, "threadId")) {
        assertLinkMatchesThreadId(t.link, t.threadId, `${label}.threads[${i}].link`);
      }
    }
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
        if (!Object.prototype.hasOwnProperty.call(obj, reqKey)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }
    const props =
      typeof schema.properties === "object" && schema.properties !== null
        ? (schema.properties as Record<string, Record<string, unknown>>)
        : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(obj, k)) {
        errors.push(...validateAgainstJsonSchema(obj[k], propSchema, `${path}.${k}`));
      }
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          errors.push(`${path}.${k}: additionalProperties=false forbids key '${k}'`);
        }
      }
    } else if (typeof schema.additionalProperties === "object" && schema.additionalProperties !== null) {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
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
  test("exact manifest/tool/exchange inventories, zero secrets/PII across serialized fixtures, and sanitizer redacts sensitive data", () => {
    const manifest = loadManifest();
    const initFix = loadToolFixture("initialize");
    const initHandshake = getExchange(initFix, "handshake");
    const handshakeInfo = initHandshake.response.serverInfo as { version: string };

    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.t3ServerVersion).toBe(handshakeInfo.version);
    expect(manifest.mcpProtocolVersion).toBe(initHandshake.response.protocolVersion as string);
    expect(manifest.tools).toEqual(EXPECTED_FIXTURE_TOOLS);

    const diskFiles = readdirSync(FIXTURE_DIR).sort();
    expect(diskFiles).toEqual(["manifest.json", ...EXPECTED_FIXTURE_TOOLS.map((t) => `${t}.json`)].sort());

    const extraForbidden = ["bhamlin", "bretthamlin", "t3dotgg"];
    for (const tool of EXPECTED_FIXTURE_TOOLS) {
      const rawFileText = readFileSync(join(FIXTURE_DIR, `${tool}.json`), "utf8");
      const doc = JSON.parse(rawFileText) as ToolFixtureFile;
      expect(doc.schemaVersion).toBe(1);
      expect(doc.tool).toBe(tool);
      expect(doc.exchanges.map((e) => e.name)).toEqual([...REQUIRED_RECORDED_EXCHANGES[tool]!]);
      expect(findFixtureSanitizationViolations(rawFileText, extraForbidden)).toEqual([]);
    }

    // Verify every driver-called tool matches the exact audited inventory.
    expect(discoverDriverCalledTools()).toEqual(EXPECTED_DRIVER_TOOLS);

    const sensitiveSample = {
      refresh_token: "rt_superSecretRefreshToken999999",
      accessToken: "opaqueAccessTokenValue12345",
      sessionToken: "opaqueSessionTokenValue67890",
      _meta: {
        authorization: { value: "opaqueNestedAuthHeader999" },
      },
      prefixedJsonText: 'Response body: {"accessToken":"opaquePrefixedAccessVal777"}',
      prefixedNestedAuthText:
        'Debug envelope: {"authorization":{"value":"opaquePrefixedObjAuth888"},"tokens":["ok"],"secret":["opaquePrefixedArrSec999"]}',
      nestedJsonPayload: JSON.stringify({
        refresh_token: "opaqueNestedRefreshVal98765",
        accessToken: "opaqueNestedAccessVal54321",
      }),
      keyedByEmail: {
        "owner.key@example.org": { token: "opaqueUnderEmailKey444" },
      },
      auth: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdef1234567890",
      email: "alice.operator@example.org",
      homePath: "/Users/alice/secret-workspace/repo",
      optPath: "/opt/internal-tool/bin/run",
      volPath: "/Volumes/External/dev/repo",
      operatorNote: "Run started by AliceOperator",
    };
    const rawViolations = findFixtureSanitizationViolations(JSON.stringify(sensitiveSample), ["AliceOperator"]);
    const violationPaths = rawViolations.map((v) => v.path);
    expect(violationPaths).toContain("$.accessToken");
    expect(violationPaths).toContain("$.sessionToken");
    expect(violationPaths).toContain("$._meta.authorization.value");
    expect(violationPaths).toContain("$.prefixedJsonText<embedded-json[0]>.accessToken");
    expect(violationPaths).toContain("$.prefixedNestedAuthText<embedded-json[0]>.authorization.value");
    expect(violationPaths).toContain("$.prefixedNestedAuthText<embedded-json[0]>.secret[0]");
    expect(violationPaths).toContain("$.nestedJsonPayload<json>.refresh_token");
    expect(violationPaths).toContain("$.nestedJsonPayload<json>.accessToken");
    expect(violationPaths).toContain("$.keyedByEmail<key>");
    expect(violationPaths).toContain("$.keyedByEmail.[REDACTED_KEY].token");
    const violationText = JSON.stringify(rawViolations);
    for (const secret of [
      "rt_superSecretRefreshToken999999",
      "opaqueAccessTokenValue12345",
      "opaqueSessionTokenValue67890",
      "opaqueNestedAuthHeader999",
      "opaquePrefixedAccessVal777",
      "opaquePrefixedObjAuth888",
      "opaquePrefixedArrSec999",
      "opaqueUnderEmailKey444",
      "opaqueNestedRefreshVal98765",
      "opaqueNestedAccessVal54321",
      "owner.key@example.org",
      "alice.operator@example.org",
      "AliceOperator",
      "/opt/internal-tool",
    ]) {
      expect(violationText).not.toContain(secret);
    }

    const sanitizer = new FixtureSanitizer(["/Users/alice/secret-workspace"], ["AliceOperator"]);
    const scrubbed = sanitizer.sanitizeValue({
      ...sensitiveSample,
      msgId: "message:provider:codex:native-item:msg_deadbeef12345678",
      link: "https://app.t3.codes/threads/11111111-2222-4333-8444-555555555555/mcp%3Alaunch%3Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }) as Record<string, unknown>;
    expect(scrubbed.refresh_token).toBe("[REDACTED]");
    expect(scrubbed.accessToken).toBe("[REDACTED]");
    expect(scrubbed.sessionToken).toBe("[REDACTED]");
    expect((scrubbed._meta as { authorization: { value: string } }).authorization.value).toBe("[REDACTED]");
    expect(scrubbed.prefixedJsonText).toBe('Response body: {"accessToken":"[REDACTED]"}');
    expect(scrubbed.prefixedNestedAuthText).toBe(
      'Debug envelope: {"authorization":{"value":"[REDACTED]"},"tokens":["ok"],"secret":["[REDACTED]"]}',
    );
    expect(JSON.parse(String(scrubbed.nestedJsonPayload))).toEqual({
      refresh_token: "[REDACTED]",
      accessToken: "[REDACTED]",
    });
    expect(scrubbed.keyedByEmail).toEqual({ "[REDACTED_EMAIL]": { token: "[REDACTED]" } });
    expect(scrubbed.auth).toBe("Bearer [REDACTED]");
    expect(scrubbed.email).toBe("[REDACTED_EMAIL]");
    expect(scrubbed.homePath).toBe("/tmp/t3-fixture-workspace/repo");
    expect(scrubbed.optPath).toBe("/tmp/t3-fixture-workspace");
    expect(scrubbed.volPath).toBe("/tmp/t3-fixture-workspace");
    expect(scrubbed.operatorNote).toBe("Run started by [REDACTED_OPERATOR]");
    expect(scrubbed.msgId).toBe("message:provider:fixture-msg-1");
    expect(scrubbed.link).toBe("https://app.t3.codes/threads/fixture-env-1/mcp%3Alaunch%3Afixture-thread-1");
    expect(findFixtureSanitizationViolations(JSON.stringify(scrubbed), ["alice", "AliceOperator"])).toEqual([]);

    // Verify observed envelope sanitizer preserves unknown envelope fields and extra content blocks verbatim.
    const rawEnvelope = {
      content: [
        { type: "text", text: JSON.stringify({ id: "mcp:11111111-2222-4333-8444-555555555555", accessToken: "secret-123" }) },
        { type: "resource", uri: "file:///Users/alice/secret-workspace/doc.md" },
      ],
      structuredContent: { id: "mcp:11111111-2222-4333-8444-555555555555", accessToken: "secret-123" },
      isError: false,
      _meta: { traceId: "trace-1", authorization: { value: "secret-456" } },
    };
    const scrubbedEnv = sanitizeObservedEnvelope(rawEnvelope, sanitizer);
    expect(Object.keys(scrubbedEnv).sort()).toEqual(["_meta", "content", "isError", "structuredContent"]);
    expect((scrubbedEnv.content as unknown[]).length).toBe(2);
    expect((scrubbedEnv._meta as { authorization: { value: string } }).authorization.value).toBe("[REDACTED]");
    expect((scrubbedEnv.structuredContent as Record<string, unknown>).accessToken).toBe("[REDACTED]");
    expect(findFixtureSanitizationViolations(JSON.stringify(scrubbedEnv), ["alice", "AliceOperator"])).toEqual([]);
  });

  test("shape comparator, ID bindings, and schema validator catch drift: missing/extra keys, wrong nesting, array vs object, ID/link mismatches, and bounds", () => {
    const real = {
      thread: { threadId: "t-1", pendingRequestCount: 0 },
      items: [{ itemId: "i-1", type: "user_message" }],
      nextPosition: 0,
    };
    expect(() => assertSameShape(real, structuredClone(real), "case")).not.toThrow();
    expect(() => assertSameShape(real, { ...real, extraFakeField: true }, "case")).toThrow(/unexpected extra key/u);
    expect(() =>
      assertSameShape(real, { thread: { threadId: "t-1" }, items: real.items, nextPosition: 0 }, "case"),
    ).toThrow(/missing in fake response/u);
    expect(() =>
      assertSameShape(real, { ...real, items: { itemId: "i-1", type: "user_message" } }, "case"),
    ).toThrow(/type mismatch \(real=array, fake=object\)/u);
    expect(() => assertSameShape(real, { ...real, items: [] }, "case")).toThrow(/array length mismatch/u);

    // Request/response ID bindings & link decoding catch mismatched threadId, runId, itemId, and link!
    expect(() =>
      assertRequestResponseIdBindings(
        { threadId: "t-req", runId: "r-req" },
        { threadId: "t-other", runId: "r-req" },
        "wait",
      ),
    ).toThrow(/Request\/response ID mismatch for wait\.threadId/u);
    expect(() =>
      assertRequestResponseIdBindings(
        { threadId: "t-req", runId: "r-req" },
        { threadId: "t-req", runId: "r-other" },
        "wait",
      ),
    ).toThrow(/Request\/response ID mismatch for wait\.runId/u);
    expect(() =>
      assertRequestResponseIdBindings(
        { threadId: "t-req", itemId: "item-req" },
        { thread: { threadId: "t-req" }, items: [{ sourceThreadId: "t-req", itemId: "item-other" }] },
        "cont",
      ),
    ).toThrow(/Request\/response ID mismatch for cont\.items\[0\]\.itemId/u);
    expect(() =>
      assertRequestResponseIdBindings(
        { threadId: "t-req" },
        { threadId: "t-req", link: "https://app.t3.codes/threads/env-1/t-wrong" },
        "send",
      ),
    ).toThrow(/Link threadId mismatch/u);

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

  test("fake_t3.ts matches the exact shape, schemas, and ID bindings of every recorded real T3 fixture exchange", async () => {
    const manifest = loadManifest();
    const covered = new Set<string>();
    const verifyExchange = (
      fixture: ToolFixtureFile,
      ex: RecordedExchange,
      replayedArgs: Record<string, unknown>,
      fakeEnvelope: Record<string, unknown>,
      fakeStructured: Record<string, unknown>,
    ) => {
      covered.add(`${fixture.tool}:${ex.name}`);
      if (fixture.inputSchema) {
        expect(
          validateAgainstJsonSchema(ex.request.params.arguments, fixture.inputSchema, `${fixture.tool}.${ex.name}.recordedReq`),
        ).toEqual([]);
        expect(validateAgainstJsonSchema(replayedArgs, fixture.inputSchema, `${fixture.tool}.${ex.name}.replayedReq`)).toEqual(
          [],
        );
      }
      if (fixture.outputSchema) {
        expect(
          validateAgainstJsonSchema(fakeStructured, fixture.outputSchema, `${fixture.tool}.${ex.name}.outputSchema`),
        ).toEqual([]);
      }
      assertRequestResponseIdBindings(replayedArgs, fakeStructured, `${fixture.tool}.${ex.name}`);
      assertSameShape(ex.response, fakeEnvelope, `${fixture.tool}.${ex.name}`);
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

    // Seed a distinct pre-submit defaultOutput so completed_with_output proves t3_submit_output stored {"ok":true}!
    const fakeT3 = startFakeT3Server({
      capabilities: recordedCaps,
      requireRegisteredProject: true,
      projectListPageSize: 2,
      defaultOutput: { ok: false, preSubmitSentinel: true },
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
      assertSameShape(initEx.response, fakeInit, "initialize.handshake");
      covered.add("initialize:handshake");

      // 2. orchestrator_capabilities (exact deep equality on non-volatile capabilities)
      const capsArgs = structuredClone(capsEx.request.params.arguments as Record<string, unknown>);
      const fakeCaps = await caller.callToolEnvelope("orchestrator_capabilities", capsArgs);
      verifyExchange(capsFix, capsEx, capsArgs, fakeCaps.envelope, fakeCaps.structured);
      expect(fakeCaps.structured).toEqual(capsEx.response.structuredContent as Record<string, unknown>);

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

      // 5. t3_thread_launch (idle, deduplicated_replay, active)
      const launchFix = loadToolFixture("t3_thread_launch");
      const idleLaunchEx = getExchange(launchFix, "idle");
      const idleLaunchArgs = {
        ...(structuredClone(idleLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeIdleLaunch = await caller.callToolEnvelope("t3_thread_launch", idleLaunchArgs);
      verifyExchange(launchFix, idleLaunchEx, idleLaunchArgs, fakeIdleLaunch.envelope, fakeIdleLaunch.structured);
      const idleThreadId = String(fakeIdleLaunch.structured.threadId);

      const dedupLaunchEx = getExchange(launchFix, "deduplicated_replay");
      const dedupLaunchArgs = {
        ...(structuredClone(dedupLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeDedupLaunch = await caller.callToolEnvelope("t3_thread_launch", dedupLaunchArgs);
      verifyExchange(launchFix, dedupLaunchEx, dedupLaunchArgs, fakeDedupLaunch.envelope, fakeDedupLaunch.structured);
      expect(fakeDedupLaunch.structured.threadId).toBe(idleThreadId);

      const activeLaunchEx = getExchange(launchFix, "active");
      const activeLaunchArgs = {
        ...(structuredClone(activeLaunchEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeActiveLaunch = await caller.callToolEnvelope("t3_thread_launch", activeLaunchArgs);
      verifyExchange(launchFix, activeLaunchEx, activeLaunchArgs, fakeActiveLaunch.envelope, fakeActiveLaunch.structured);
      const activeThreadId = String(fakeActiveLaunch.structured.threadId);
      const activeRunId = String(fakeActiveLaunch.structured.runId);

      // 6. t3_submit_output: (a) wire external_client_rejected (-32602), (b) observed_in_thread_activity
      const submitFix = loadToolFixture("t3_submit_output");
      expect(submitFix.inputSchema).toBeUndefined();
      expect(submitFix.outputSchema).toBeUndefined();

      const extSubmitEx = getExchange(submitFix, "external_client_rejected");
      expect(extSubmitEx.source).toBe("wire");
      expect(extSubmitEx.responseKind).toBe("jsonrpc_error");
      const extSubmitArgs = structuredClone(extSubmitEx.request.params.arguments as Record<string, unknown>);
      const fakeExtSubmitErr = await caller.callToolExpectRpcError("t3_submit_output", extSubmitArgs);
      assertSameShape(extSubmitEx.response, fakeExtSubmitErr, "t3_submit_output.external_client_rejected");
      expect(fakeExtSubmitErr.error).toEqual(extSubmitEx.response.error as Record<string, unknown>);
      covered.add("t3_submit_output:external_client_rejected");

      const submitEx = getExchange(submitFix, "observed_in_thread_activity");
      expect(submitEx.source).toBe("activity_observed");
      expect(submitEx.responseKind).toBe("activity_observed");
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

      const submitArgs = structuredClone(submitEx.request.params.arguments as Record<string, unknown>);
      const fakeSubmitCall = await caller.callToolEnvelope("t3_submit_output", submitArgs, {
        "x-t3-thread-id": activeThreadId,
      });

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

      // 7. t3_thread_wait (idle, timed_out, completed_with_output)
      const waitFix = loadToolFixture("t3_thread_wait");
      const assertWaitFlagsMatch = (expectedStructured: Record<string, unknown>, actualStructured: Record<string, unknown>) => {
        expect(actualStructured.status).toBe(expectedStructured.status);
        expect(actualStructured.timedOut).toBe(expectedStructured.timedOut);
      };
      const idleWaitEx = getExchange(waitFix, "idle");
      const idleWaitArgs = {
        ...(structuredClone(idleWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakeIdleWait = await caller.callToolEnvelope("t3_thread_wait", idleWaitArgs);
      verifyExchange(waitFix, idleWaitEx, idleWaitArgs, fakeIdleWait.envelope, fakeIdleWait.structured);
      assertWaitFlagsMatch(idleWaitEx.response.structuredContent as Record<string, unknown>, fakeIdleWait.structured);

      const timeoutWaitEx = getExchange(waitFix, "timed_out");
      const timeoutWaitArgs = {
        ...(structuredClone(timeoutWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      };
      fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "starting" });
      const fakeTimeoutWait = await caller.callToolEnvelope("t3_thread_wait", timeoutWaitArgs);
      verifyExchange(waitFix, timeoutWaitEx, timeoutWaitArgs, fakeTimeoutWait.envelope, fakeTimeoutWait.structured);
      assertWaitFlagsMatch(timeoutWaitEx.response.structuredContent as Record<string, unknown>, fakeTimeoutWait.structured);

      const completedWaitEx = getExchange(waitFix, "completed_with_output");
      const completedWaitArgs = {
        ...(structuredClone(completedWaitEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      };
      const fakeCompletedWait = await caller.callToolEnvelope("t3_thread_wait", completedWaitArgs);
      verifyExchange(waitFix, completedWaitEx, completedWaitArgs, fakeCompletedWait.envelope, fakeCompletedWait.structured);
      assertWaitFlagsMatch(
        completedWaitEx.response.structuredContent as Record<string, unknown>,
        fakeCompletedWait.structured,
      );
      expect(fakeCompletedWait.structured.output).toEqual(
        (completedWaitEx.response.structuredContent as { output: unknown }).output,
      );

      // Verify t3_submit_output observed shape + exact cross-call IDs + stored output!
      expect(fakeSubmitCall.structured.runId).toBe(activeRunId);
      expect(fakeSubmitItem!.sourceThreadId).toBe(activeThreadId);
      expect(fakeSubmitItem!.runId).toBe(activeRunId);
      const fakeSubmitParsed = JSON.parse(String(fakeSubmitItem!.text)) as {
        toolName?: unknown;
        output?: { runId?: unknown };
      };
      expect(fakeSubmitParsed.toolName).toBe("t3-code.t3_submit_output");
      expect(fakeSubmitParsed.output?.runId).toBe(activeRunId);
      assertSameShape(
        submitEx.response,
        {
          toolOutput: fakeSubmitCall.structured,
          activityItem: fakeSubmitItem!,
          parsedText: fakeSubmitParsed,
          waitOutput: fakeCompletedWait.structured.output,
        },
        "t3_submit_output.observed_in_thread_activity",
      );
      covered.add("t3_submit_output:observed_in_thread_activity");

      // 8. t3_thread_read (all 5 active-thread views/paginations replaying recorded args verbatim)
      const assertReadPagingMatches = (expectedStructured: Record<string, unknown>, actualStructured: Record<string, unknown>) => {
        expect(actualStructured.nextPosition).toBe(expectedStructured.nextPosition);
        expect(actualStructured.hasMore).toBe(expectedStructured.hasMore);
        expect(actualStructured.earlierPosition).toBe(expectedStructured.earlierPosition);
        const expItems = expectedStructured.items as Array<Record<string, unknown>>;
        const actItems = actualStructured.items as Array<Record<string, unknown>>;
        expect(actItems.map((i) => [i.position, i.type, i.status, i.textTruncated, i.nextTextOffset])).toEqual(
          expItems.map((i) => [i.position, i.type, i.status, i.textTruncated, i.nextTextOffset]),
        );
        for (let i = 0; i < expItems.length; i += 1) {
          if (expItems[i]!.textTruncated === true) {
            expect(actItems[i]!.text).toBe(expItems[i]!.text);
          }
        }
      };

      for (const exchangeName of [
        "messages_default",
        "activity_after_position",
        "activity_default",
        "activity_before_position",
        "activity_item_continuation",
      ] as const) {
        const ex = getExchange(readFix, exchangeName);
        const args: Record<string, unknown> = {
          ...(structuredClone(ex.request.params.arguments) as Record<string, unknown>),
          threadId: activeThreadId,
        };
        if (exchangeName === "activity_item_continuation") {
          args.itemId = String(fakeSubmitItem!.itemId);
        }
        const fakeResp = await caller.callToolEnvelope("t3_thread_read", args);
        verifyExchange(readFix, ex, args, fakeResp.envelope, fakeResp.structured);
        assertReadPagingMatches(ex.response.structuredContent as Record<string, unknown>, fakeResp.structured);
      }

      // 9. t3_thread_send (queue + deduplicated_replay)
      const sendFix = loadToolFixture("t3_thread_send");
      const sendQueueEx = getExchange(sendFix, "queue");
      const sendQueueArgs = {
        ...(structuredClone(sendQueueEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeSend = await caller.callToolEnvelope("t3_thread_send", sendQueueArgs);
      verifyExchange(sendFix, sendQueueEx, sendQueueArgs, fakeSend.envelope, fakeSend.structured);

      const sendDedupEx = getExchange(sendFix, "deduplicated_replay");
      const sendDedupArgs = {
        ...(structuredClone(sendDedupEx.request.params.arguments) as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeSendDedup = await caller.callToolEnvelope("t3_thread_send", sendDedupArgs);
      verifyExchange(sendFix, sendDedupEx, sendDedupArgs, fakeSendDedup.envelope, fakeSendDedup.structured);
      expect(fakeSendDedup.structured.runId).toBe(fakeSend.structured.runId);
      expect(fakeSendDedup.structured.messageId).toBe(fakeSend.structured.messageId);

      // 10. t3_thread_list (by_project)
      const listThreadsFix = loadToolFixture("t3_thread_list");
      const listThreadsEx = getExchange(listThreadsFix, "by_project");
      const listThreadsArgs = {
        ...(structuredClone(listThreadsEx.request.params.arguments) as Record<string, unknown>),
        projectId,
      };
      const fakeListThreads = await caller.callToolEnvelope("t3_thread_list", listThreadsArgs);
      verifyExchange(listThreadsFix, listThreadsEx, listThreadsArgs, fakeListThreads.envelope, fakeListThreads.structured);
      const listedThreads = fakeListThreads.structured.threads as Array<{ threadId: string; latestRunId: string | null }>;
      expect(listedThreads.map((t) => t.threadId)).toEqual([activeThreadId, idleThreadId]);
      expect(listedThreads[0]!.latestRunId).toBe(fakeSend.structured.runId as string);
      expect(listedThreads[1]!.latestRunId).toBeNull();

      // 11. t3_pending_request (list_empty, list_non_empty, read) + t3_thread_read.activity_waiting_request
      const pendFix = loadToolFixture("t3_pending_request");
      const listEmptyEx = getExchange(pendFix, "list_empty");
      const listEmptyArgs = {
        ...(structuredClone(listEmptyEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakePendEmpty = await caller.callToolEnvelope("t3_pending_request", listEmptyArgs);
      verifyExchange(pendFix, listEmptyEx, listEmptyArgs, fakePendEmpty.envelope, fakePendEmpty.structured);

      const actWaitingEx = getExchange(readFix, "activity_waiting_request");
      const recordedWaitingStructured = actWaitingEx.response.structuredContent as {
        thread: { title: string; status: string; providerInstanceId: string; model: string; pendingRequestCount: number };
        items: Array<Record<string, unknown>>;
      };
      const qLaunch = await caller.callToolEnvelope("t3_thread_launch", {
        projectId,
        title: recordedWaitingStructured.thread.title,
        modelSelection: {
          provider: recordedWaitingStructured.thread.providerInstanceId,
          model: recordedWaitingStructured.thread.model,
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        message: String(recordedWaitingStructured.items[0]!.text),
      });
      const qThreadId = String(qLaunch.structured.threadId);
      const recordedReadResp = getExchange(pendFix, "read").response.structuredContent as {
        requestId: string;
        questions: Array<{
          id: string;
          header: string;
          question: string;
          options: Array<{ label: string; description: string; value: string }>;
          required: boolean;
        }>;
      };
      fakeT3.setThreadState(qThreadId, {
        status: recordedWaitingStructured.thread.status,
        pendingRequestCount: recordedWaitingStructured.thread.pendingRequestCount,
        activityItems: recordedWaitingStructured.items.map((item) => ({
          type: String(item.type),
          status: String(item.status),
          title: (item.title as string | null) ?? null,
          text: String(item.text ?? ""),
          messageId: item.messageId === null ? null : qThreadId,
          createdBy: (item.createdBy as "user" | "agent" | "system" | null) ?? null,
          creationSource: (item.creationSource as "web" | "mobile" | "mcp" | "provider" | "server" | null) ?? null,
        })),
        pendingRequests: [
          {
            requestId: "fake-runtime-request-1",
            questions: structuredClone(recordedReadResp.questions),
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

      const actWaitingArgs = {
        ...(structuredClone(actWaitingEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
      };
      const fakeActWaiting = await caller.callToolEnvelope("t3_thread_read", actWaitingArgs);
      verifyExchange(readFix, actWaitingEx, actWaitingArgs, fakeActWaiting.envelope, fakeActWaiting.structured);
      assertReadPagingMatches(actWaitingEx.response.structuredContent as Record<string, unknown>, fakeActWaiting.structured);

      // 12. t3_thread_interrupt (no_active_run, active_run)
      const intFix = loadToolFixture("t3_thread_interrupt");
      const intIdleEx = getExchange(intFix, "no_active_run");
      const intIdleArgs = {
        ...(structuredClone(intIdleEx.request.params.arguments) as Record<string, unknown>),
        threadId: idleThreadId,
      };
      const fakeIntIdle = await caller.callToolEnvelope("t3_thread_interrupt", intIdleArgs);
      verifyExchange(intFix, intIdleEx, intIdleArgs, fakeIntIdle.envelope, fakeIntIdle.structured);

      const intActiveEx = getExchange(intFix, "active_run");
      const intActiveArgs = {
        ...(structuredClone(intActiveEx.request.params.arguments) as Record<string, unknown>),
        threadId: qThreadId,
      };
      const fakeIntActive = await caller.callToolEnvelope("t3_thread_interrupt", intActiveArgs);
      verifyExchange(intFix, intActiveEx, intActiveArgs, fakeIntActive.envelope, fakeIntActive.structured);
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
