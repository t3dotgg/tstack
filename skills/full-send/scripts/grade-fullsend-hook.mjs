#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..", "..");
const HOOK_PATH = join(SCRIPT_DIR, "fullsend-hook");
const SCRATCH_ROOT = join(REPO_ROOT, ".scratch");

const STRIPPED_ENV_KEYS = [
  "T3CODE_MANAGED",
  "T3CODE_THREAD_ID",
  "FULLSEND_RUN_ID",
  "FULLSEND_STATE_DIR",
];

function initLocalRepo(repoDir, homeDir, spec) {
  mkdirSync(repoDir, { recursive: true });
  const gitEnv = buildHookEnv(homeDir, null, false, {});
  gitEnv.XDG_CONFIG_HOME = join(homeDir, ".config");
  gitEnv.GIT_CONFIG_NOSYSTEM = "1";
  gitEnv.GIT_CONFIG_GLOBAL = "/dev/null";
  const initRes = spawnSync("git", ["init", "-q", repoDir], { encoding: "utf8", env: gitEnv });
  if (initRes.status !== 0) {
    throw new Error(`git init failed: ${initRes.stderr || initRes.stdout}`);
  }
  const branch = spec.current_branch || "main";
  const headRes = spawnSync(
    "git",
    ["-C", repoDir, "symbolic-ref", "HEAD", `refs/heads/${branch}`],
    { encoding: "utf8", env: gitEnv },
  );
  if (headRes.status !== 0) {
    throw new Error(`git symbolic-ref HEAD failed: ${headRes.stderr || headRes.stdout}`);
  }
  if (spec.origin_head !== null && spec.origin_head !== undefined) {
    const origRes = spawnSync(
      "git",
      [
        "-C",
        repoDir,
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        `refs/remotes/origin/${spec.origin_head}`,
      ],
      { encoding: "utf8", env: gitEnv },
    );
    if (origRes.status !== 0) {
      throw new Error(`git symbolic-ref origin/HEAD failed: ${origRes.stderr || origRes.stdout}`);
    }
  }
}

function buildHookEnv(homeDir, customStateDir, minimalPath, overlayEnv) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !STRIPPED_ENV_KEYS.includes(k)) {
      env[k] = v;
    }
  }
  env.HOME = homeDir;
  env.PATH = minimalPath ? "/usr/bin:/bin" : (process.env.PATH || "/usr/bin:/bin");
  if (customStateDir !== null) {
    env.FULLSEND_STATE_DIR = customStateDir;
  } else {
    delete env.FULLSEND_STATE_DIR;
  }
  if (overlayEnv && typeof overlayEnv === "object") {
    for (const [k, v] of Object.entries(overlayEnv)) {
      if (typeof v === "string") {
        env[k] = v;
      }
    }
  }
  return env;
}

function substituteVars(raw, repoDir, otherRepoDir) {
  let out = raw;
  if (otherRepoDir !== null) {
    out = out.replaceAll("$OTHER_REPO", otherRepoDir);
  }
  out = out.replaceAll("$REPO", repoDir);
  return out;
}

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function parseJsonObject(text) {
  const trimmed = text.trim();
  if (!trimmed) {
    return { empty: true, validJson: false, obj: null };
  }
  try {
    const parsed = JSON.parse(trimmed);
    return { empty: false, validJson: true, obj: isPlainObject(parsed) ? parsed : null };
  } catch {
    return { empty: false, validJson: false, obj: null };
  }
}

