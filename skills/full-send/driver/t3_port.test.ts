import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ToolFixtureFile } from "./record_t3_fixtures.ts";
import type { McpToolCaller } from "./t3.ts";
import {
  createT3Port,
  parseCapabilitiesReply,
  parsePendingRequestListReply,
  parsePendingRequestReadReply,
  parseProjectCreateReply,
  parseProjectDeleteReply,
  parseProjectListPageReply,
  parseThreadInterruptReply,
  parseThreadLaunchReply,
  parseThreadListPageReply,
  parseThreadReadReply,
  parseThreadSendReply,
  parseThreadWaitReply,
} from "./t3_port.ts";

const FIXTURE_DIR = join(dirname(import.meta.path), "fixtures", "t3");

function loadFixture(name: string): ToolFixtureFile {
  return JSON.parse(readFileSync(join(FIXTURE_DIR, `${name}.json`), "utf8")) as ToolFixtureFile;
}

describe("Step 3: typed T3 port boundary parsers against recorded fixtures", () => {
  test("parses every recorded exchange across all 11 T3 tools cleanly", () => {
    // 1. orchestrator_capabilities
    const capsFixture = loadFixture("orchestrator_capabilities");
    for (const ex of capsFixture.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const rawProviders = sc.providers as ReadonlyArray<Record<string, unknown>>;
      const parsed = parseCapabilitiesReply(sc);
      expect(parsed.providers.length).toBe(rawProviders.length);
      expect(parsed.providers.map((p) => p.providerInstanceId)).toEqual(
        rawProviders.map((p) => String(p.providerInstanceId)),
      );
    }

    // 2. t3_project_create
    const createProj = loadFixture("t3_project_create");
    for (const ex of createProj.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseProjectCreateReply(sc);
      expect(parsed.id).toBe(String(sc.id));
      expect(parsed.title).toBe(String(sc.title));
      expect(parsed.workspaceRoot).toBe(String(sc.workspaceRoot));
    }

    // 3. t3_project_delete
    const delProj = loadFixture("t3_project_delete");
    for (const ex of delProj.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseProjectDeleteReply(sc);
      expect(parsed.id).toBe(String(sc.id));
    }

    // 4. t3_project_list
    const listProj = loadFixture("t3_project_list");
    for (const ex of listProj.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const rawProjects = sc.projects as ReadonlyArray<Record<string, unknown>>;
      const parsed = parseProjectListPageReply(sc, { strict: true });
      expect(parsed.hasExplicitNextCursor).toBe(true);
      expect(parsed.projects).toEqual(
        rawProjects.map((p) => ({
          id: String(p.id),
          title: String(p.title),
          workspaceRoot: String(p.workspaceRoot),
        })),
      );
      expect(parsed.nextCursor).toBe(sc.nextCursor as number | null);
    }

    // 5. t3_thread_list
    const listThreads = loadFixture("t3_thread_list");
    for (const ex of listThreads.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const rawThreads = sc.threads as ReadonlyArray<Record<string, unknown>>;
      const parsed = parseThreadListPageReply(sc);
      expect(parsed.hasThreadsArray).toBe(true);
      expect(parsed.threads).toEqual(
        rawThreads.map((t) => ({
          threadId: String(t.threadId),
          projectId: String(t.projectId),
          status: String(t.status),
          title: String(t.title),
          link: String(t.link),
        })),
      );
      expect(parsed.nextCursor).toBe(sc.nextCursor as number | null);
    }

    // 6. t3_thread_launch
    const launch = loadFixture("t3_thread_launch");
    for (const ex of launch.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseThreadLaunchReply(sc);
      expect(parsed.threadId).toBe(String(sc.threadId));
      expect(parsed.status).toBe(typeof sc.status === "string" ? sc.status : undefined);
      expect(parsed.runId).toBe(typeof sc.runId === "string" ? sc.runId : undefined);
      expect(parsed.projectId).toBe(String(sc.projectId));
    }

    // 7. t3_thread_send
    const send = loadFixture("t3_thread_send");
    for (const ex of send.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseThreadSendReply(sc);
      expect(parsed.threadId).toBe(String(sc.threadId));
      expect(parsed.runId).toBe(String(sc.runId));
      expect(parsed.status).toBe(String(sc.status));
    }

    // 8. t3_thread_wait
    const wait = loadFixture("t3_thread_wait");
    for (const ex of wait.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseThreadWaitReply(sc);
      expect(parsed.threadId).toBe(String(sc.threadId));
      expect(parsed.status).toBe(String(sc.status));
      expect(parsed.timedOut).toBe(sc.timedOut === true);
      if ("output" in sc) {
        expect(parsed.output).toEqual(sc.output);
      }
    }

    // 9. t3_thread_read
    const read = loadFixture("t3_thread_read");
    for (const ex of read.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseThreadReadReply(sc);
      const threadObj = sc.thread as Record<string, unknown>;
      const rawItems = sc.items as ReadonlyArray<Record<string, unknown>>;
      const rawRuns = sc.recentRuns as ReadonlyArray<Record<string, unknown>>;
      expect(parsed.thread?.threadId).toBe(String(threadObj.threadId));
      expect(parsed.threadStatus).toBe(String(threadObj.status));
      expect(parsed.pendingRequestCount).toBe(threadObj.pendingRequestCount as number);
      expect(parsed.latestRunId).toBe(typeof threadObj.latestRunId === "string" ? threadObj.latestRunId : undefined);
      expect(parsed.activeRunId).toBe(typeof threadObj.activeRunId === "string" ? threadObj.activeRunId : undefined);
      expect(parsed.itemCount).toBe(typeof threadObj.itemCount === "number" ? threadObj.itemCount : undefined);
      expect(parsed.nextPosition).toBe(typeof sc.nextPosition === "number" ? sc.nextPosition : undefined);
      expect(parsed.earlierPosition).toBe(typeof sc.earlierPosition === "number" ? sc.earlierPosition : undefined);
      expect(parsed.items.map(({ raw: _raw, ...rest }) => rest)).toEqual(
        rawItems.map((it) => {
          const expected: Record<string, unknown> = {};
          if (typeof it.itemId === "string") expected.itemId = it.itemId;
          if (typeof it.runId === "string") expected.runId = it.runId;
          if (typeof it.position === "number") expected.position = it.position;
          if (typeof it.type === "string") expected.type = it.type;
          if (typeof it.status === "string") expected.status = it.status;
          if (typeof it.title === "string") expected.title = it.title;
          if (typeof it.text === "string") expected.text = it.text;
          if (typeof it.textTruncated === "boolean") expected.textTruncated = it.textTruncated;
          if (typeof it.nextTextOffset === "number") expected.nextTextOffset = it.nextTextOffset;
          return expected;
        }),
      );
      expect(parsed.recentRuns).toEqual(
        rawRuns.map((r) => ({
          runId: String(r.runId),
          status: String(r.status),
          ordinal: r.ordinal as number,
          ...(typeof r.clientRequestId === "string" ? { clientRequestId: r.clientRequestId } : {}),
        })),
      );
      expect(parsed.hasMore).toBe(sc.hasMore === true);
    }

    // 10. t3_thread_interrupt
    const interrupt = loadFixture("t3_thread_interrupt");
    for (const ex of interrupt.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      const parsed = parseThreadInterruptReply(sc);
      expect(parsed.threadId).toBe(String(sc.threadId));
      expect(parsed.status).toBe(String(sc.status));
    }

    // 11. t3_pending_request (list + read)
    const pending = loadFixture("t3_pending_request");
    for (const ex of pending.exchanges) {
      const sc = ex.response.structuredContent as Record<string, unknown>;
      if (ex.name.startsWith("list")) {
        const parsed = parsePendingRequestListReply(sc);
        expect(parsed.entries).toEqual(sc.requestIds as string[]);
      } else {
        const parsed = parsePendingRequestReadReply(sc);
        expect(parsed.requestId).toBe(String(sc.requestId));
        expect(parsed.questions).toEqual(sc.questions as unknown[]);
      }
    }
  });

  test("enforces fail-closed validation on malformed replies and preserves exact tool names/args", async () => {
    expect(() => parseCapabilitiesReply({})).toThrow("orchestrator_capabilities returned no providers array.");
    expect(() => parseProjectCreateReply({})).toThrow("t3_project_create returned no project id.");
    expect(() => parseProjectListPageReply(null, { strict: true })).toThrow("non-object response");
    expect(() => parseProjectListPageReply({}, { strict: true })).toThrow("missing 'projects' array");
    expect(() => parseProjectListPageReply({ projects: [{}] }, { strict: true })).toThrow("without a valid id");
    expect(parseThreadListPageReply({}).hasThreadsArray).toBe(false);

    const seen: Array<{ readonly name: string; readonly args: Record<string, unknown> | undefined }> = [];
    const stub: McpToolCaller = {
      async callTool(name, args) {
        seen.push({ name, args });
        if (name === "orchestrator_capabilities") return { providers: [] };
        if (name === "t3_project_create") return { id: "p-1", title: "t", workspaceRoot: "/tmp/w" };
        if (name === "t3_thread_wait") return { timedOut: false, status: "completed", output: { ok: 1 } };
        return {};
      },
    };
    const port = createT3Port(stub);
    expect((await port.capabilities()).providers).toEqual([]);
    expect((await port.createProject({ title: "t", workspaceRoot: "/tmp/w" })).id).toBe("p-1");
    expect(await port.waitThread({ threadId: "th-1", untilOutput: true, timeoutMs: 5000 })).toEqual({
      timedOut: false,
      status: "completed",
      output: { ok: 1 },
    });
    expect(seen).toEqual([
      { name: "orchestrator_capabilities", args: {} },
      { name: "t3_project_create", args: { title: "t", workspaceRoot: "/tmp/w" } },
      { name: "t3_thread_wait", args: { threadId: "th-1", untilOutput: true, timeoutMs: 5000 } },
    ]);
  });
});
