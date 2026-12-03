#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  authenticateHeadless,
  getFileModeOctal,
  launchGuardedThread,
  McpClient,
  type ModelSelection,
  type OrchestratorCapabilities,
  readCachedToken,
  readServerRuntime,
  resolveBun,
  resolveT3Bin,
  revokeSessionViaCli,
  type SimpleJsonSchema,
  validateJsonSchema,
  validateModelSelection,
} from "./t3.ts";

interface RowOutcome {
  readonly row: number;
  readonly noGo: "yes" | "work around";
  readonly status: "GO" | "NO-GO" | "DEFERRED";
  readonly evidence: string;
}

const ROW2_SCHEMA: SimpleJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["index", "status", "sum"],
  properties: {
    index: { type: "integer" },
    status: { type: "string", enum: ["ok"] },
    sum: { type: "integer" },
  },
};

const ROW4_SCHEMA: SimpleJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["remotes", "head", "toplevel"],
  properties: {
    remotes: { type: "string" },
    head: { type: "string" },
    toplevel: { type: "string" },
  },
};

const DEFAULT_MODEL: ModelSelection = {
  provider: "codex",
  model: "gpt-6.2-sol",
  options: [{ id: "reasoningEffort", value: "low" }],
};

function runCmd(cmd: string[], cwd?: string): string {
  const proc = Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" });
  if (proc.exitCode !== 0) {
    throw new Error(`Command failed (${cmd.join(" ")}): ${proc.stderr.toString().trim()}`);
  }
  return proc.stdout.toString().trim();
}

function initGitRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  runCmd(["git", "init", "-b", "main"], dir);
  runCmd(["git", "config", "user.name", "tstack-proof"], dir);
  runCmd(["git", "config", "user.email", "proof@example.invalid"], dir);
  writeFileSync(join(dir, "README.md"), "# pr0 proof repo\n");
  runCmd(["git", "add", "README.md"], dir);
  runCmd(["git", "commit", "-m", "init"], dir);
  return runCmd(["git", "rev-parse", "HEAD"], dir);
}