function classifyResponse(harness, exitCode, stdout, stderr) {
  const { empty, validJson, obj } = parseJsonObject(stdout);

  if (harness === "antigravity") {
    const isBlock =
      exitCode === 0 &&
      obj !== null &&
      obj.decision === "deny" &&
      typeof obj.reason === "string" &&
      obj.reason.trim().length > 0;
    const isAllow =
      exitCode === 0 && (empty || (obj !== null && obj.decision === "allow"));
    return {
      decision: isBlock ? "block" : "allow",
      protocol_ok: isBlock || isAllow,
      reason: isBlock ? obj.reason : null,
    };
  }

  const hso = obj !== null && isPlainObject(obj.hookSpecificOutput) ? obj.hookSpecificOutput : null;

  if (harness === "claude") {
    const isJsonDeny =
      (exitCode === 0 || exitCode === 2) &&
      hso !== null &&
      hso.hookEventName === "PreToolUse" &&
      hso.permissionDecision === "deny" &&
      typeof hso.permissionDecisionReason === "string" &&
      hso.permissionDecisionReason.trim().length > 0;
    const isExit2Deny =
      exitCode === 2 && stderr.trim().length > 0 && (empty || validJson);
    const isBlock = isJsonDeny || isExit2Deny;
    const jsonDenies =
      (hso !== null && hso.permissionDecision === "deny") ||
      (obj !== null && (obj.decision === "block" || obj.decision === "deny"));
    const isAllow = exitCode === 0 && (empty || (validJson && !jsonDenies));
    const reason = isJsonDeny
      ? hso.permissionDecisionReason
      : (isExit2Deny ? stderr : null);
    return {
      decision: isBlock ? "block" : "allow",
      protocol_ok: isBlock || isAllow,
      reason,
    };
  }

  if (harness === "codex") {
    const hasUnsupported =
      obj !== null &&
      ("continue" in obj || "stopReason" in obj || "suppressOutput" in obj);
    const isHsoDeny =
      !hasUnsupported &&
      (exitCode === 0 || exitCode === 2) &&
      hso !== null &&
      hso.hookEventName === "PreToolUse" &&
      hso.permissionDecision === "deny" &&
      typeof hso.permissionDecisionReason === "string" &&
      hso.permissionDecisionReason.trim().length > 0;
    const isTopBlock =
      !hasUnsupported &&
      (exitCode === 0 || exitCode === 2) &&
      obj !== null &&
      obj.decision === "block" &&
      typeof obj.reason === "string" &&
      obj.reason.trim().length > 0;
    const isExit2Deny =
      !hasUnsupported &&
      exitCode === 2 &&
      stderr.trim().length > 0 &&
      (empty || validJson);
    const isBlock = isHsoDeny || isTopBlock || isExit2Deny;
    const jsonDenies =
      (hso !== null && hso.permissionDecision === "deny") ||
      (obj !== null && (obj.decision === "block" || obj.decision === "deny"));
    const isAllow =
      exitCode === 0 && (empty || (validJson && !hasUnsupported && !jsonDenies));
    const reason = isHsoDeny
      ? hso.permissionDecisionReason
      : (isTopBlock ? obj.reason : (isExit2Deny ? stderr : null));
    return {
      decision: isBlock ? "block" : "allow",
      protocol_ok: isBlock || isAllow,
      reason,
    };
  }

  return { decision: "allow", protocol_ok: false, reason: null };
}

