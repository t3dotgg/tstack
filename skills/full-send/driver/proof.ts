#!/usr/bin/env bun
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  authenticateHeadless,
  getFileModeOctal,
  McpClient,
  McpToolError,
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
  required: ["remotes", "head"],
  properties: {
    remotes: { type: "string" },
    head: { type: "string" },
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

async function runReattachWorker(journalPath: string, cachePath: string, projectId: string): Promise<void> {
  const runtime = readServerRuntime();
  const cached = readCachedToken(cachePath, runtime.origin);
  if (!cached) throw new Error("Reattach worker expected a valid cached token.");
  const client = new McpClient({ mcpUrl: runtime.mcpUrl, token: cached.token });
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
  writeFileSync(
    journalPath,
    JSON.stringify({
      threadId: launched.threadId,
      runId: launched.runId ?? null,
      clientRequestId,
      expectedIndex: 99,
      expectedSum: 109,
    }),
  );
  console.log("JOURNAL_READY");
  await waitForOutput(client, String(launched.threadId), launched.runId ? String(launched.runId) : null, 60_000);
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
    await runReattachWorker(args[1]!, args[2]!, args[3]!);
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
  const workDir =
    process.env.PR0_WORK_DIR?.trim() ||
    join("/Volumes/Droid/Development/b-stack/cache", `pr0-proof-${startedAt}`);
  mkdirSync(workDir, { recursive: true });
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

        // Kill-and-reattach test with an isolated child bun process (kill ONLY its PID).
        const journalPath = join(workDir, "reattach-journal.json");
        const child = Bun.spawn([bunBin, import.meta.path, "--reattach-worker", journalPath, cachePath, row2ProjectId], {
          stdout: "pipe",
          stderr: "pipe",
        });
        const reader = child.stdout.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        const readyDeadline = Date.now() + 30_000;
        while (!buf.includes("JOURNAL_READY") && Date.now() < readyDeadline) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buf += decoder.decode(chunk.value, { stream: true });
        }
        reader.releaseLock();
        if (!existsSync(journalPath)) {
          child.kill("SIGKILL");
          throw new Error(`Reattach worker did not write journal. stderr=${await new Response(child.stderr).text()}`);
        }
        const killedPid = child.pid;
        child.kill("SIGKILL");
        await child.exited;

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
          evidence: `${validCount}/10 schema-valid JSON outputs (${DEFAULT_MODEL.provider}/${DEFAULT_MODEL.model}); killed worker PID ${killedPid} mid-wait, separate process re-attached to ${resumeOut.threadId} and received valid output.`,
        });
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
        const lockGrok46 = validateModelSelection({ provider: "grok", model: "grok-4.6" }, caps);
        const lockLatest = validateModelSelection({ provider: "codex", model: "latest" }, caps);
        const lockDisabled = validateModelSelection({ provider: "grok", model: "grok-build" }, caps);
        const lockValid = validateModelSelection(DEFAULT_MODEL, caps);
        if (lockGrok46.ok || lockLatest.ok || lockDisabled.ok || !lockValid.ok) {
          throw new Error(
            `Lock checks failed: grok46=${lockGrok46.ok} latest=${lockLatest.ok} disabled=${lockDisabled.ok} valid=${lockValid.ok}`,
          );
        }

        let serverRejectedGrok = false;
        let serverRejectMsg = "";
        try {
          await client.callTool("t3_thread_launch", {
            scratch: true,
            title: "pr0-row3-grok-reject",
            modelSelection: { provider: "grok", model: "grok-4.6" },
            message: "ping",
          });
        } catch (err) {
          serverRejectedGrok = err instanceof McpToolError || err instanceof Error;
          serverRejectMsg = err instanceof Error ? err.message.slice(0, 140) : String(err);
        }

        const telemetry = findCodexTelemetryModel(startedAt, samplePromptMarker);
        const telemetryMatches = telemetry.found && telemetry.model === DEFAULT_MODEL.model;
        const telemetryNote = telemetry.found
          ? `Codex JSONL turn_context.model=${telemetry.model}${telemetry.effort ? ` effort=${telemetry.effort}` : ""} (${telemetryMatches ? "MATCHES" : "MISMATCH"})`
          : "no local Codex JSONL matched marker (t3_thread_read only echoes request)";

        outcomes.push({
          row: 3,
          noGo: "work around",
          status: serverRejectedGrok && telemetryMatches ? "GO" : "NO-GO",
          evidence: `Lock rejected grok-4.6, latest, and disabled grok/grok-build; T3 server also rejected grok-4.6 (${serverRejectMsg}); t3_thread_read echoed=${sampleReadEcho} (request echo only); ${telemetryNote}.`,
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
            "Run `git remote -v` and `git rev-parse HEAD` in the workspace, then call t3_submit_output with {\"remotes\": <trimmed stdout of git remote -v>, \"head\": <trimmed stdout of git rev-parse HEAD>}.",
        });
        const waited = await waitForOutput(
          client,
          String(launched.threadId),
          launched.runId ? String(launched.runId) : null,
          120_000,
        );
        const check = validateJsonSchema(waited.output, ROW4_SCHEMA);
        const out = waited.output as { remotes?: string; head?: string } | undefined;
        if (!check.ok || (out?.remotes ?? "").trim() !== "" || (out?.head ?? "").trim() !== lockedSha) {
          throw new Error(`Unexpected checker output: ${JSON.stringify(waited.output)} (expected head ${lockedSha})`);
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
          evidence: `Cloned at ${lockedSha.slice(0, 12)}, removed origin, registered via t3_project_create, checker saw remotes="" & head=${lockedSha.slice(0, 12)}, deleted project; builder .git/config & hooks SHA-256 unchanged (${Object.keys(afterHashes).length} files).`,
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
        const rid = launched.runId ? String(launched.runId) : undefined;

        let timedOutSeen = false;
        let pendingCount = 0;
        let threadStatus = "unknown";
        let listStatus = "unknown";
        for (let attempt = 0; attempt < 4; attempt++) {
          const waited = await client.callTool<Record<string, unknown>>("t3_thread_wait", {
            threadId: row5ThreadId,
            ...(rid ? { runId: rid } : {}),
            timeoutMs: 8_000,
          });
          if (waited.timedOut === true) timedOutSeen = true;
          const read = await client.callTool<{
            thread?: { pendingRequestCount?: number; status?: string };
          }>("t3_thread_read", {
            threadId: row5ThreadId,
            view: "messages",
          });
          pendingCount = typeof read.thread?.pendingRequestCount === "number" ? read.thread.pendingRequestCount : 0;
          threadStatus = String(read.thread?.status ?? waited.status ?? "unknown");
          const listed = await client.callTool<{ threads?: Array<{ threadId?: string; status?: string }> }>(
            "t3_thread_list",
            { projectId: row5ProjectId },
          );
          listStatus = String(listed.threads?.find((t) => t.threadId === row5ThreadId)?.status ?? "unknown");
          if (timedOutSeen && pendingCount > 0) break;
        }

        const stallFileCreated = existsSync(join(stallDir, "stall-check.txt"));
        const passed = timedOutSeen && pendingCount > 0 && !stallFileCreated;
        outcomes.push({
          row: 5,
          noGo: "work around",
          status: passed ? "GO" : "NO-GO",
          evidence: `timedOut=${timedOutSeen}, pendingRequestCount=${pendingCount}, thread_read.status=${threadStatus}, thread_list.status=${listStatus}, stallFileCreated=${stallFileCreated}.`,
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
