#!/usr/bin/env bun
import { spawn } from "node:child_process";
import { closeSync, constants, existsSync, openSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getRunStatus, initializeRun, runDriver } from "./driver.ts";
import { resolveRunPaths, resolveStateDir, writeWorkerMeta } from "./journal.ts";
import { runPreflight } from "./preflight.ts";
import { resolveBun } from "./t3.ts";

interface ParsedFlags {
  readonly positionals: string[];
  readonly flags: Record<string, string | boolean>;
}

function parseArgs(argv: ReadonlyArray<string>): ParsedFlags {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const booleanFlags = new Set(["detach", "foreground", "json", "help", "allow-issue-retry"]);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-h") {
      flags.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      const name = arg.slice(2, eqIdx);
      const rawVal = arg.slice(eqIdx + 1);
      if (booleanFlags.has(name)) {
        if (rawVal === "true") flags[name] = true;
        else if (rawVal === "false") flags[name] = false;
        else throw new Error(`Boolean flag --${name} expects 'true' or 'false', got '${rawVal}'.`);
      } else {
        flags[name] = rawVal;
      }
      continue;
    }
    const name = arg.slice(2);
    if (booleanFlags.has(name)) {
      const next = argv[i + 1];
      if (next !== undefined && (next.toLowerCase() === "true" || next.toLowerCase() === "false")) {
        throw new Error(
          `Boolean flag --${name} does not take a separate value; use --flag=false (e.g. --${name}=${next.toLowerCase()}).`,
        );
      }
      flags[name] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`Flag --${name} requires a value.`);
    }
    flags[name] = next;
    i += 1;
  }
  return { positionals, flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const val = flags[name];
  return typeof val === "string" ? val : undefined;
}

function usage(): string {
  return [
    "Usage:",
    "  fullsend start [\"<request>\" | --request-file <path>] [--detach | --foreground] [--state-dir <dir>] [--repo <owner/repo>] [--repo-root <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]",
    "  fullsend status <run-id> [--state-dir <dir>] [--json]",
    "  fullsend resume <run-id> [--detach | --foreground] [--allow-issue-retry] [--state-dir <dir>] [--lock <path>] [--mcp-url <url>] [--project-id <id>] [--json]",
    "  fullsend preflight [--lock <path>] [--state-dir <dir>] [--mcp-url <url>] [--json]",
  ].join("\n");
}

function spawnDetachedWorker(
  runId: string,
  stateDir: string,
  opts: {
    readonly lockPath?: string;
    readonly mcpUrl?: string;
    readonly projectId?: string;
    readonly allowIssueRetry?: boolean;
  },
): { readonly pid: number } {
  const bunBin = resolveBun(process.env);
  const entryPath = fileURLToPath(import.meta.url);
  const runPaths = resolveRunPaths(stateDir, runId);
  const workerArgs = [entryPath, "_run", runId, "--state-dir", stateDir];
  if (opts.lockPath) workerArgs.push("--lock", opts.lockPath);
  if (opts.mcpUrl) workerArgs.push("--mcp-url", opts.mcpUrl);
  if (opts.projectId) workerArgs.push("--project-id", opts.projectId);
  if (opts.allowIssueRetry) workerArgs.push("--allow-issue-retry");

  const logFd = openSync(runPaths.workerLogPath, constants.O_CREAT | constants.O_APPEND | constants.O_WRONLY, 0o600);
  try {
    const child = spawn(bunBin, workerArgs, {
      detached: true,
      stdio: ["ignore", logFd, logFd],
      env: process.env,
    });
    if (!child.pid) {
      throw new Error("Failed to spawn detached fullsend worker (no PID returned).");
    }
    writeWorkerMeta(runPaths.workerMetaPath, {
      pid: child.pid,
      startedAt: new Date().toISOString(),
    });
    child.unref();
    return { pid: child.pid };
  } finally {
    closeSync(logFd);
  }
}