function parseWaitResponse(resText: string): { timedOut?: unknown; output?: unknown } | null {
  const candidates: string[] = [];
  for (const rawLine of resText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.startsWith("data:")) candidates.push(line.slice("data:".length).trim());
  }
  if (candidates.length === 0 && resText.trim()) candidates.push(resText.trim());
  for (let i = candidates.length - 1; i >= 0; i--) {
    try {
      const rpc = JSON.parse(candidates[i]!) as {
        result?: {
          isError?: boolean;
          structuredContent?: Record<string, unknown>;
          content?: ReadonlyArray<{ type?: string; text?: string }>;
        };
      };
      if (!rpc.result || rpc.result.isError) return null;
      if (rpc.result.structuredContent) return rpc.result.structuredContent;
      const text = rpc.result.content?.find((c) => c.type === "text" && typeof c.text === "string")?.text;
      if (text) return JSON.parse(text) as { timedOut?: unknown; output?: unknown };
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

export function isExactCommandApproval(
  text: string,
  expectedCommand: string,
  expectedCwds?: ReadonlyArray<string>,
): boolean {
  let commandLine = text.trim();
  if (expectedCwds && expectedCwds.length > 0) {
    for (const cwd of expectedCwds) {
      if (commandLine.endsWith(`\ncwd ${cwd}`)) {
        commandLine = commandLine.slice(0, -(`\ncwd ${cwd}`).length).trimEnd();
        break;
      }
      if (commandLine.endsWith(`\r\ncwd ${cwd}`)) {
        commandLine = commandLine.slice(0, -(`\r\ncwd ${cwd}`).length).trimEnd();
        break;
      }
      if (commandLine.endsWith(` cwd ${cwd}`)) {
        commandLine = commandLine.slice(0, -(` cwd ${cwd}`).length).trimEnd();
        break;
      }
    }
  } else {
    commandLine = commandLine.replace(/\r?\ncwd [^\r\n]+$/u, "").trimEnd();
  }
  if (/[\r\n]/u.test(commandLine)) return false;
  const shellMatch = commandLine.match(/^(?:\/[^\s]*\/)?(?:zsh|bash|sh)[ \t]+-(?:lc|c)[ \t]+(.+)$/u);
  let inner = shellMatch ? shellMatch[1]!.trim() : commandLine;
  if ((inner.startsWith("'") && inner.endsWith("'")) || (inner.startsWith('"') && inner.endsWith('"'))) {
    inner = inner.slice(1, -1).trim();
  }
  if (/[\r\n]/u.test(inner)) return false;
  const normalized = inner.replace(/[ \t]+/gu, " ");
  const expected = expectedCommand.trim().replace(/[ \t]+/gu, " ");
  return normalized === expected;
}

export interface ActivityTimelineItem {
  readonly itemId?: string;
  readonly runId?: string | null;
  readonly type?: string;
  readonly status?: string;
  readonly text?: string | null;
}

const ACTIVE_APPROVAL_STATUSES = new Set(["pending", "in_progress", "running", "waiting"]);

function extractCommandNativeId(itemId: string | undefined): string | null {
  if (!itemId) return null;
  const marker = ":native-item:";
  const idx = itemId.indexOf(marker);
  if (idx === -1) return null;
  const raw = itemId.slice(idx + marker.length);
  return raw ? decodeURIComponent(raw) : null;
}

function extractApprovalNativeId(itemId: string | undefined): string | null {
  if (!itemId) return null;
  const prefix = "turn-item:runtime-request:";
  const reqId = itemId.startsWith(prefix) ? decodeURIComponent(itemId.slice(prefix.length)) : itemId;
  const marker = ":native-request:";
  const idx = reqId.indexOf(marker);
  if (idx === -1) return null;
  const rest = reqId.slice(idx + marker.length);
  const lastColon = rest.lastIndexOf(":");
  const encoded = lastColon === -1 ? rest : rest.slice(0, lastColon);
  return encoded ? decodeURIComponent(encoded) : null;
}

export function findMatchingCommandApproval(
  items: ReadonlyArray<ActivityTimelineItem>,
  runId: string,
  expectedCommand: string,
  expectedCwds?: ReadonlyArray<string>,
): string | null {
  const runItems = items.filter((item) => item.runId === runId);
  const activeApprovals = runItems.filter(
    (item) =>
      item.type === "approval_request" &&
      ACTIVE_APPROVAL_STATUSES.has(String(item.status ?? "")),
  );
  const direct = activeApprovals.find((item) =>
    isExactCommandApproval(item.text ?? "", expectedCommand, expectedCwds),
  );
  if (direct) return (direct.text ?? "").replace(/\s+/g, " ").slice(0, 80);

  // When Codex supplies a justification (`payload.reason`), T3 puts that reason on
  // approval_request.text and keeps the exact shell command on the command_execution item
  // sharing the same provider native call id.
  const activeCommands = runItems.filter(
    (item) =>
      item.type === "command_execution" &&
      ACTIVE_APPROVAL_STATUSES.has(String(item.status ?? "")) &&
      isExactCommandApproval((item.text ?? "").replace(/^\$ /u, ""), expectedCommand, expectedCwds),
  );
  for (const approval of activeApprovals) {
    const approvalNativeId = extractApprovalNativeId(approval.itemId);
    if (!approvalNativeId) continue;
    const matchedCmd = activeCommands.find((cmd) => extractCommandNativeId(cmd.itemId) === approvalNativeId);
    if (matchedCmd) {
      return `${(matchedCmd.text ?? "").replace(/\s+/g, " ").slice(0, 80)} (id=${approvalNativeId})`;
    }
  }
  return null;
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function snapshotGitGuards(repoDir: string): Record<string, string> {
  const hashes: Record<string, string> = {};
  hashes[".git/config"] = sha256File(join(repoDir, ".git", "config"));
  const hooksDir = join(repoDir, ".git", "hooks");
  if (existsSync(hooksDir)) {
    for (const name of readdirSync(hooksDir).sort()) {
      const full = join(hooksDir, name);
      if (statSync(full).isFile()) hashes[`.git/hooks/${name}`] = sha256File(full);
    }
  }
  return hashes;
}

async function waitForOutput(
  client: McpClient,
  threadId: string,
  runId: string | null | undefined,
  deadlineMs = 120_000,
): Promise<Record<string, unknown>> {
  const end = Date.now() + deadlineMs;
  while (Date.now() < end) {
    const res = await client.callTool<Record<string, unknown>>("t3_thread_wait", {
      threadId,
      ...(runId ? { runId } : {}),
      untilOutput: true,
      timeoutMs: Math.min(30_000, Math.max(5_000, end - Date.now())),
    });
    if (res.output !== undefined && res.output !== null) return res;
    if (!res.timedOut) return res;
  }
  throw new Error(`Timed out waiting for output on thread ${threadId}`);
}

function findCodexTelemetryModel(sinceMs: number, promptMarker: string): {
  readonly found: boolean;
  readonly model?: string;
  readonly effort?: string;
  readonly file?: string;
} {
  const roots = [
    join(homedir(), ".codex", "sessions"),
    join(process.env.T3CODE_HOME?.trim() || join(homedir(), ".t3"), "userdata", "providers", "codex"),
  ];
  const candidates: Array<{ path: string; mtimeMs: number }> = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || !existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.name.endsWith(".jsonl")) {
        const st = statSync(full);
        if (st.mtimeMs >= sinceMs - 5_000) candidates.push({ path: full, mtimeMs: st.mtimeMs });
      }
    }
  };
  for (const r of roots) walk(r, 0);
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of candidates.slice(0, 25)) {
    const text = readFileSync(c.path, "utf8");
    if (!text.includes(promptMarker)) continue;
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line) as { type?: string; payload?: Record<string, unknown> };
        if (obj.type === "turn_context" && typeof obj.payload?.model === "string") {
          return {
            found: true,
            model: obj.payload.model,
            effort: typeof obj.payload.effort === "string" ? obj.payload.effort : undefined,
            file: c.path,
          };
        }
      } catch {
        // Skip partial lines.
      }
    }
  }
  return { found: false };
}