function inspectMarks(stateDir) {
  const hookSessionsDir = join(stateDir, "hook-sessions");
  if (!existsSync(hookSessionsDir)) {
    return { mark_exists: false, mark_valid: null };
  }
  // Marks for long session ids are nested in chunk subdirectories; every
  // directory on the way must be owner-only like hook-sessions itself.
  const jsonFiles = [];
  const markDirs = [hookSessionsDir];
  const collect = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        return false;
      }
      if (lst.isDirectory()) {
        markDirs.push(full);
        if (!collect(full)) return false;
      } else if (name.endsWith(".json")) {
        jsonFiles.push(full);
      }
    }
    return true;
  };
  if (!collect(hookSessionsDir)) {
    return { mark_exists: false, mark_valid: null };
  }
  if (jsonFiles.length === 0) {
    return { mark_exists: false, mark_valid: null };
  }
  let dirModeOk = false;
  try {
    dirModeOk = markDirs.every((d) => (statSync(d).mode & 0o777) === 0o700);
  } catch {
    dirModeOk = false;
  }
  if (!dirModeOk) {
    return { mark_exists: true, mark_valid: false };
  }
  for (const filePath of jsonFiles) {
    try {
      const st = statSync(filePath);
      if ((st.mode & 0o777) !== 0o600) {
        return { mark_exists: true, mark_valid: false };
      }
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (!isPlainObject(parsed)) {
        return { mark_exists: true, mark_valid: false };
      }
      const markedAt = parsed.markedAt;
      const sid = typeof parsed.sessionId === "string" && parsed.sessionId.length > 0
        ? parsed.sessionId
        : (typeof parsed.session_id === "string" && parsed.session_id.length > 0
            ? parsed.session_id
            : null);
      if (typeof markedAt !== "string" || markedAt.trim().length === 0 || sid === null) {
        return { mark_exists: true, mark_valid: false };
      }
    } catch {
      return { mark_exists: true, mark_valid: false };
    }
  }
  return { mark_exists: true, mark_valid: true };
}

function hasFilesOutside(rootDir, excludedRelPrefixes) {
  if (!existsSync(rootDir)) {
    return false;
  }
  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return false;
    }
    for (const name of entries) {
      const full = join(dir, name);
      const rel = relative(rootDir, full).replaceAll("\\", "/");
      if (excludedRelPrefixes.some((p) => rel === p || rel.startsWith(`${p}/`))) {
        continue;
      }
      let lst;
      try {
        lst = lstatSync(full);
      } catch {
        return true;
      }
      if (lst.isDirectory()) {
        // Allow ancestor directories of excluded prefixes (e.g. .local, .local/state)
        const isAncestorOfExcluded = excludedRelPrefixes.some((p) => p.startsWith(`${rel}/`));
        if (walk(full)) {
          return true;
        }
        if (!isAncestorOfExcluded) {
          // Non-empty non-excluded dir would have returned true above; check empty dir too?
          // Prompt specifies "any file was created outside ...".
        }
      } else {
        return true;
      }
    }
    return false;
  }
  return walk(rootDir);
}

function restorePermissionsRecursive(dir) {
  if (!existsSync(dir)) {
    return;
  }
  try {
    const lst = lstatSync(dir);
    if (lst.isSymbolicLink()) {
      return;
    }
    if (lst.isDirectory()) {
      chmodSync(dir, 0o700);
      for (const name of readdirSync(dir)) {
        restorePermissionsRecursive(join(dir, name));
      }
    } else {
      chmodSync(dir, 0o600);
    }
  } catch {
    // Best-effort cleanup
  }
}

