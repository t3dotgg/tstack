import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { startFakeT3Server } from "./fake_t3.ts";
import {
  FixtureSanitizer,
  findFixtureSanitizationViolations,
  type FixtureManifest,
  type RecordedExchange,
  type ToolFixtureFile,
} from "./record_t3_fixtures.ts";
import { McpClient } from "./t3.ts";

const DRIVER_DIR = resolve(dirname(import.meta.path));
const FIXTURE_DIR = join(DRIVER_DIR, "fixtures", "t3");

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
  /** Keys whose array elements should all match the union of element shapes seen in the fixture array (e.g. providers, items). */
  readonly relaxedArrayLengthPaths?: ReadonlySet<string>;
  /** Paths where optional keys (present on only some real entries, like model.label / model.options) may vary per element. */
  readonly optionalKeysAtPath?: ReadonlyMap<string, ReadonlySet<string>>;
  /** Paths whose field key MUST exist, and whose value may be either null or the schema-allowed primitive type across heterogeneous items. */
  readonly nullableTypeAtPath?: ReadonlyMap<string, string>;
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
    if (allowedNullableKind && ((rk === "null" && fk === allowedNullableKind) || (fk === "null" && rk === allowedNullableKind))) {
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
    const normalizedPath = path.replace(/\[\d+\]/gu, "[]");
    const relaxed = opts.relaxedArrayLengthPaths?.has(normalizedPath) ?? false;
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
    if (!relaxed && rArr.length !== fArr.length) {
      out.push(`${path}: array length mismatch (real=${rArr.length}, fake=${fArr.length})`);
      return;
    }
    const compareCount = relaxed ? fArr.length : rArr.length;
    for (let i = 0; i < compareCount; i += 1) {
      const fElem = fArr[i];
      if (!relaxed) {
        collectShapeMismatches(rArr[i], fElem, `${path}[${i}]`, opts, out);
      } else {
        // Every element produced by fake must match at least one recorded element shape from real.
        let matched = false;
        let bestErrs: string[] | undefined;
        for (const rElem of rArr) {
          const errs: string[] = [];
          collectShapeMismatches(rElem, fElem, `${path}[${i}]`, opts, errs);
          if (errs.length === 0) {
            matched = true;
            break;
          }
          if (!bestErrs || errs.length < bestErrs.length) {
            bestErrs = errs;
          }
        }
        if (!matched && bestErrs) {
          out.push(...bestErrs);
        }
      }
    }
    return;
  }
  if (rk === "object") {
    const rObj = real as Record<string, unknown>;
    const fObj = fake as Record<string, unknown>;
    const normalizedPath = path.replace(/\[\d+\]/gu, "[]");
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
    if (typeof value !== "string") errors.push(`${path}: expected string, got ${jsonKind(value)}`);
  } else if (type === "boolean") {
    if (typeof value !== "boolean") errors.push(`${path}: expected boolean, got ${jsonKind(value)}`);
  } else if (type === "integer") {
    if (typeof value !== "number" || !Number.isInteger(value)) {
      errors.push(`${path}: expected integer, got ${jsonKind(value)}`);
    }
  } else if (type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      errors.push(`${path}: expected number, got ${jsonKind(value)}`);
    }
  } else if (type === "array") {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array, got ${jsonKind(value)}`);
      return errors;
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
    if (typeof schema.properties === "object" && schema.properties !== null) {
      const props = schema.properties as Record<string, Record<string, unknown>>;
      for (const [k, propSchema] of Object.entries(props)) {
        if (k in obj) {
          errors.push(...validateAgainstJsonSchema(obj[k], propSchema, `${path}.${k}`));
        }
      }
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${path}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }
  return errors;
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

function discoverDriverCalledTools(): Set<string> {
  const tools = new Set<string>();
  const callToolRe = /\.callTool\(\s*["']([a-z0-9_]+)["']/gu;
  for (const entry of readdirSync(DRIVER_DIR)) {
    if (!entry.endsWith(".ts") || entry.endsWith(".test.ts") || entry === "record_t3_fixtures.ts") continue;
    const src = readFileSync(join(DRIVER_DIR, entry), "utf8");
    for (const match of src.matchAll(callToolRe)) {
      if (match[1]) tools.add(match[1]);
    }
  }
  return tools;
}

describe("T3 MCP real-traffic contract tests", () => {
  test("every recorded fixture file is free of secrets, tokens, emails, and local PII, and FixtureSanitizer scrubs them", () => {
    const manifest = loadManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.t3ServerVersion.length).toBeGreaterThan(0);
    expect(manifest.tools.length).toBeGreaterThanOrEqual(12);

    const extraForbidden = ["bhamlin", "bretthamlin", "t3dotgg"];
    for (const file of readdirSync(FIXTURE_DIR).sort()) {
      const content = readFileSync(join(FIXTURE_DIR, file), "utf8");
      const violations = findFixtureSanitizationViolations(content, extraForbidden);
      expect(violations).toEqual([]);
    }

    const sanitizer = new FixtureSanitizer(["/Users/alice/secret-workspace"]);
    const scrubbed = sanitizer.sanitizeValue({
      auth: "Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.abcdef1234567890",
      email: "alice@example.org",
      path: "/Users/alice/secret-workspace/repo",
      vol: "/Volumes/External/dev/repo",
      msgId: "message:provider:codex:native-item:msg_deadbeef12345678",
      link: "https://app.t3.codes/threads/11111111-2222-4333-8444-555555555555/mcp%3Alaunch%3Aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    }) as Record<string, string>;
    expect(scrubbed.auth).toBe("Bearer [REDACTED]");
    expect(scrubbed.email).toBe("[REDACTED_EMAIL]");
    expect(scrubbed.path).toBe("/tmp/t3-fixture-workspace/repo");
    expect(scrubbed.vol).toBe("/tmp/t3-fixture-workspace");
    expect(scrubbed.msgId).toBe("message:provider:fixture-msg-1");
    expect(scrubbed.link).toBe("https://app.t3.codes/threads/fixture-env-1/mcp%3Alaunch%3Afixture-thread-1");
    expect(findFixtureSanitizationViolations(JSON.stringify(scrubbed), ["alice"])).toEqual([]);
  });

  test("every T3 MCP tool called anywhere in the driver has a recorded fixture", () => {
    const manifest = loadManifest();
    const manifestTools = new Set(manifest.tools);
    const driverTools = discoverDriverCalledTools();
    expect(driverTools.size).toBeGreaterThanOrEqual(11);
    for (const tool of driverTools) {
      expect(manifestTools.has(tool)).toBe(true);
      const doc = loadToolFixture(tool);
      expect(doc.tool).toBe(tool);
      expect(doc.exchanges.length).toBeGreaterThan(0);
    }
  });

  test("shape comparator catches drift: renamed/missing/extra fields, wrong nesting, array vs object, and ID type mismatch", () => {
    const real = {
      thread: { threadId: "t-1", pendingRequestCount: 0 },
      items: [{ itemId: "i-1", text: "hi" }],
      nextPosition: 0,
    };
    expect(() => assertExactShapeMatch(real, structuredClone(real), "identical")).not.toThrow();
    expect(() =>
      assertExactShapeMatch(real, { ...real, extraFakeField: true }, "extra-field"),
    ).toThrow(/unexpected extra field/u);
    expect(() =>
      assertExactShapeMatch(real, { thread: { threadId: "t-1" }, items: real.items, nextPosition: 0 }, "missing-field"),
    ).toThrow(/missing in fake response/u);
    expect(() =>
      assertExactShapeMatch(real, { threadId: "t-1", pendingRequestCount: 0, items: real.items, nextPosition: 0 }, "wrong-nesting"),
    ).toThrow(/missing in fake response/u);
    expect(() =>
      assertExactShapeMatch(real, { ...real, items: { itemId: "i-1", text: "hi" } }, "array-vs-object"),
    ).toThrow(/type mismatch \(real=array, fake=object\)/u);
    expect(() =>
      assertExactShapeMatch(real, { ...real, thread: { threadId: "", pendingRequestCount: 0 } }, "empty-id"),
    ).toThrow(/ID field must be a non-empty string/u);
    expect(() =>
      assertExactShapeMatch(real, { ...real, thread: { threadId: null, pendingRequestCount: 0 } }, "null-id"),
    ).toThrow(/type mismatch \(real=string, fake=null\)/u);
  });

  test("fake_t3.ts accepts and produces the exact shape of every recorded real T3 fixture exchange", async () => {
    const manifest = loadManifest();
    const covered = new Set<string>();
    const mark = (tool: string, name: string, fakeResp: Record<string, unknown>, fixture: ToolFixtureFile) => {
      covered.add(`${tool}:${name}`);
      if (fixture.outputSchema) {
        const schemaErrors = validateAgainstJsonSchema(fakeResp, fixture.outputSchema, `${tool}.${name}`);
        expect(schemaErrors).toEqual([]);
      }
    };

    const fakeT3 = startFakeT3Server({
      requireRegisteredProject: true,
      projectListPageSize: 2,
      defaultOutput: { ok: true },
      initialProjects: [
        {
          id: "fake-init-project-1",
          title: "fixture-project-1",
          workspaceRoot: "/tmp/t3-fixture-workspace-1",
          repositoryIdentity: {
            canonicalKey: "github:example/fixture-repo-1",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/example/fixture-repo-1.git",
            },
            rootPath: "/tmp/t3-fixture-workspace-1",
            displayName: "example/fixture-repo-1",
            provider: "github",
            owner: "example",
            name: "fixture-repo-1",
          },
        },
        {
          id: "fake-init-project-2",
          title: "fixture-project-2",
          workspaceRoot: "/tmp/t3-fixture-workspace-2",
          repositoryIdentity: {
            canonicalKey: "github:example/fixture-repo-2",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "https://github.com/example/fixture-repo-2.git",
            },
            rootPath: "/tmp/t3-fixture-workspace-2",
            displayName: "example/fixture-repo-2",
            provider: "github",
            owner: "example",
            name: "fixture-repo-2",
          },
        },
      ],
    });
    const client = new McpClient({ mcpUrl: fakeT3.mcpUrl, token: fakeT3.token });

    try {
      // 1. initialize
      const initFix = loadToolFixture("initialize");
      const initEx = getExchange(initFix, "handshake");
      const fakeInit = await client.initialize(
        initEx.request.params.clientInfo as { name: string; version: string },
      );
      assertExactShapeMatch(initEx.response, fakeInit, "initialize.handshake");
      mark("initialize", "handshake", fakeInit, initFix);

      // 2. orchestrator_capabilities
      const capsFix = loadToolFixture("orchestrator_capabilities");
      const capsEx = getExchange(capsFix, "default");
      const fakeCaps = await client.callTool(
        "orchestrator_capabilities",
        capsEx.request.params.arguments as Record<string, unknown>,
      );
      assertExactShapeMatch(capsEx.response, fakeCaps, "orchestrator_capabilities.default", {
        relaxedArrayLengthPaths: new Set([
          "orchestrator_capabilities.default.providers",
          "orchestrator_capabilities.default.providers[].models",
          "orchestrator_capabilities.default.providers[].models[].options",
          "orchestrator_capabilities.default.providers[].models[].options[].values",
          "orchestrator_capabilities.default.providers[].constraints",
        ]),
        optionalKeysAtPath: new Map([
          ["orchestrator_capabilities.default.providers[]", new Set(["omittedModels", "runtimeModes"])],
          ["orchestrator_capabilities.default.providers[].models[]", new Set(["label", "options"])],
          ["orchestrator_capabilities.default.providers[].models[].options[]", new Set(["default"])],
        ]),
      });
      mark("orchestrator_capabilities", "default", fakeCaps, capsFix);

      // 3. t3_project_create
      const projCreateFix = loadToolFixture("t3_project_create");
      const projCreateEx = getExchange(projCreateFix, "create_temp_project");
      const fakeProj = await client.callTool(
        "t3_project_create",
        projCreateEx.request.params.arguments as Record<string, unknown>,
      );
      assertExactShapeMatch(projCreateEx.response, fakeProj, "t3_project_create.create_temp_project");
      mark("t3_project_create", "create_temp_project", fakeProj, projCreateFix);
      const projectId = String(fakeProj.id);

      // 4. t3_project_list
      const projListFix = loadToolFixture("t3_project_list");
      const projListEx = getExchange(projListFix, "paginated_page");
      const fakeProjList = await client.callTool(
        "t3_project_list",
        projListEx.request.params.arguments as Record<string, unknown>,
      );
      assertExactShapeMatch(projListEx.response, fakeProjList, "t3_project_list.paginated_page");
      mark("t3_project_list", "paginated_page", fakeProjList, projListFix);

      // 5. t3_thread_launch (idle, deduplicated_replay, active)
      const launchFix = loadToolFixture("t3_thread_launch");
      const idleLaunchEx = getExchange(launchFix, "idle");
      const idleLaunchArgs = {
        ...(idleLaunchEx.request.params.arguments as Record<string, unknown>),
        projectId,
      };
      const fakeIdleLaunch = await client.callTool("t3_thread_launch", idleLaunchArgs);
      assertExactShapeMatch(idleLaunchEx.response, fakeIdleLaunch, "t3_thread_launch.idle");
      expect(fakeIdleLaunch.projectId).toBe(projectId);
      expect("deduplicated" in fakeIdleLaunch).toBe(false);
      mark("t3_thread_launch", "idle", fakeIdleLaunch, launchFix);
      const idleThreadId = String(fakeIdleLaunch.threadId);

      const dedupLaunchEx = getExchange(launchFix, "deduplicated_replay");
      const fakeDedupLaunch = await client.callTool("t3_thread_launch", idleLaunchArgs);
      assertExactShapeMatch(dedupLaunchEx.response, fakeDedupLaunch, "t3_thread_launch.deduplicated_replay");
      expect(fakeDedupLaunch.threadId).toBe(idleThreadId);
      expect("deduplicated" in fakeDedupLaunch).toBe(false);
      mark("t3_thread_launch", "deduplicated_replay", fakeDedupLaunch, launchFix);

      const activeLaunchEx = getExchange(launchFix, "active");
      const activeLaunchArgs = {
        ...(activeLaunchEx.request.params.arguments as Record<string, unknown>),
        projectId,
      };
      const fakeActiveLaunch = await client.callTool("t3_thread_launch", activeLaunchArgs);
      assertExactShapeMatch(activeLaunchEx.response, fakeActiveLaunch, "t3_thread_launch.active");
      expect(fakeActiveLaunch.projectId).toBe(projectId);
      mark("t3_thread_launch", "active", fakeActiveLaunch, launchFix);
      const activeThreadId = String(fakeActiveLaunch.threadId);
      const activeRunId = String(fakeActiveLaunch.runId);

      // 6. t3_thread_wait (idle, timed_out, completed_with_output)
      const waitFix = loadToolFixture("t3_thread_wait");
      const idleWaitEx = getExchange(waitFix, "idle");
      const fakeIdleWait = await client.callTool("t3_thread_wait", {
        ...(idleWaitEx.request.params.arguments as Record<string, unknown>),
        threadId: idleThreadId,
      });
      assertExactShapeMatch(idleWaitEx.response, fakeIdleWait, "t3_thread_wait.idle");
      expect(fakeIdleWait.threadId).toBe(idleThreadId);
      mark("t3_thread_wait", "idle", fakeIdleWait, waitFix);

      const timeoutWaitEx = getExchange(waitFix, "timed_out");
      fakeT3.injectFault("t3_thread_wait", { kind: "wait_timeout", threadStatus: "starting" });
      const fakeTimeoutWait = await client.callTool("t3_thread_wait", {
        ...(timeoutWaitEx.request.params.arguments as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      });
      assertExactShapeMatch(timeoutWaitEx.response, fakeTimeoutWait, "t3_thread_wait.timed_out");
      expect(fakeTimeoutWait.threadId).toBe(activeThreadId);
      expect(fakeTimeoutWait.runId).toBe(activeRunId);
      mark("t3_thread_wait", "timed_out", fakeTimeoutWait, waitFix);

      const completedWaitEx = getExchange(waitFix, "completed_with_output");
      const fakeCompletedWait = await client.callTool("t3_thread_wait", {
        ...(completedWaitEx.request.params.arguments as Record<string, unknown>),
        threadId: activeThreadId,
        runId: activeRunId,
      });
      assertExactShapeMatch(completedWaitEx.response, fakeCompletedWait, "t3_thread_wait.completed_with_output");
      expect(fakeCompletedWait.output).toEqual({ ok: true });
      mark("t3_thread_wait", "completed_with_output", fakeCompletedWait, waitFix);

      // 7. t3_thread_read (messages_default, activity_after_position, activity_default, activity_before_position, activity_item_continuation)
      const readFix = loadToolFixture("t3_thread_read");
      const nullableItemFields = (prefix: string): Array<[string, string]> => [
        [`${prefix}.items[].title`, "string"],
        [`${prefix}.items[].messageId`, "string"],
        [`${prefix}.items[].createdBy`, "string"],
        [`${prefix}.items[].creationSource`, "string"],
        [`${prefix}.items[].nextTextOffset`, "number"],
        [`${prefix}.recentRuns[].completedAt`, "string"],
        [`${prefix}.thread.activeRunId`, "string"],
      ];
      const readShapeOpts: ShapeCompareOptions = {
        relaxedArrayLengthPaths: new Set([
          "t3_thread_read.messages_default.items",
          "t3_thread_read.activity_after_position.items",
          "t3_thread_read.activity_default.items",
          "t3_thread_read.activity_before_position.items",
          "t3_thread_read.activity_waiting_request.items",
        ]),
        nullableTypeAtPath: new Map([
          ...nullableItemFields("t3_thread_read.messages_default"),
          ...nullableItemFields("t3_thread_read.activity_after_position"),
          ...nullableItemFields("t3_thread_read.activity_default"),
          ...nullableItemFields("t3_thread_read.activity_before_position"),
          ...nullableItemFields("t3_thread_read.activity_waiting_request"),
        ]),
      };

      const msgReadEx = getExchange(readFix, "messages_default");
      const fakeMsgRead = await client.callTool("t3_thread_read", {
        ...(msgReadEx.request.params.arguments as Record<string, unknown>),
        threadId: activeThreadId,
      });
      assertExactShapeMatch(msgReadEx.response, fakeMsgRead, "t3_thread_read.messages_default", readShapeOpts);
      expect((fakeMsgRead.thread as Record<string, unknown>).threadId).toBe(activeThreadId);
      expect("status" in fakeMsgRead).toBe(false);
      mark("t3_thread_read", "messages_default", fakeMsgRead, readFix);

      // Add one extra send turn on a second active thread with >= 5 items so after/default/before/item pagination all exercise real boundaries
      const pagedLaunch = await client.callTool("t3_thread_launch", {
        projectId,
        title: "fixture-paged-thread",
        modelSelection: { provider: "codex", model: "gpt-6.2-sol" },
        runtimeMode: "full-access",
        interactionMode: "default",
        message: "First turn message long enough to truncate cleanly past twenty chars.",
      });
      const pagedThreadId = String(pagedLaunch.threadId);
      await client.callTool("t3_thread_send", {
        threadId: pagedThreadId,
        mode: "queue",
        message: "Second turn message long enough to truncate cleanly past twenty chars.",
      });
      await client.callTool("t3_thread_send", {
        threadId: pagedThreadId,
        mode: "queue",
        message: "Third turn message long enough to truncate cleanly past twenty chars.",
      });

      const actAfterEx = getExchange(readFix, "activity_after_position");
      const fakeActAfter = await client.callTool("t3_thread_read", {
        ...(actAfterEx.request.params.arguments as Record<string, unknown>),
        threadId: pagedThreadId,
      });
      assertExactShapeMatch(actAfterEx.response, fakeActAfter, "t3_thread_read.activity_after_position", {
        ...readShapeOpts,
        relaxedArrayLengthPaths: new Set([
          ...(readShapeOpts.relaxedArrayLengthPaths ?? []),
          "t3_thread_read.activity_after_position.recentRuns",
        ]),
      });
      mark("t3_thread_read", "activity_after_position", fakeActAfter, readFix);

      const actDefaultEx = getExchange(readFix, "activity_default");
      const fakeActDefault = await client.callTool("t3_thread_read", {
        ...(actDefaultEx.request.params.arguments as Record<string, unknown>),
        threadId: pagedThreadId,
      });
      assertExactShapeMatch(actDefaultEx.response, fakeActDefault, "t3_thread_read.activity_default", {
        ...readShapeOpts,
        relaxedArrayLengthPaths: new Set([
          ...(readShapeOpts.relaxedArrayLengthPaths ?? []),
          "t3_thread_read.activity_default.recentRuns",
        ]),
      });
      mark("t3_thread_read", "activity_default", fakeActDefault, readFix);

      const actBeforeEx = getExchange(readFix, "activity_before_position");
      const fakeActBefore = await client.callTool("t3_thread_read", {
        ...(actBeforeEx.request.params.arguments as Record<string, unknown>),
        threadId: pagedThreadId,
        beforePosition: fakeActDefault.earlierPosition as number,
      });
      assertExactShapeMatch(actBeforeEx.response, fakeActBefore, "t3_thread_read.activity_before_position", {
        ...readShapeOpts,
        relaxedArrayLengthPaths: new Set([
          ...(readShapeOpts.relaxedArrayLengthPaths ?? []),
          "t3_thread_read.activity_before_position.recentRuns",
        ]),
      });
      mark("t3_thread_read", "activity_before_position", fakeActBefore, readFix);

      const fullAct = await client.callTool("t3_thread_read", {
        threadId: activeThreadId,
        view: "activity",
        afterPosition: -1,
        limit: 100,
        maxCharsPerItem: 20_000,
      });
      const fakeSubmitItem = (fullAct.items as Array<Record<string, unknown>>).find(
        (i) => i.type === "dynamic_tool" && typeof i.text === "string" && i.text.includes("t3_submit_output"),
      );
      expect(fakeSubmitItem).toBeDefined();

      const contEx = getExchange(readFix, "activity_item_continuation");
      const fakeCont = await client.callTool("t3_thread_read", {
        ...(contEx.request.params.arguments as Record<string, unknown>),
        threadId: activeThreadId,
        itemId: String(fakeSubmitItem!.itemId),
      });
      assertExactShapeMatch(contEx.response, fakeCont, "t3_thread_read.activity_item_continuation");
      expect("item" in fakeCont).toBe(false);
      expect("text" in fakeCont).toBe(false);
      mark("t3_thread_read", "activity_item_continuation", fakeCont, readFix);

      // 8. t3_submit_output (dynamic_tool activity item + parsed JSON + wait output)
      const submitFix = loadToolFixture("t3_submit_output");
      const submitEx = getExchange(submitFix, "accepted_activity_item");
      const fakeSubmitPayload = JSON.parse(String(fakeSubmitItem!.text)) as Record<string, unknown>;
      assertExactShapeMatch(
        submitEx.response,
        {
          activityItem: fakeSubmitItem!,
          parsedText: fakeSubmitPayload,
          waitOutput: fakeCompletedWait.output,
        },
        "t3_submit_output.accepted_activity_item",
      );
      expect(fakeSubmitPayload.toolName).toBe("t3-code.t3_submit_output");
      expect((fakeSubmitPayload.output as Record<string, unknown>).runId).toBe(activeRunId);
      covered.add("t3_submit_output:accepted_activity_item");

      // 9. t3_thread_send (queue + deduplicated_replay)
      const sendFix = loadToolFixture("t3_thread_send");
      const sendQueueEx = getExchange(sendFix, "queue");
      const sendArgs = {
        ...(sendQueueEx.request.params.arguments as Record<string, unknown>),
        threadId: activeThreadId,
      };
      const fakeSend = await client.callTool("t3_thread_send", sendArgs);
      assertExactShapeMatch(sendQueueEx.response, fakeSend, "t3_thread_send.queue");
      expect(fakeSend.threadId).toBe(activeThreadId);
      expect("deduplicated" in fakeSend).toBe(false);
      mark("t3_thread_send", "queue", fakeSend, sendFix);

      const sendDedupEx = getExchange(sendFix, "deduplicated_replay");
      const fakeSendDedup = await client.callTool("t3_thread_send", sendArgs);
      assertExactShapeMatch(sendDedupEx.response, fakeSendDedup, "t3_thread_send.deduplicated_replay");
      expect(fakeSendDedup.runId).toBe(fakeSend.runId);
      expect(fakeSendDedup.messageId).toBe(fakeSend.messageId);
      expect("deduplicated" in fakeSendDedup).toBe(false);
      mark("t3_thread_send", "deduplicated_replay", fakeSendDedup, sendFix);

      // 10. t3_thread_list (by_project)
      const listThreadsFix = loadToolFixture("t3_thread_list");
      const listThreadsEx = getExchange(listThreadsFix, "by_project");
      const fakeListThreads = await client.callTool("t3_thread_list", {
        ...(listThreadsEx.request.params.arguments as Record<string, unknown>),
        projectId,
      });
      assertExactShapeMatch(listThreadsEx.response, fakeListThreads, "t3_thread_list.by_project", {
        relaxedArrayLengthPaths: new Set(["t3_thread_list.by_project.threads"]),
      });
      expect(fakeListThreads.projectId).toBe(projectId);
      mark("t3_thread_list", "by_project", fakeListThreads, listThreadsFix);

      // 11. t3_pending_request (list_empty, list_non_empty, read) + t3_thread_read.activity_waiting_request
      const pendFix = loadToolFixture("t3_pending_request");
      const listEmptyEx = getExchange(pendFix, "list_empty");
      const fakePendEmpty = await client.callTool("t3_pending_request", {
        ...(listEmptyEx.request.params.arguments as Record<string, unknown>),
        threadId: idleThreadId,
      });
      assertExactShapeMatch(listEmptyEx.response, fakePendEmpty, "t3_pending_request.list_empty");
      mark("t3_pending_request", "list_empty", fakePendEmpty, pendFix);

      const qLaunch = await client.callTool("t3_thread_launch", {
        projectId,
        title: "fixture-pending-question",
        modelSelection: { provider: "antigravity", model: "gemini-4-neon" },
        runtimeMode: "full-access",
        interactionMode: "default",
        message: "Ask proceed question.",
      });
      const qThreadId = String(qLaunch.threadId);
      const recordedReadResp = getExchange(pendFix, "read").response as {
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
        status: "running",
        pendingRequestCount: 1,
        pendingRequests: [
          {
            requestId: "fake-runtime-request-1",
            questions: recordedReadResp.questions,
          },
        ],
      });

      const listNonEmptyEx = getExchange(pendFix, "list_non_empty");
      const fakePendList = await client.callTool("t3_pending_request", {
        ...(listNonEmptyEx.request.params.arguments as Record<string, unknown>),
        threadId: qThreadId,
      });
      assertExactShapeMatch(listNonEmptyEx.response, fakePendList, "t3_pending_request.list_non_empty");
      mark("t3_pending_request", "list_non_empty", fakePendList, pendFix);
      const pendingReqId = (fakePendList.requestIds as string[])[0]!;

      const pendReadEx = getExchange(pendFix, "read");
      const fakePendRead = await client.callTool("t3_pending_request", {
        ...(pendReadEx.request.params.arguments as Record<string, unknown>),
        threadId: qThreadId,
        requestId: pendingReqId,
      });
      assertExactShapeMatch(pendReadEx.response, fakePendRead, "t3_pending_request.read");
      expect(fakePendRead.requestId).toBe(pendingReqId);
      mark("t3_pending_request", "read", fakePendRead, pendFix);

      const actWaitingEx = getExchange(readFix, "activity_waiting_request");
      const fakeActWaiting = await client.callTool("t3_thread_read", {
        ...(actWaitingEx.request.params.arguments as Record<string, unknown>),
        threadId: qThreadId,
      });
      assertExactShapeMatch(actWaitingEx.response, fakeActWaiting, "t3_thread_read.activity_waiting_request", readShapeOpts);
      expect((fakeActWaiting.thread as Record<string, unknown>).pendingRequestCount).toBe(1);
      expect(
        (fakeActWaiting.items as Array<Record<string, unknown>>).some(
          (i) => i.type === "user_input_request" && i.status === "waiting",
        ),
      ).toBe(true);
      mark("t3_thread_read", "activity_waiting_request", fakeActWaiting, readFix);

      // 12. t3_thread_interrupt (no_active_run, active_run)
      const intFix = loadToolFixture("t3_thread_interrupt");
      const intIdleEx = getExchange(intFix, "no_active_run");
      const fakeIntIdle = await client.callTool("t3_thread_interrupt", {
        ...(intIdleEx.request.params.arguments as Record<string, unknown>),
        threadId: idleThreadId,
      });
      assertExactShapeMatch(intIdleEx.response, fakeIntIdle, "t3_thread_interrupt.no_active_run");
      expect(fakeIntIdle.status).toBe("no_active_run");
      mark("t3_thread_interrupt", "no_active_run", fakeIntIdle, intFix);

      const intActiveEx = getExchange(intFix, "active_run");
      const fakeIntActive = await client.callTool("t3_thread_interrupt", {
        ...(intActiveEx.request.params.arguments as Record<string, unknown>),
        threadId: qThreadId,
      });
      assertExactShapeMatch(intActiveEx.response, fakeIntActive, "t3_thread_interrupt.active_run");
      expect(fakeIntActive.status).toBe("interrupt_requested");
      expect(fakeIntActive.runId).toBe(qLaunch.runId);
      mark("t3_thread_interrupt", "active_run", fakeIntActive, intFix);

      // 13. t3_project_delete (force_delete)
      const projDelFix = loadToolFixture("t3_project_delete");
      const projDelEx = getExchange(projDelFix, "force_delete");
      const fakeProjDel = await client.callTool("t3_project_delete", {
        ...(projDelEx.request.params.arguments as Record<string, unknown>),
        projectId,
      });
      assertExactShapeMatch(projDelEx.response, fakeProjDel, "t3_project_delete.force_delete");
      expect(fakeProjDel.id).toBe(projectId);
      expect(typeof fakeProjDel.deletedAt).toBe("string");
      expect("deleted" in fakeProjDel).toBe(false);
      mark("t3_project_delete", "force_delete", fakeProjDel, projDelFix);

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
      await client.close();
      fakeT3.stop();
    }
  });
});