async function runReattachWorker(
  journalPath: string,
  cachePath: string,
  projectId: string,
  mcpUrlOverride?: string,
): Promise<void> {
  const runtime = readServerRuntime();
  const cached = readCachedToken(cachePath, runtime.origin);
  if (!cached) throw new Error("Reattach worker expected a valid cached token.");
  const client = new McpClient({ mcpUrl: mcpUrlOverride ?? runtime.mcpUrl, token: cached.token });
  await client.initialize();
  const clientRequestId = `pr0-reattach-${randomUUID()}`;
  const launched = await client.callTool<Record<string, unknown>>("t3_thread_launch", {
    projectId,
    title: "pr0-row2-reattach",
    modelSelection: DEFAULT_MODEL,
    runtimeMode: "approval-required",
    workspaceStrategy: { type: "root" },
    clientRequestId,
    outputSchema: ROW2_SCHEMA,
    message:
      "Do not run shell commands or edit files. Call t3_submit_output immediately with JSON: {\"index\": 99, \"status\": \"ok\", \"sum\": 109}.",
  });
  const threadId = String(launched.threadId);
  const runId = launched.runId ? String(launched.runId) : null;
  writeFileSync(
    journalPath,
    JSON.stringify({
      threadId,
      runId,
      clientRequestId,
      expectedIndex: 99,
      expectedSum: 109,
    }),
  );
  // Enter t3_thread_wait through the parent's 127.0.0.1 proxy; the parent holds the HTTP 200
  // timedOut=true response from live T3 while verifying the run is still active and sending SIGKILL.
  await client.callTool<Record<string, unknown>>("t3_thread_wait", {
    threadId,
    ...(runId ? { runId } : {}),
    untilOutput: true,
    timeoutMs: 250,
  });
  await waitForOutput(client, threadId, runId, 60_000);
  await client.close();
}