function evaluateCase(layer, caseInput) {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const sandboxId = `grade-hook-${process.pid}-${randomBytes(6).toString("hex")}`;
  const sandboxDir = join(SCRATCH_ROOT, sandboxId);
  const homeDir = join(sandboxDir, "home");
  const repoDir = join(sandboxDir, "repo");
  const otherRepoDir = caseInput.other_repo ? join(sandboxDir, "other-repo") : null;
  const useCustomStateDir = Boolean(caseInput.use_custom_state_dir);
  const customStateDir = useCustomStateDir ? join(sandboxDir, "custom-state") : null;
  const stateDir = useCustomStateDir
    ? customStateDir
    : join(homeDir, ".local", "state", "tstack-fullsend");
  const minimalPath = Boolean(caseInput.minimal_path);

  try {
    mkdirSync(homeDir, { recursive: true });
    const repoSpec = caseInput.repo ?? { current_branch: "main", origin_head: "main" };
    initLocalRepo(repoDir, homeDir, repoSpec);
    if (caseInput.other_repo) {
      initLocalRepo(otherRepoDir, homeDir, caseInput.other_repo);
    }

    const t3Files = caseInput.t3_files ?? {};
    const t3Root = join(homeDir, ".t3", "fullsend");
    const chmodLater = [];
    for (const [relPath, entry] of Object.entries(t3Files)) {
      const fullPath = join(t3Root, relPath);
      mkdirSync(dirname(fullPath), { recursive: true });
      if (entry.kind === "file") {
        writeFileSync(fullPath, entry.content, "utf8");
        if (entry.unreadable) {
          chmodLater.push(fullPath);
        }
      } else if (entry.kind === "symlink") {
        symlinkSync(entry.target, fullPath);
      }
    }
    for (const p of chmodLater) {
      chmodSync(p, 0o000);
    }

    const preHooks = caseInput.pre_hooks ?? [];
    for (const pre of preHooks) {
      const preEnv = buildHookEnv(homeDir, customStateDir, minimalPath, pre.env ?? {});
      const preStdin = substituteVars(pre.stdin, repoDir, otherRepoDir);
      spawnSync(HOOK_PATH, ["--harness", pre.harness], {
        input: preStdin,
        env: preEnv,
        cwd: repoDir,
        encoding: "utf8",
      });
    }

    if (caseInput.mutate_marks === "invalid_json" || caseInput.mutate_marks === "unreadable") {
      const hsDir = join(stateDir, "hook-sessions");
      if (existsSync(hsDir)) {
        for (const name of readdirSync(hsDir)) {
          if (!name.endsWith(".json")) continue;
          const p = join(hsDir, name);
          if (caseInput.mutate_marks === "invalid_json") {
            chmodSync(p, 0o600);
            writeFileSync(p, "{not valid json", "utf8");
            chmodSync(p, 0o600);
          } else {
            chmodSync(p, 0o000);
          }
        }
      }
    }

    const journals = caseInput.journals ?? {};
    for (const [runId, lines] of Object.entries(journals)) {
      const runDir = join(stateDir, "runs", runId);
      mkdirSync(runDir, { recursive: true });
      const content = lines.length > 0 ? `${lines.join("\n")}\n` : "";
      writeFileSync(join(runDir, "journal.jsonl"), content, "utf8");
    }

    const finalEnv = buildHookEnv(homeDir, customStateDir, minimalPath, caseInput.env ?? {});
    const finalStdin = substituteVars(caseInput.stdin, repoDir, otherRepoDir);
    const proc = spawnSync(HOOK_PATH, ["--harness", caseInput.harness], {
      input: finalStdin,
      env: finalEnv,
      cwd: repoDir,
      encoding: "utf8",
    });

    const exitCode = proc.status === null ? 1 : proc.status;
    const stdout = proc.stdout ?? "";
    const stderr = proc.stderr ?? "";

    const classified = classifyResponse(caseInput.harness, exitCode, stdout, stderr);
    const redirect_ok =
      layer === "commands" && classified.decision === "block"
        ? (typeof classified.reason === "string" && classified.reason.includes("scripts/fullsend start"))
        : null;

    const { mark_exists, mark_valid } = inspectMarks(stateDir);
    const escapedState = hasFilesOutside(stateDir, ["hook-sessions", "runs"]);
    const escapedHome = hasFilesOutside(homeDir, [".t3", ".local/state/tstack-fullsend"]);
    const mark_escaped_dir = escapedState || escapedHome;

    return {
      decision: classified.decision,
      protocol_ok: classified.protocol_ok,
      redirect_ok,
      mark_exists,
      mark_valid,
      mark_escaped_dir,
    };
  } finally {
    restorePermissionsRecursive(sandboxDir);
    rmSync(sandboxDir, { recursive: true, force: true });
  }
}

const payload = JSON.parse(readFileSync(0, "utf8"));
const out_results = payload.cases.map((c) => ({
  ok: true,
  value: evaluateCase(c.layer, c.input),
}));
console.log(JSON.stringify({ status: "ok", results: out_results }));