export async function runCli(argv: ReadonlyArray<string>): Promise<number> {
  const sub = argv[0];
  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    console.log(usage());
    return 0;
  }

  const { positionals, flags } = parseArgs(argv.slice(1));
  if (flags.help === true) {
    console.log(usage());
    return 0;
  }

  const asJson = flags.json === true;
  const stateDir = resolveStateDir(strFlag(flags, "state-dir"), process.env);
  const lockPath = strFlag(flags, "lock");
  const mcpUrl = strFlag(flags, "mcp-url");
  const projectId = strFlag(flags, "project-id");

  if (sub === "preflight") {
    if (positionals.length > 0) {
      throw new Error(`preflight takes no positional arguments; unexpected: ${positionals.join(" ")}`);
    }
    const res = await runPreflight({ lockPath, stateDir, mcpUrl });
    const summary = {
      ok: res.ok,
      bunPath: res.bunPath,
      lockPath: res.lockPath,
      lockSha256: res.lockSha256,
      origin: res.origin,
      tokenSid: res.tokenSid,
      tokenExpiresAt: res.tokenExpiresAt,
      tokenRemainingMs: res.tokenRemainingMs,
      warnings: res.warnings,
      errors: res.errors,
      roles: res.roles,
    };
    if (asJson) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log(`preflight: ${res.ok ? "OK" : "FAILED"}`);
      if (res.bunPath) console.log(`  bun: ${res.bunPath}`);
      console.log(`  lock: ${res.lockPath}${res.lockSha256 ? ` (${res.lockSha256.slice(0, 12)})` : ""}`);
      if (res.origin) console.log(`  t3: ${res.origin}`);
      if (res.tokenExpiresAt) console.log(`  token_expires_at: ${res.tokenExpiresAt}`);
      for (const w of res.warnings) console.log(`  warning: ${w}`);
      for (const e of res.errors) console.error(`  error: ${e}`);
    }
    return res.ok ? 0 : 1;
  }

  if (sub === "start") {
    const requestFile = strFlag(flags, "request-file");
    if (requestFile && positionals.length > 0) {
      throw new Error("Pass either a positional request string or --request-file, not both.");
    }
    let requestBytes: Uint8Array;
    if (requestFile) {
      requestBytes = readFileSync(requestFile);
    } else if (positionals.length === 1) {
      requestBytes = Buffer.from(positionals[0]!, "utf8");
    } else if (positionals.length > 1) {
      throw new Error(`start takes at most one positional request argument; unexpected: ${positionals.slice(1).join(" ")}`);
    } else {
      throw new Error("start requires a request string or --request-file <path>.");
    }
    if (requestBytes.byteLength === 0) {
      throw new Error("Request must be non-empty.");
    }

    const init = initializeRun({
      requestBytes,
      repoRoot: strFlag(flags, "repo-root"),
      repoSlug: strFlag(flags, "repo"),
      baseSha: strFlag(flags, "base-sha"),
      projectId,
      lockPath,
      mcpUrl,
      stateDir,
      runId: strFlag(flags, "run-id"),
    });

    if (flags.detach === true && flags.foreground === true) {
      throw new Error("Pass either --detach or --foreground, not both.");
    }
    const detach = flags.foreground === true ? false : flags.detach === false ? false : true;
    if (detach) {
      const { pid } = spawnDetachedWorker(init.runId, stateDir, { lockPath, mcpUrl, projectId });
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              runId: init.runId,
              pid,
              detached: true,
              requestSha256: init.requestSha256,
              runDir: init.runPaths.runDir,
            },
            null,
            2,
          ),
        );
      } else {
        console.log(init.runId);
      }
      return 0;
    }

    const finalState = await runDriver(init.runId, { stateDir, lockPath, mcpUrl, projectId });
    if (asJson) {
      console.log(JSON.stringify(getRunStatus(init.runId, stateDir), null, 2));
    } else {
      console.log(`${finalState.runId}: ${finalState.status} (stage=${finalState.currentStage})`);
    }
    return finalState.status === "completed" ? 0 : 1;
  }

  if (sub === "status") {
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "status requires <run-id>."
          : `status takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const runId = positionals[0]!;
    const status = getRunStatus(runId, stateDir);
    if (asJson) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      console.log(`run: ${status.runId}`);
      console.log(`  status: ${status.status}`);
      console.log(`  stage: ${status.stage} (completed: ${status.completedStages.join(", ") || "none"})`);
      if (status.requestSha256) console.log(`  request_sha256: ${status.requestSha256}`);
      if (status.baseSha) console.log(`  base_sha: ${status.baseSha}`);
      if (status.issueUrl) console.log(`  issue_url: ${status.issueUrl}`);
      if (status.bunPath) console.log(`  bun_path: ${status.bunPath}`);
      if (status.activeTransition) console.log(`  active_transition: ${status.activeTransition}`);
      if (status.activeThreadId) console.log(`  active_thread: ${status.activeThreadId}`);
      if (status.workerPid !== undefined) {
        console.log(`  worker_pid: ${status.workerPid} (${status.workerAlive ? "alive" : "stopped"})`);
      }
      if (status.truncatedTail) console.log("  journal_note: truncated trailing line detected (recoverable)");
      if (status.lastError) console.log(`  last_error: ${status.lastError}`);
    }
    return 0;
  }

  if (sub === "resume") {
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "resume requires <run-id>."
          : `resume takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const runId = positionals[0]!;
    const runPaths = resolveRunPaths(stateDir, runId);
    if (!existsSync(runPaths.runDir)) {
      throw new Error(`Run '${runId}' does not exist at '${runPaths.runDir}'.`);
    }
    const allowIssueRetry = flags["allow-issue-retry"] === true;
    if (flags.detach === true) {
      const { pid } = spawnDetachedWorker(runId, stateDir, { lockPath, mcpUrl, projectId, allowIssueRetry });
      if (asJson) {
        console.log(JSON.stringify({ runId, pid, detached: true }, null, 2));
      } else {
        console.log(runId);
      }
      return 0;
    }
    const finalState = await runDriver(runId, { stateDir, lockPath, mcpUrl, projectId, allowIssueRetry });
    if (asJson) {
      console.log(JSON.stringify(getRunStatus(runId, stateDir), null, 2));
    } else {
      console.log(`${finalState.runId}: ${finalState.status} (stage=${finalState.currentStage})`);
    }
    return finalState.status === "completed" ? 0 : 1;
  }

  if (sub === "_run") {
    if (positionals.length !== 1) {
      throw new Error(
        positionals.length === 0
          ? "_run requires <run-id>."
          : `_run takes exactly one <run-id> argument; unexpected: ${positionals.slice(1).join(" ")}`,
      );
    }
    const runId = positionals[0]!;
    const allowIssueRetry = flags["allow-issue-retry"] === true;
    const finalState = await runDriver(runId, { stateDir, lockPath, mcpUrl, projectId, allowIssueRetry });
    return finalState.status === "completed" ? 0 : 1;
  }

  throw new Error(`Unknown subcommand '${sub}'.\n${usage()}`);
}

if (import.meta.main) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exit(code);
    })
    .catch((err) => {
      console.error(`fullsend: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