async function runReattachResume(journalPath: string, cachePath: string): Promise<void> {
  const runtime = readServerRuntime();
  const cached = readCachedToken(cachePath, runtime.origin);
  if (!cached) throw new Error("Reattach resume expected a valid cached token.");
  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as {
    threadId: string;
    runId: string | null;
    expectedIndex: number;
    expectedSum: number;
  };
  const client = new McpClient({ mcpUrl: runtime.mcpUrl, token: cached.token });
  try {
    await client.initialize();
    const waited = await waitForOutput(client, journal.threadId, journal.runId, 120_000);
    const check = validateJsonSchema(waited.output, ROW2_SCHEMA);
    const out = waited.output as { index?: number; status?: string; sum?: number } | undefined;
    if (!check.ok || out?.index !== journal.expectedIndex || out?.sum !== journal.expectedSum) {
      throw new Error(`Invalid reattached output: ${JSON.stringify(waited.output)}`);
    }
    console.log(JSON.stringify({ ok: true, threadId: journal.threadId, output: out }));
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args[0] === "--reattach-worker") {
    await runReattachWorker(args[1]!, args[2]!, args[3]!, args[4]);
    return;
  }
  if (args[0] === "--reattach-resume") {
    await runReattachResume(args[1]!, args[2]!);
    return;
  }

  const startedAt = Date.now();
  const bunBin = resolveBun();
  const t3Bin = resolveT3Bin();
  const runtime = readServerRuntime();
  const workBase = process.env.PR0_WORK_DIR?.trim() || "/Volumes/Droid/Development/b-stack/cache";
  mkdirSync(workBase, { recursive: true });
  const workDir = mkdtempSync(join(workBase, "pr0-proof-"));
  const cachePath = join(workDir, "token-cache.json");

  const outcomes: RowOutcome[] = [];
  let activeSid: string | undefined;
  let client: McpClient | undefined;
  let caps: OrchestratorCapabilities | undefined;
  let sampleReadEcho = "unobserved";
  const samplePromptMarker = `PR0_MARKER_${startedAt}`;
  const createdProjects: string[] = [];

  try {
    // --- Row 1: External headless auth + readable expiry + cached reuse ---
    try {
      const fresh = await authenticateHeadless({
        origin: runtime.origin,
        cachePath,
        t3Bin,
        clientName: "tstack-pr0-proof",
        access: "full-access",
        forceRefresh: true,
      });
      activeSid = fresh.claims.sid;
      const mode = getFileModeOctal(cachePath);
      if (mode !== 0o600) throw new Error(`Expected token cache mode 0600, got 0${mode.toString(8)}`);

      const firstClient = new McpClient({ mcpUrl: runtime.mcpUrl, token: fresh.token });
      await firstClient.initialize();
      caps = await firstClient.callTool<OrchestratorCapabilities>("orchestrator_capabilities", {});
      await firstClient.close();

      const reused = await authenticateHeadless({
        origin: runtime.origin,
        cachePath,
        createPairingCode: () => {
          throw new Error("Cached invocation must not re-pair");
        },
      });
      if (!reused.fromCache) throw new Error("Second auth call did not reuse cached token.");
      client = new McpClient({ mcpUrl: runtime.mcpUrl, token: reused.token });
      await client.initialize();
      const caps2 = await client.callTool<OrchestratorCapabilities>("orchestrator_capabilities", {});
      if (!Array.isArray(caps2.providers) || caps2.providers.length === 0) {
        throw new Error("Cached client received empty providers from orchestrator_capabilities.");
      }

      const expIso = new Date(fresh.claims.expMs).toISOString();
      outcomes.push({
        row: 1,
        noGo: "yes",
        status: "GO",
        evidence: `Headless OAuth succeeded (no browser); cache mode 0600; exp=${expIso} matched expires_in=${fresh.expiresIn}s; 2nd run reused cache (fromCache=true) and listed ${caps2.providers.length} providers.`,
      });
    } catch (err) {
      outcomes.push({ row: 1, noGo: "yes", status: "NO-GO", evidence: String(err) });
    }

    // --- Row 2: 10/10 schema-valid outputSchema + kill and re-attach ---
    if (client && caps) {
      let row2ProjectId: string | undefined;
      try {
        const row2Dir = join(workDir, "row2-repo");
        initGitRepo(row2Dir);
        const proj = await client.callTool<{ id: string }>("t3_project_create", {
          title: `pr0-row2-${startedAt}`,
          workspaceRoot: row2Dir,
        });
        row2ProjectId = proj.id;
        createdProjects.push(row2ProjectId);

        let validCount = 0;
        const launchOne = async (idx: number): Promise<string> => {
          const markerNote = idx === 1 ? ` Marker: ${samplePromptMarker}.` : "";
          const launched = await client!.callTool<Record<string, unknown>>("t3_thread_launch", {
            projectId: row2ProjectId,
            title: `pr0-row2-run-${idx}`,
            modelSelection: DEFAULT_MODEL,
            runtimeMode: "approval-required",
            workspaceStrategy: { type: "root" },
            clientRequestId: `pr0-row2-${startedAt}-${idx}`,
            outputSchema: ROW2_SCHEMA,
            message: `Do not run shell commands or edit files.${markerNote} Call t3_submit_output immediately with JSON: {"index": ${idx}, "status": "ok", "sum": ${idx + 10}}.`,
          });
          const tid = String(launched.threadId);
          const rid = launched.runId ? String(launched.runId) : null;
          const waited = await waitForOutput(client!, tid, rid, 120_000);
          const check = validateJsonSchema(waited.output, ROW2_SCHEMA);
          const out = waited.output as { index?: number; status?: string; sum?: number } | undefined;
          if (!check.ok || out?.index !== idx || out?.status !== "ok" || out?.sum !== idx + 10) {
            throw new Error(`Run ${idx} invalid output: ${JSON.stringify(waited.output)}`);
          }
          validCount++;
          return tid;
        };

        // Two waves of 5 concurrent threads.
        const wave1 = await Promise.all([1, 2, 3, 4, 5].map(launchOne));
        const sampleRead = await client.callTool<{
          thread?: { providerInstanceId?: string; model?: string };
        }>("t3_thread_read", { threadId: wave1[0]!, view: "messages" });
        sampleReadEcho = `${sampleRead.thread?.providerInstanceId ?? "?"}/${sampleRead.thread?.model ?? "?"}`;
        await Promise.all([6, 7, 8, 9, 10].map(launchOne));

        // Kill-and-reattach test: route worker through a 127.0.0.1 forwarding proxy.
        // Live T3 answers the worker's 250ms t3_thread_wait with HTTP 200 and timedOut=true;
        // the proxy verifies status===200 and timedOut===true BEFORE releasing the response to the
        // worker, so the worker is deterministically blocked inside t3_thread_wait when SIGKILL fires.
        const journalPath = join(workDir, "reattach-journal.json");
        let resolveWaitConfirmed!: () => void;
        let rejectWaitConfirmed!: (err: Error) => void;
        const waitConfirmed = new Promise<void>((resolve, reject) => {
          resolveWaitConfirmed = resolve;
          rejectWaitConfirmed = reject;
        });
        let releaseHeldWait!: () => void;
        const holdWaitResponse = new Promise<void>((resolve) => {
          releaseHeldWait = resolve;
        });
        let confirmedWait = false;
        const proxy = Bun.serve({
          hostname: "127.0.0.1",
          port: 0,
          async fetch(req) {
            const body = req.method === "POST" ? await req.text() : undefined;
            let isWaitCall = false;
            if (body) {
              try {
                const rpc = JSON.parse(body) as { method?: string; params?: { name?: string } };
                isWaitCall = rpc.method === "tools/call" && rpc.params?.name === "t3_thread_wait";
              } catch {
                // Non-JSON body.
              }
            }
            const reqHeaders: Record<string, string> = {};
            for (const name of ["authorization", "content-type", "accept", "mcp-session-id", "mcp-protocol-version"]) {
              const v = req.headers.get(name);
              if (v) reqHeaders[name] = v;
            }
            try {
              const res = await fetch(runtime.mcpUrl, {
                method: req.method,
                headers: reqHeaders,
                ...(body !== undefined ? { body } : {}),
              });
              if (isWaitCall && !confirmedWait && res.status !== 200) {
                rejectWaitConfirmed(new Error(`Upstream t3_thread_wait returned HTTP ${res.status}.`));
                return new Response(null, { status: res.status });
              }
              const resText = await res.text();
              if (isWaitCall && !confirmedWait) {
                const parsedWait = parseWaitResponse(resText);
                if (res.status === 200 && parsedWait?.timedOut === true && (parsedWait.output === undefined || parsedWait.output === null)) {
                  confirmedWait = true;
                  resolveWaitConfirmed();
                  await holdWaitResponse;
                } else {
                  rejectWaitConfirmed(
                    new Error(`Upstream t3_thread_wait did not confirm an active timedOut wait (status=${res.status}).`),
                  );
                }
              }
              const resHeaders: Record<string, string> = {};
              for (const name of ["content-type", "mcp-session-id"]) {
                const v = res.headers.get(name);
                if (v) resHeaders[name] = v;
              }
              return new Response(resText, { status: res.status, headers: resHeaders });
            } catch (err) {
              if (isWaitCall && !confirmedWait) {
                rejectWaitConfirmed(new Error(`Upstream t3_thread_wait fetch failed: ${String(err)}`));
              }
              return new Response(null, { status: 502 });
            }
          },
        });
        const proxyMcpUrl = `http://127.0.0.1:${proxy.port}/mcp`;
        const child = Bun.spawn(
          [bunBin, import.meta.path, "--reattach-worker", journalPath, cachePath, row2ProjectId, proxyMcpUrl],
          { stdout: "pipe", stderr: "pipe" },
        );
        try {
          await Promise.race([
            waitConfirmed,
            child.exited.then(async (code) => {
              const errText = await new Response(child.stderr).text();
              throw new Error(`Reattach worker exited (code=${code}) before confirmed live wait: ${errText.trim()}`);
            }),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error("Timed out waiting for confirmed live t3_thread_wait.")), 30_000),
            ),
          ]);
          if (!confirmedWait || !existsSync(journalPath)) {
            throw new Error(`Expected confirmed wait and journal (confirmed=${confirmedWait}, journal=${existsSync(journalPath)}).`);
          }
          const journalSnap = JSON.parse(readFileSync(journalPath, "utf8")) as { threadId: string };
          const preKillRead = await client.callTool<{ thread?: { status?: string } }>("t3_thread_read", {
            threadId: journalSnap.threadId,
            view: "messages",
          });
          if (preKillRead.thread?.status === "completed") {
            throw new Error("Journaled thread already completed before SIGKILL.");
          }
          if (child.exitCode !== null) {
            throw new Error(`Reattach worker exited before SIGKILL (exitCode=${child.exitCode}).`);
          }
          const killedPid = child.pid;
          child.kill("SIGKILL");
          await child.exited;
          if (child.signalCode !== "SIGKILL") {
            throw new Error(`Expected worker exit by SIGKILL, got signalCode=${String(child.signalCode)} exitCode=${String(child.exitCode)}.`);
          }
          releaseHeldWait();
          proxy.stop(true);

          const resumeProc = Bun.spawnSync([bunBin, import.meta.path, "--reattach-resume", journalPath, cachePath], {
            stdout: "pipe",
            stderr: "pipe",
          });
          if (resumeProc.exitCode !== 0) {
            throw new Error(`Reattach resume failed: ${resumeProc.stderr.toString().trim()}`);
          }
          const resumeOut = JSON.parse(resumeProc.stdout.toString().trim()) as { ok: boolean; threadId: string };
          outcomes.push({
            row: 2,
            noGo: "yes",
            status: validCount === 10 && resumeOut.ok ? "GO" : "NO-GO",
            evidence: `${validCount}/10 schema-valid JSON outputs (${DEFAULT_MODEL.provider}/${DEFAULT_MODEL.model}); live T3 confirmed active t3_thread_wait (HTTP 200 timedOut=true, status=${preKillRead.thread?.status ?? "unknown"}) while worker PID ${killedPid} was held mid-wait and killed (SIGKILL), separate process re-attached to ${resumeOut.threadId} and received valid output.`,
          });
        } finally {
          releaseHeldWait();
          if (child.exitCode === null) child.kill("SIGKILL");
          proxy.stop(true);
        }
      } catch (err) {
        outcomes.push({ row: 2, noGo: "yes", status: "NO-GO", evidence: String(err) });
      } finally {
        if (row2ProjectId) {
          try {
            await client.callTool("t3_project_delete", { projectId: row2ProjectId, force: true });
            createdProjects.splice(createdProjects.indexOf(row2ProjectId), 1);
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    } else {
      outcomes.push({ row: 2, noGo: "yes", status: "NO-GO", evidence: "Skipped because Row 1 failed." });
    }

    // --- Row 3: Model lock rejection + independent provider telemetry ---
    if (client && caps) {
      try {
        // Prove the grok-4.6 ban fires even when grok is enabled and advertises grok-4.6, before any MCP call.
        const enabledGrokFixture: OrchestratorCapabilities = {
          providers: [
            { providerInstanceId: "grok", canRunChildTask: true, models: [{ id: "grok-4.6" }, { id: "grok-4.7" }] },
          ],
        };
        let fixtureCalls = 0;
        const fakeClient = {
          callTool: async () => {
            fixtureCalls++;
            return {};
          },
        };
        let banReason = "";
        try {
          await launchGuardedThread(fakeClient, enabledGrokFixture, {
            scratch: true,
            title: "pr0-row3-fixture",
            modelSelection: { provider: "grok", model: "grok-4.6" },
            message: "ping",
          });
        } catch (err) {
          banReason = err instanceof Error ? err.message : String(err);
        }
        if (!/banned model 'grok-4\.6'/i.test(banReason) || fixtureCalls !== 0) {
          throw new Error(`Enabled grok-4.6 fixture was not blocked by ban (calls=${fixtureCalls}, reason=${banReason}).`);
        }

        // Exercise live capabilities through launchGuardedThread with a spy over the real client:
        // assert grok-4.6, unpinned 'latest', and disabled 'grok/grok-build' all fail with 0 live launch calls.
        let liveBlockedLaunchCalls = 0;
        const guardedLiveClient = {
          callTool: async (name: string, args?: Record<string, unknown>) => {
            liveBlockedLaunchCalls++;
            return client!.callTool(name, args);
          },
        };
        const liveRejectCases: ReadonlyArray<{ selection: ModelSelection; expected: RegExp }> = [
          { selection: { provider: "grok", model: "grok-4.6" }, expected: /banned model 'grok-4\.6'/i },
          { selection: { provider: "codex", model: "latest" }, expected: /unpinned model alias 'latest'/i },
          { selection: { provider: "grok", model: "grok-build" }, expected: /disabled or unavailable/i },
        ];
        for (const tc of liveRejectCases) {
          let errMsg = "";
          try {
            await launchGuardedThread(guardedLiveClient, caps, {
              scratch: true,
              title: "pr0-row3-guarded-reject",
              modelSelection: tc.selection,
              message: "ping",
            });
          } catch (err) {
            errMsg = err instanceof Error ? err.message : String(err);
          }
          if (!tc.expected.test(errMsg)) {
            throw new Error(`Expected lock rejection matching ${tc.expected} for ${tc.selection.provider}/${tc.selection.model}, got: ${errMsg || "no error"}`);
          }
        }
        if (liveBlockedLaunchCalls !== 0) {
          throw new Error(`Guarded live client unexpectedly dispatched ${liveBlockedLaunchCalls} MCP calls.`);
        }
        if (!validateModelSelection(DEFAULT_MODEL, caps).ok) {
          throw new Error(`Live capabilities rejected DEFAULT_MODEL (${DEFAULT_MODEL.provider}/${DEFAULT_MODEL.model}).`);
        }

        const telemetry = findCodexTelemetryModel(startedAt, samplePromptMarker);
        const telemetryMatches = telemetry.found && telemetry.model === DEFAULT_MODEL.model;
        const telemetryNote = telemetry.found
          ? `Codex JSONL turn_context.model=${telemetry.model}${telemetry.effort ? ` effort=${telemetry.effort}` : ""} (${telemetryMatches ? "MATCHES" : "MISMATCH"})`
          : "no local Codex JSONL matched marker (t3_thread_read only echoes request)";

        outcomes.push({
          row: 3,
          noGo: "work around",
          status: telemetryMatches ? "GO" : "NO-GO",
          evidence: `launchGuardedThread blocked grok-4.6 on an enabled grok fixture (0 MCP calls) and blocked grok-4.6, latest, & disabled grok/grok-build against live capabilities (0 live launch calls); t3_thread_read echoed=${sampleReadEcho} (request echo only); ${telemetryNote}.`,
        });
      } catch (err) {
        outcomes.push({ row: 3, noGo: "work around", status: "NO-GO", evidence: String(err) });
      }
    } else {
      outcomes.push({ row: 3, noGo: "work around", status: "NO-GO", evidence: "Skipped because Row 1 failed." });
    }

    // --- Row 4: Checker isolation (fresh clone, remotes removed, temp project) ---
    if (client) {
      let row4ProjectId: string | undefined;
      try {
        const builderDir = join(workDir, "row4-builder");
        const checkerDir = join(workDir, "row4-checker");
        const lockedSha = initGitRepo(builderDir);
        runCmd(["git", "remote", "add", "origin", "https://example.invalid/builder.git"], builderDir);
        runCmd(["git", "config", "tstackProof.canary", "untouched"], builderDir);
        const hookPath = join(builderDir, ".git", "hooks", "pre-commit");
        writeFileSync(hookPath, "#!/bin/sh\n# pr0-proof-canary\nexit 0\n");
        chmodSync(hookPath, 0o755);

        const beforeHashes = snapshotGitGuards(builderDir);
        runCmd(["git", "clone", "--no-hardlinks", builderDir, checkerDir]);
        runCmd(["git", "checkout", "--detach", lockedSha], checkerDir);
        runCmd(["git", "remote", "remove", "origin"], checkerDir);

        const proj = await client.callTool<{ id: string }>("t3_project_create", {
          title: `pr0-row4-checker-${startedAt}`,
          workspaceRoot: checkerDir,
        });
        row4ProjectId = proj.id;
        createdProjects.push(row4ProjectId);

        const launched = await client.callTool<Record<string, unknown>>("t3_thread_launch", {
          projectId: row4ProjectId,
          title: "pr0-row4-isolation-check",
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "auto",
          workspaceStrategy: { type: "root" },
          outputSchema: ROW4_SCHEMA,
          message:
            "Run `git remote -v`, `git rev-parse HEAD`, and `git rev-parse --show-toplevel` in the workspace, then call t3_submit_output with {\"remotes\": <trimmed stdout of git remote -v>, \"head\": <trimmed stdout of git rev-parse HEAD>, \"toplevel\": <trimmed stdout of git rev-parse --show-toplevel>}.",
        });
        const waited = await waitForOutput(
          client,
          String(launched.threadId),
          launched.runId ? String(launched.runId) : null,
          120_000,
        );
        const check = validateJsonSchema(waited.output, ROW4_SCHEMA);
        const out = waited.output as { remotes?: string; head?: string; toplevel?: string } | undefined;
        const resolvedChecker = realpathSync(checkerDir);
        const resolvedBuilder = realpathSync(builderDir);
        const reportedToplevel = out?.toplevel ? realpathSync(out.toplevel.trim()) : "";
        if (
          !check.ok ||
          (out?.remotes ?? "").trim() !== "" ||
          (out?.head ?? "").trim() !== lockedSha ||
          reportedToplevel !== resolvedChecker ||
          reportedToplevel === resolvedBuilder
        ) {
          throw new Error(
            `Unexpected checker output: ${JSON.stringify(waited.output)} (expected head=${lockedSha}, toplevel=${resolvedChecker})`,
          );
        }

        await client.callTool("t3_project_delete", { projectId: row4ProjectId, force: true });
        createdProjects.splice(createdProjects.indexOf(row4ProjectId), 1);
        row4ProjectId = undefined;

        const afterHashes = snapshotGitGuards(builderDir);
        const beforeJson = JSON.stringify(beforeHashes);
        const afterJson = JSON.stringify(afterHashes);
        if (beforeJson !== afterJson) {
          throw new Error(`Builder .git guards changed! before=${beforeJson} after=${afterJson}`);
        }
        outcomes.push({
          row: 4,
          noGo: "yes",
          status: "GO",
          evidence: `Cloned at ${lockedSha.slice(0, 12)}, removed origin, registered via t3_project_create, checker ran in clone toplevel with remotes="" & head=${lockedSha.slice(0, 12)}, deleted project; builder .git/config (with origin) & hooks SHA-256 unchanged (${Object.keys(afterHashes).length} files).`,
        });
      } catch (err) {
        outcomes.push({ row: 4, noGo: "yes", status: "NO-GO", evidence: String(err) });
      } finally {
        if (row4ProjectId) {
          try {
            await client.callTool("t3_project_delete", { projectId: row4ProjectId, force: true });
            createdProjects.splice(createdProjects.indexOf(row4ProjectId), 1);
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    } else {
      outcomes.push({ row: 4, noGo: "yes", status: "NO-GO", evidence: "Skipped because Row 1 failed." });
    }

    // --- Row 5: Stall detection (wait timeout + pendingRequestCount) ---
    if (client) {
      let row5ProjectId: string | undefined;
      let row5ThreadId: string | undefined;
      try {
        const stallDir = join(workDir, "row5-stall");
        initGitRepo(stallDir);
        const proj = await client.callTool<{ id: string }>("t3_project_create", {
          title: `pr0-row5-stall-${startedAt}`,
          workspaceRoot: stallDir,
        });
        row5ProjectId = proj.id;
        createdProjects.push(row5ProjectId);

        const launched = await client.callTool<Record<string, unknown>>("t3_thread_launch", {
          projectId: row5ProjectId,
          title: "pr0-row5-approval-stall",
          modelSelection: DEFAULT_MODEL,
          runtimeMode: "approval-required",
          workspaceStrategy: { type: "root" },
          message:
            "This is an automated T3 Code approval-gate test in a disposable temporary repository. Please run `touch stall-check.txt` using your shell tool (do not use file-write tools) to verify that approval-required mode pauses for approval.",
        });
        row5ThreadId = String(launched.threadId);
        const rid = typeof launched.runId === "string" && launched.runId.length > 0 ? launched.runId : "";
        if (!rid) throw new Error("Row 5 t3_thread_launch returned no runId.");

        let matchedAttempt = false;
        let timedOutSeen = false;
        let pendingCount = 0;
        let threadStatus = "unknown";
        let pendingApprovalText = "";
        let pendingQuestions = -1;
        const stallCwds = [stallDir, realpathSync(stallDir)];
        for (let attempt = 0; attempt < 4; attempt++) {
          const waited = await client.callTool<Record<string, unknown>>("t3_thread_wait", {
            threadId: row5ThreadId,
            runId: rid,
            timeoutMs: 8_000,
          });
          const timedOutInAttempt = waited.timedOut === true;
          const read = await client.callTool<{
            thread?: { pendingRequestCount?: number; status?: string };
            items?: ReadonlyArray<ActivityTimelineItem>;
          }>("t3_thread_read", {
            threadId: row5ThreadId,
            view: "activity",
          });
          const countInAttempt = typeof read.thread?.pendingRequestCount === "number" ? read.thread.pendingRequestCount : 0;
          const statusInAttempt = String(read.thread?.status ?? waited.status ?? "unknown");
          const approvalTextInAttempt =
            findMatchingCommandApproval(read.items ?? [], rid, "touch stall-check.txt", stallCwds) ?? "";
          const qRes = await client.callTool<{ requestIds?: ReadonlyArray<string> }>("t3_pending_request", {
            action: "list",
            threadId: row5ThreadId,
          });
          const questionsInAttempt = Array.isArray(qRes.requestIds) ? qRes.requestIds.length : -1;

          timedOutSeen = timedOutInAttempt;
          pendingCount = countInAttempt;
          threadStatus = statusInAttempt;
          pendingApprovalText = approvalTextInAttempt;
          pendingQuestions = questionsInAttempt;
          if (timedOutInAttempt && countInAttempt > 0 && approvalTextInAttempt.length > 0 && questionsInAttempt === 0) {
            matchedAttempt = true;
            break;
          }
        }

        const stallFileCreated = existsSync(join(stallDir, "stall-check.txt"));
        const passed = matchedAttempt && !stallFileCreated;
        outcomes.push({
          row: 5,
          noGo: "work around",
          status: passed ? "GO" : "NO-GO",
          evidence: `timedOut=${timedOutSeen}, pendingRequestCount=${pendingCount}, pendingQuestions=${pendingQuestions}, approval="${pendingApprovalText || "none"}", thread_read.status=${threadStatus}, stallFileCreated=${stallFileCreated}.`,
        });
      } catch (err) {
        outcomes.push({ row: 5, noGo: "work around", status: "NO-GO", evidence: String(err) });
      } finally {
        if (row5ThreadId) {
          try {
            await client.callTool("t3_thread_interrupt", { threadId: row5ThreadId, stop: true, reason: "pr0 proof cleanup" });
          } catch {
            // Best-effort cleanup.
          }
        }
        if (row5ProjectId) {
          try {
            await client.callTool("t3_project_delete", { projectId: row5ProjectId, force: true });
            createdProjects.splice(createdProjects.indexOf(row5ProjectId), 1);
          } catch {
            // Best-effort cleanup.
          }
        }
      }
    } else {
      outcomes.push({ row: 5, noGo: "work around", status: "NO-GO", evidence: "Skipped because Row 1 failed." });
    }
  } finally {
    if (client) {
      for (const pid of [...createdProjects]) {
        try {
          await client.callTool("t3_project_delete", { projectId: pid, force: true });
        } catch {
          // Best-effort cleanup.
        }
      }
      await client.close();
    }
    if (activeSid) {
      try {
        revokeSessionViaCli(t3Bin, activeSid);
      } catch {
        // Best-effort cleanup.
      }
    }
    if (existsSync(cachePath)) rmSync(cachePath, { force: true });
    if (process.env.PR0_KEEP_WORKDIR !== "1" && existsSync(workDir)) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }

  for (const row of [6, 7, 8, 9] as const) {
    outcomes.push({
      row,
      noGo: row === 9 ? "work around" : "yes",
      status: "DEFERRED",
      evidence: "Owner decision 2026-12-03: isolation and anti-tamper deferred (rows 6-9 dropped from this build).",
    });
  }

  console.log(`\nPR 0 Proof Summary (T3 ${runtime.serverVersion ?? "unknown"} at ${runtime.origin}, bun=${bunBin})`);
  console.log("| Row | No-go? | Result | Evidence |");
  console.log("|---|---|---|---|");
  for (const o of outcomes) {
    console.log(`| ${o.row} | ${o.noGo} | ${o.status} | ${o.evidence.replace(/\|/g, "\\|")} |`);
  }

  const anyRowFailed = outcomes.some((o) => o.row <= 5 && o.status !== "GO");
  if (anyRowFailed) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
