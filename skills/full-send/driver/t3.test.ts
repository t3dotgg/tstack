import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  
  
  
  
  McpClient,
  
  
  
  ThreadStalledError,
  
  waitWithStallDetection,
} from "./t3.ts";
import { parseReportRouteHealthReply, parseResolveModelsReply, parseValidateAssignmentReply } from "./t3_port.ts";

function makeFakeToken(sid: string, expMs: number): string {
  const payload = Buffer.from(JSON.stringify({ sid, exp: expMs, iat: Date.now() })).toString("base64url");
  return `${payload}.fake_signature_value`;
}

describe("full-send driver T3 client (offline)", () => {
  let tmpDir: string;
  let server: ReturnType<typeof Bun.serve>;
  let origin: string;
  const registeredClients = new Map<string, ReadonlyArray<string>>();
  const issuedCodes = new Map<string, { clientId: string; challenge: string; redirectUri: string; resource: string }>();
  const activeMcpSessions = new Set<string>();
  let lastToken = "";
  let tokenCounter = 0;

  beforeAll(() => {
    tmpDir = mkdtempSync(join(tmpdir(), "tstack-driver-test-"));
    server = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/oauth/mcp/register" && req.method === "POST") {
          const body = (await req.json()) as { client_name?: string; redirect_uris?: string[] };
          if (!body.redirect_uris?.length) {
            return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
          }
          const clientId = `fake-client-${++tokenCounter}`;
          registeredClients.set(clientId, [...body.redirect_uris]);
          return Response.json({ client_id: clientId }, { status: 201 });
        }
        if (url.pathname === "/oauth/mcp/decision" && req.method === "POST") {
          const body = (await req.json()) as {
            authorization: {
              client_id: string;
              redirect_uri: string;
              response_type?: string;
              code_challenge: string;
              code_challenge_method?: string;
              state: string;
              resource?: string;
            };
            decision: { _tag: string; code: string; access: string };
          };
          const allowedRedirects = registeredClients.get(body.authorization.client_id);
          if (
            !allowedRedirects ||
            !allowedRedirects.includes(body.authorization.redirect_uri) ||
            body.authorization.response_type !== "code" ||
            body.authorization.code_challenge_method !== "S256" ||
            !body.authorization.code_challenge ||
            body.authorization.resource !== `${origin}/mcp`
          ) {
            return Response.json({ message: "invalid authorization request" }, { status: 400 });
          }
          if (body.decision._tag !== "pairing-code" || body.decision.code !== "valid-pairing-code") {
            return Response.json({ message: "bad pairing code" }, { status: 400 });
          }
          const code = `auth-code-${++tokenCounter}`;
          issuedCodes.set(code, {
            clientId: body.authorization.client_id,
            challenge: body.authorization.code_challenge,
            redirectUri: body.authorization.redirect_uri,
            resource: body.authorization.resource,
          });
          const cb = new URL(body.authorization.redirect_uri);
          cb.searchParams.set("code", code);
          cb.searchParams.set("state", body.authorization.state);
          return Response.json({ redirectTo: cb.toString() });
        }
        if (url.pathname === "/oauth/mcp/token" && req.method === "POST") {
          if (!(req.headers.get("content-type") ?? "").includes("application/x-www-form-urlencoded")) {
            return Response.json({ error: "invalid_request" }, { status: 400 });
          }
          const form = new URLSearchParams(await req.text());
          if (form.get("grant_type") !== "authorization_code") {
            return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
          }
          const code = form.get("code") ?? "";
          const verifier = form.get("code_verifier") ?? "";
          const pending = issuedCodes.get(code);
          if (!pending) return Response.json({ error: "invalid_grant" }, { status: 400 });
          issuedCodes.delete(code);
          if (
            form.get("client_id") !== pending.clientId ||
            form.get("redirect_uri") !== pending.redirectUri ||
            form.get("resource") !== pending.resource
          ) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          const expectedChallenge = createHash("sha256").update(verifier).digest("base64url");
          if (expectedChallenge !== pending.challenge) {
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          }
          const expiresIn = 3600;
          lastToken = makeFakeToken(`sess-${tokenCounter}`, Date.now() + expiresIn * 1000);
          return Response.json({
            access_token: lastToken,
            token_type: "Bearer",
            expires_in: expiresIn,
            scope: "orchestration:read orchestration:operate",
          });
        }
        if (url.pathname === "/mcp") {
          if (req.headers.get("authorization") !== `Bearer ${lastToken}`) {
            return Response.json({ error: "invalid_mcp_credential" }, { status: 401 });
          }
          if (req.method === "DELETE") {
            const sid = req.headers.get("mcp-session-id") ?? "";
            if (!activeMcpSessions.delete(sid)) return new Response(null, { status: 404 });
            return new Response(null, { status: 204 });
          }
          const rpc = (await req.json()) as { id?: number; method: string; params?: Record<string, unknown> };
          if (rpc.method === "initialize") {
            const sid = `mcp-sess-${++tokenCounter}`;
            activeMcpSessions.add(sid);
            return Response.json(
              { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "fake-t3" } } },
              { headers: { "mcp-session-id": sid } },
            );
          }
          if (rpc.method === "notifications/initialized") {
            return new Response(null, { status: 202 });
          }
          const sid = req.headers.get("mcp-session-id") ?? "";
          if (!activeMcpSessions.has(sid)) return new Response("unknown session", { status: 404 });
          if (rpc.method === "tools/call") {
            const name = String(rpc.params?.name ?? "");
            const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
            if (name === "orchestrator_capabilities") {
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  structuredContent: {
                    providers: [
                      { providerInstanceId: "codex", canRunChildTask: true, models: [{ id: "gpt-6.2-sol" }] },
                      {
                        providerInstanceId: "grok",
                        canRunChildTask: false,
                        constraints: ["Provider instance is disabled."],
                        models: [{ id: "grok-build" }],
                      },
                    ],
                  },
                },
              });
            }
            if (name === "sse_tool") {
              const payload = JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, via: "sse" }) }] },
              });
              return new Response(`event: message\ndata: ${payload}\n\n`, {
                headers: { "content-type": "text/event-stream" },
              });
            }
            if (name === "failing_tool") {
              return Response.json({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { isError: true, content: [{ type: "text", text: `rejected: ${String(args.reason ?? "bad")}` }] },
              });
            }
          }
          return Response.json({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "not found" } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    origin = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("Fix C S2/S3: McpClient waits for notifications/initialized on concurrent calls and waitWithStallDetection scopes status to the waited runId", async () => {
    // S3a: Hold notifications/initialized open; a concurrent callTool arriving after initialize assigned sessionId
    // MUST still await notifications/initialized before sending tools/call.
    {
      let initCount = 0;
      let notifCount = 0;
      let toolCallBeforeNotif = false;
      let notifDone = false;
      let releaseNotif!: () => void;
      const notifGate = new Promise<void>((resolve) => {
        releaseNotif = resolve;
      });
      let markNotifArrived!: () => void;
      const notifArrived = new Promise<void>((resolve) => {
        markNotifArrived = resolve;
      });

      const customFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
        if (rpc.method === "initialize") {
          initCount += 1;
          return Response.json(
            { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": `sess-${initCount}` } },
          );
        }
        if (rpc.method === "notifications/initialized") {
          notifCount += 1;
          markNotifArrived();
          await notifGate;
          notifDone = true;
          return new Response(null, { status: 202 });
        }
        if (!notifDone) {
          toolCallBeforeNotif = true;
          return new Response("session not initialized", { status: 400 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { structuredContent: { ok: true, id: rpc.id } },
        });
      }) as typeof fetch;

      const client = new McpClient({ mcpUrl: "http://127.0.0.1:1/mcp", token: "tok", fetchImpl: customFetch });
      const p1 = client.callTool<{ ok: boolean }>("ping", {});
      await notifArrived;
      // Second caller arrives AFTER initialize set sessionId, while notifications/initialized is still in flight!
      const p2 = client.callTool<{ ok: boolean }>("pong", {});
      await Bun.sleep(20);
      expect(toolCallBeforeNotif).toBe(false);
      releaseNotif();
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(true);
      expect(initCount).toBe(1);
      expect(notifCount).toBe(1);
      expect(toolCallBeforeNotif).toBe(false);
    }

    // S3b: If notifications/initialized fails, partial sessionId is cleared and next callTool re-initializes cleanly.
    {
      let initCount = 0;
      let notifAttempts = 0;
      const seenSessionIds: Array<string | null> = [];
      const customFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        const rpc = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
        const hdrs = (init?.headers ?? {}) as Record<string, string>;
        if (rpc.method === "initialize") {
          initCount += 1;
          seenSessionIds.push(hdrs["mcp-session-id"] ?? null);
          return Response.json(
            { jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18" } },
            { headers: { "mcp-session-id": `sess-retry-${initCount}` } },
          );
        }
        if (rpc.method === "notifications/initialized") {
          notifAttempts += 1;
          if (notifAttempts === 1) {
            return new Response("transient init error", { status: 500 });
          }
          return new Response(null, { status: 202 });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { structuredContent: { session: hdrs["mcp-session-id"] } },
        });
      }) as typeof fetch;

      const client = new McpClient({ mcpUrl: "http://127.0.0.1:1/mcp", token: "tok", fetchImpl: customFetch });
      await expect(client.callTool("ping", {})).rejects.toThrow(/MCP HTTP 500 on notifications\/initialized/u);
      const recovered = await client.callTool<{ session: string }>("ping", {});
      expect(initCount).toBe(2);
      expect(seenSessionIds).toEqual([null, null]);
      expect(recovered.session).toBe("sess-retry-2");
    }

    // S2a: Pending restart continuation — T3 returns timedOut:true with the cut run's ID ('cancelled' in recentRuns)
    // while its continuation is pending; driver MUST re-wait and let T3 settle the continuation instead of failing early!
    {
      const waitedRunIds: Array<unknown> = [];
      let waitCalls = 0;
      const result = await waitWithStallDetection(
        {
          async callTool(name, args) {
            if (name === "t3_thread_wait") {
              waitCalls += 1;
              waitedRunIds.push(args?.runId);
              if (waitCalls === 1) {
                return { threadId: "t-restart", runId: "run-cut", status: "cancelled", timedOut: true, output: null };
              }
              return {
                threadId: "t-restart",
                runId: "run-cont",
                status: "completed",
                timedOut: false,
                output: { ok: 1 },
              };
            }
            return {
              thread: { status: "running", latestRunId: "run-cont", activeRunId: "run-cont", pendingRequestCount: 0 },
              recentRuns: [
                { runId: "run-cont", ordinal: 2, status: "running" },
                { runId: "run-cut", ordinal: 1, status: "cancelled" },
              ],
            };
          },
        },
        { threadId: "t-restart", runId: "run-cut", pollCapMs: 10, pollBackoffMs: 0 },
      );
      expect(waitedRunIds).toEqual(["run-cut", "run-cut"]);
      expect(result).toEqual({
        threadId: "t-restart",
        runId: "run-cont",
        status: "completed",
        timedOut: false,
        output: { ok: 1 },
      });
    }

    // S2b: Historical recentRuns entry governs effectiveStatus — waiting on older run-1 whose recentRuns status is
    // 'waiting' MUST stop with stalled_on_approval even while the thread summary reports a newer active run-2 as 'running'!
    {
      let caught: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name) {
              if (name === "t3_thread_wait") {
                return { threadId: "t-hist", runId: "run-1", status: "running", timedOut: true, output: null };
              }
              return {
                thread: { status: "running", latestRunId: "run-2", activeRunId: "run-2", pendingRequestCount: 0 },
                recentRuns: [
                  { runId: "run-2", ordinal: 2, status: "running" },
                  { runId: "run-1", ordinal: 1, status: "waiting" },
                ],
              };
            },
          },
          { threadId: "t-hist", runId: "run-1", pollCapMs: 10, pollBackoffMs: 0, stage: "build" },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ThreadStalledError);
      const stall = caught as ThreadStalledError;
      expect(stall.stopReason).toBe("stalled_on_approval");
      expect(stall.threadStatus).toBe("waiting");
      expect(stall.runId).toBe("run-1");
    }

    // S2c: When follow-up t3_thread_read fails, waitWithStallDetection preserves waited.status === 'waiting' -> stalled_on_approval!
    {
      let caught: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name) {
              if (name === "t3_thread_wait") {
                return { threadId: "t-read-fail", runId: "run-w", status: "waiting", timedOut: true, output: null };
              }
              throw new Error("transient t3_thread_read failure");
            },
          },
          { threadId: "t-read-fail", runId: "run-w", pollCapMs: 10, pollBackoffMs: 0, stage: "build" },
        );
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ThreadStalledError);
      const stall = caught as ThreadStalledError;
      expect(stall.stopReason).toBe("stalled_on_approval");
      expect(stall.threadStatus).toBe("waiting");
      expect(stall.runId).toBe("run-w");
    }

    // S4a: Idle completed run missing required output (untilOutput: true, activeRunId: null, thread completed)
    // Driven with a controlled clock advancing 20ms per wait (> 0.5 * pollCapMs=25 so synthetic-immediate shortcut is FALSE),
    // proving it re-waits BEFORE the 50ms deadline (waits 1 & 2) and stops with wait_timeout strictly AT the deadline (wait 3)!
    for (const variant of [
      "in_recent_runs",
      "outside_recent_runs_window",
      "inspection_read_failed",
    ] as const) {
      let nowMs = 1_000;
      let waitCalls = 0;
      const requestedSlices: number[] = [];
      let caught: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name, args) {
              if (name === "t3_thread_wait") {
                waitCalls += 1;
                const slice = Number(args?.timeoutMs ?? 0);
                requestedSlices.push(slice);
                nowMs += slice;
                return { threadId: `t-idle-${variant}`, runId: "run-idle", status: "completed", timedOut: true, output: null };
              }
              if (variant === "inspection_read_failed") {
                throw new Error("transient t3_thread_read failure");
              }
              if (variant === "outside_recent_runs_window") {
                return {
                  thread: { status: "completed", latestRunId: "run-12", activeRunId: null, pendingRequestCount: 0 },
                  recentRuns: [{ runId: "run-12", ordinal: 12, status: "completed" }],
                };
              }
              return {
                thread: { status: "completed", latestRunId: "run-idle", activeRunId: null, pendingRequestCount: 0 },
                recentRuns: [{ runId: "run-idle", ordinal: 1, status: "completed" }],
              };
            },
          },
          {
            threadId: `t-idle-${variant}`,
            runId: "run-idle",
            untilOutput: true,
            timeoutMs: 50,
            pollCapMs: 30,
            pollBackoffMs: 0,
            now: () => nowMs,
            stage: "checker:reviewer",
          },
        );
      } catch (err) {
        caught = err;
      }
      // First slice uses pollCapMs=30; once idle completed run is observed, second slice is capped to remaining 20ms (total 50ms, never 60ms)!
      expect(waitCalls).toBe(2);
      expect(requestedSlices).toEqual([30, 20]);
      expect(nowMs).toBe(1_050);
      expect(caught).toBeInstanceOf(ThreadStalledError);
      const stall = caught as ThreadStalledError;
      expect(stall.stopReason).toBe("wait_timeout");
      expect(stall.threadStatus).toBe("completed");
      expect(stall.runId).toBe("run-idle");
    }

    // S4a-backoff: When default backoff consumes the entire remaining idle-output deadline, stop immediately BEFORE
    // issuing a second t3_thread_wait or t3_thread_read after the deadline has elapsed!
    {
      let nowMs = 1_000;
      const rpcCalls: string[] = [];
      const sleepDurations: number[] = [];
      let caught: unknown;
      try {
        await waitWithStallDetection(
          {
            async callTool(name) {
              rpcCalls.push(name);
              if (name === "t3_thread_wait") {
                nowMs += 30;
                return { threadId: "t-idle-backoff", runId: "run-idle", status: "completed", timedOut: true, output: null };
              }
              return {
                thread: { status: "completed", latestRunId: "run-idle", activeRunId: null, pendingRequestCount: 0 },
                recentRuns: [{ runId: "run-idle", ordinal: 1, status: "completed" }],
              };
            },
          },
          {
            threadId: "t-idle-backoff",
            runId: "run-idle",
            untilOutput: true,
            timeoutMs: 50,
            pollCapMs: 30,
            now: () => nowMs,
            sleep: async (ms) => {
              sleepDurations.push(ms);
              nowMs += ms;
            },
            stage: "checker:reviewer",
          },
        );
      } catch (err) {
        caught = err;
      }
      expect(rpcCalls).toEqual(["t3_thread_wait", "t3_thread_read"]);
      expect(sleepDurations).toEqual([20]);
      expect(nowMs).toBe(1_050);
      expect(caught).toBeInstanceOf(ThreadStalledError);
      const stall = caught as ThreadStalledError;
      expect(stall.stopReason).toBe("wait_timeout");
      expect(stall.threadStatus).toBe("completed");
    }

    // S4b: Completed run awaiting output while a follow-up run is still active on the thread (activeRunId !== null)
    // MUST keep re-waiting rather than throwing wait_timeout prematurely!
    {
      let waitCalls = 0;
      const result = await waitWithStallDetection(
        {
          async callTool(name) {
            if (name === "t3_thread_wait") {
              waitCalls += 1;
              if (waitCalls === 1) {
                return { threadId: "t-followup-active", runId: "run-1", status: "running", timedOut: true, output: null };
              }
              return {
                threadId: "t-followup-active",
                runId: "run-1",
                status: "completed",
                timedOut: false,
                output: { ok: 2 },
              };
            }
            return {
              thread: { status: "running", latestRunId: "run-2", activeRunId: "run-2", pendingRequestCount: 0 },
              recentRuns: [
                { runId: "run-2", ordinal: 2, status: "running" },
                { runId: "run-1", ordinal: 1, status: "completed" },
              ],
            };
          },
        },
        { threadId: "t-followup-active", runId: "run-1", untilOutput: true, timeoutMs: 20, pollCapMs: 10, pollBackoffMs: 0 },
      );
      expect(waitCalls).toBe(2);
      expect(result.output).toEqual({ ok: 2 });
    }
  });

  test("parseResolveModelsReply parses T3 Code array-shaped assignments with nested candidate objects", () => {
    const reply = parseResolveModelsReply({
      status: "ok",
      assignments: [
        {
          slot: "reviewer",
          candidate: {
            environmentId: "env-1",
            providerInstanceId: "antigravity",
            model: "gemini-4-neon",
            accountPoolId: "default",
            driverKind: "antigravity",
            canonicalModel: "gemini-4-neon",
            options: { thought_level: "medium" },
          },
          family: "google",
          attestation: "attested",
          score: 0.975,
          pinned: false,
        },
        {
          slot: "review_arbiter",
          candidate: {
            environmentId: "env-1",
            providerInstanceId: "codex",
            model: "gpt-6.1-sol",
            accountPoolId: "default",
            driverKind: "codex",
            canonicalModel: "gpt-6.1-sol",
            options: {},
          },
          family: "openai",
          attestation: "attested",
          score: 0.8917,
          pinned: false,
        },
      ],
    });

    expect(reply).toEqual({
      ok: true,
      status: "ok",
      snapshotId: "",
      assignments: {
        reviewer: {
          provider: "antigravity",
          model: "gemini-4-neon",
          canonicalModel: "gemini-4-neon",
          family: "google",
          options: [{ id: "thought_level", value: "medium" }],
          resolvedRoute: {
            grant: { kind: "production" },
            route: {
              environmentId: "env-1",
              providerInstanceId: "antigravity",
              model: "gemini-4-neon",
              accountPoolId: "default",
              driverKind: "antigravity",
              canonicalModel: "gemini-4-neon",
              family: "google",
              attestation: "attested",
              access: ["read_only"],
              structuredOutput: false,
            },
            options: { thought_level: "medium" },
            requestedAccess: "read_only",
            requiresEvals: ["code-review"],
          },
          timeoutMs: 600_000,
          maxRounds: 3,
          softCapRatio: 0.75,
          softCapMaxMs: 1_200_000,
        },
        review_arbiter: {
          provider: "codex",
          model: "gpt-6.1-sol",
          canonicalModel: "gpt-6.1-sol",
          family: "openai",
          resolvedRoute: {
            grant: { kind: "production" },
            route: {
              environmentId: "env-1",
              providerInstanceId: "codex",
              model: "gpt-6.1-sol",
              accountPoolId: "default",
              driverKind: "codex",
              canonicalModel: "gpt-6.1-sol",
              family: "openai",
              attestation: "attested",
              access: ["read_only"],
              structuredOutput: false,
            },
            options: {},
            requestedAccess: "read_only",
            requiresEvals: ["code-review"],
          },
          timeoutMs: 300_000,
          maxRounds: 2,
          softCapRatio: 0.75,
          softCapMaxMs: 1_200_000,
        },
      },
      checkerCaps: {
        noProgressTimeoutMs: 900_000,
        wallTimeoutMs: 3_600_000,
      },
    });
  });

  test("parseResolveModelsReply maps v19 infeasible+earliestResetAt to quota_exhausted and invalid errors[] to reason", () => {
    const quotaReply = parseResolveModelsReply({
      status: "infeasible",
      reason: "No usable qualified route for slot(s): reviewer.",
      earliestResetAt: "2026-12-10T00:00:00.000Z",
    });
    expect(quotaReply.ok).toBe(false);
    expect(quotaReply.status).toBe("quota_exhausted");
    expect(quotaReply.earliestResetAt).toBe("2026-12-10T00:00:00.000Z");

    const unsatReply = parseResolveModelsReply({
      status: "infeasible",
      reason: "No assignment satisfies every constraint.",
      earliestResetAt: null,
    });
    expect(unsatReply.ok).toBe(false);
    expect(unsatReply.status).toBe("unsatisfiable");
    expect(unsatReply.earliestResetAt).toBeUndefined();

    const invalidReply = parseResolveModelsReply({
      status: "invalid",
      errors: ["Slot builder requires unknown eval foo."],
    });
    expect(invalidReply.ok).toBe(false);
    expect(invalidReply.status).toBe("unsatisfiable");
    expect(invalidReply.reason).toBe("Slot builder requires unknown eval foo.");
  });

  test("parseValidateAssignmentReply and parseReportRouteHealthReply parse v19 shapes", () => {
    expect(parseValidateAssignmentReply({ valid: true, violations: [] })).toEqual({
      ok: true,
      refusals: [],
    });

    const invalid = parseValidateAssignmentReply({
      valid: false,
      violations: [
        "Slot reviewer: gemini-4-neon on antigravity is not a usable qualified route.",
        "Constraint different_family between key_writer_a and key_writer_b does not hold.",
      ],
    });
    expect(invalid.ok).toBe(false);
    expect(invalid.violations).toHaveLength(2);
    expect(invalid.refusals).toEqual([
      {
        slot: "reviewer",
        code: "unavailable",
        reason: "Slot reviewer: gemini-4-neon on antigravity is not a usable qualified route.",
      },
      {
        slot: "key_writer_a",
        code: "unavailable",
        reason: "Constraint different_family between key_writer_a and key_writer_b does not hold.",
      },
      {
        slot: "key_writer_b",
        code: "unavailable",
        reason: "Constraint different_family between key_writer_a and key_writer_b does not hold.",
      },
    ]);

    const healthReply = parseReportRouteHealthReply({
      key: "codex:gpt-6.2-sol:default",
      canonicalModel: "gpt-6.2-sol",
      health: {
        tier: "tripped",
        usable: false,
        headroomPercent: null,
        recoversAt: "2026-12-10T01:00:00.000Z",
        quotaRecovery: true,
        reason: "quota_exhausted",
      },
    });
    expect(healthReply).toEqual({
      ok: true,
      key: "codex:gpt-6.2-sol:default",
      canonicalModel: "gpt-6.2-sol",
      tripped: true,
      earliestResetAt: "2026-12-10T01:00:00.000Z",
    });
  });
});
