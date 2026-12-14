#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(SCRIPT_DIR, "..", "..", "..");
const INSTALLER_PATH = join(SCRIPT_DIR, "fullsend-install-hooks");
const HOOK_PATH = join(SCRIPT_DIR, "fullsend-hook");
const FIXTURES_DIR = join(REPO_ROOT, "tests", "fixtures", "fullsend_hook");
const CODEX_TRUST_FIXTURE = JSON.parse(
  readFileSync(join(FIXTURES_DIR, "codex_trust.json"), "utf8"),
);
const SCRATCH_ROOT = join(REPO_ROOT, ".scratch");

const FULLSEND_CMD_RE = /(?:^|[\s"'/\\])fullsend-hook(?=$|[\s"'])/;

function isPlainObject(val) {
  return val !== null && typeof val === "object" && !Array.isArray(val);
}

function deepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]));
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const keysA = Object.keys(a).sort();
    const keysB = Object.keys(b).sort();
    if (!deepEqual(keysA, keysB)) return false;
    return keysA.every((k) => deepEqual(a[k], b[k]));
  }
  return false;
}

function codePointSort(list) {
  return [...list].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function isFullsendCmd(cmd) {
  return typeof cmd === "string" && FULLSEND_CMD_RE.test(cmd);
}

function shellQuotePath(p) {
  if (p.length === 0) return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(p)) return p;
  return `'${p.replaceAll("'", "'\"'\"'")}'`;
}

function matcherMatchesTool(matcher, toolName) {
  if (matcher === undefined || matcher === null) return true;
  if (typeof matcher !== "string") return false;
  const trimmed = matcher.trim();
  if (trimmed === "" || trimmed === "*") return true;
  if (/^[A-Za-z0-9_,\-| ]+$/.test(trimmed)) {
    const parts = trimmed.split(/[|,]/).map((s) => s.trim());
    return parts.includes(toolName);
  }
  try {
    return new RegExp(trimmed).test(toolName);
  } catch {
    return false;
  }
}

// --- Independent Codex Hash & TOML Parser (pinned by codex_trust.json) ---

function canonicalJson(val) {
  if (val === null || typeof val !== "object") {
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) {
    return `[${val.map((x) => canonicalJson(x)).join(",")}]`;
  }
  const keys = codePointSort(Object.keys(val));
  const pairs = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`);
  return `{${pairs.join(",")}}`;
}

function codexEventToSnake(eventName) {
  if (Object.prototype.hasOwnProperty.call(CODEX_TRUST_FIXTURE.event_snake_names, eventName)) {
    return CODEX_TRUST_FIXTURE.event_snake_names[eventName];
  }
  return eventName.replace(/(?<!^)(?=[A-Z])/g, "_").toLowerCase();
}

function recomputeCodexHookTrust(canonicalHooksJsonPath, eventName, groupIdx, hookIdx, matcher, handler) {
  const eventSnake = codexEventToSnake(eventName);
  const defaults = CODEX_TRUST_FIXTURE.handler_defaults;
  const normHandler = {
    async: handler.async === undefined || handler.async === null ? defaults.async : Boolean(handler.async),
    command: handler.command,
    timeout:
      handler.timeout === undefined || handler.timeout === null
        ? defaults.timeout
        : Number(handler.timeout),
    type: typeof handler.type === "string" ? handler.type : defaults.type,
  };
  for (const optKey of CODEX_TRUST_FIXTURE.optional_handler_fields) {
    if (handler[optKey] !== undefined && handler[optKey] !== null) {
      normHandler[optKey] = handler[optKey];
    }
  }
  const identity = {
    event_name: eventSnake,
    hooks: [normHandler],
  };
  if (
    CODEX_TRUST_FIXTURE.tool_events_with_matcher.includes(eventName) &&
    typeof matcher === "string"
  ) {
    identity.matcher = matcher;
  }
  const digest = createHash("sha256").update(canonicalJson(identity), "utf8").digest("hex");
  return {
    key: `${canonicalHooksJsonPath}:${eventSnake}:${groupIdx}:${hookIdx}`,
    trustedHash: `${CODEX_TRUST_FIXTURE.hash_prefix}${digest}`,
  };
}

function unescapeTomlBasic(body, multiline) {
  let idx = 0;
  if (multiline) {
    if (body.startsWith("\r\n")) idx = 2;
    else if (body.startsWith("\n")) idx = 1;
  }
  let out = "";
  while (idx < body.length) {
    const ch = body[idx];
    if (ch !== "\\") {
      out += ch;
      idx += 1;
      continue;
    }
    idx += 1;
    const esc = body[idx];
    idx += 1;
    if (multiline && (esc === " " || esc === "\t" || esc === "\r" || esc === "\n")) {
      while (idx < body.length && /[ \t\r\n]/.test(body[idx])) idx += 1;
      continue;
    }
    if (esc === "b") out += "\b";
    else if (esc === "t") out += "\t";
    else if (esc === "n") out += "\n";
    else if (esc === "f") out += "\f";
    else if (esc === "r") out += "\r";
    else if (esc === '"') out += '"';
    else if (esc === "\\") out += "\\";
    else if (esc === "u") {
      out += String.fromCodePoint(parseInt(body.slice(idx, idx + 4), 16));
      idx += 4;
    } else if (esc === "U") {
      out += String.fromCodePoint(parseInt(body.slice(idx, idx + 8), 16));
      idx += 8;
    } else {
      out += esc;
    }
  }
  return out;
}

function readTomlString(src, pos) {
  if (src.startsWith('"""', pos)) {
    let idx = pos + 3;
    while (idx < src.length) {
      if (src[idx] === "\\") {
        idx += 2;
        continue;
      }
      if (src.startsWith('"""', idx)) {
        let end = idx;
        while (end + 3 < src.length && src[end + 3] === '"') end += 1;
        return [unescapeTomlBasic(src.slice(pos + 3, end), true), end + 3];
      }
      idx += 1;
    }
    throw new Error("Unterminated multiline basic TOML string");
  }
  if (src.startsWith("'''", pos)) {
    let end = src.indexOf("'''", pos + 3);
    if (end === -1) throw new Error("Unterminated multiline literal TOML string");
    while (end + 3 < src.length && src[end + 3] === "'") end += 1;
    let body = src.slice(pos + 3, end);
    if (body.startsWith("\r\n")) body = body.slice(2);
    else if (body.startsWith("\n")) body = body.slice(1);
    return [body, end + 3];
  }
  if (src[pos] === '"') {
    let idx = pos + 1;
    while (idx < src.length) {
      if (src[idx] === "\\") {
        idx += 2;
        continue;
      }
      if (src[idx] === '"') {
        return [unescapeTomlBasic(src.slice(pos + 1, idx), false), idx + 1];
      }
      idx += 1;
    }
    throw new Error("Unterminated TOML basic string");
  }
  if (src[pos] === "'") {
    const end = src.indexOf("'", pos + 1);
    if (end === -1) throw new Error("Unterminated TOML literal string");
    return [src.slice(pos + 1, end), end + 1];
  }
  throw new Error(`Expected quote at ${pos}`);
}

function skipTomlHorizontalWs(src, pos) {
  while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
  return pos;
}

function skipTomlWsAndComments(src, pos) {
  while (pos < src.length) {
    if (src[pos] === " " || src[pos] === "\t" || src[pos] === "\r" || src[pos] === "\n") {
      pos += 1;
    } else if (src[pos] === "#") {
      const nl = src.indexOf("\n", pos);
      pos = nl === -1 ? src.length : nl + 1;
    } else {
      break;
    }
  }
  return pos;
}

function parseTomlKeyPath(src, pos) {
  const parts = [];
  while (true) {
    pos = skipTomlHorizontalWs(src, pos);
    if (pos >= src.length) throw new Error("Unexpected EOF in TOML key");
    if (src[pos] === '"' || src[pos] === "'") {
      const [seg, next] = readTomlString(src, pos);
      parts.push(seg);
      pos = next;
    } else {
      const start = pos;
      while (pos < src.length && /[A-Za-z0-9_-]/.test(src[pos])) pos += 1;
      if (pos === start) throw new Error(`Invalid TOML key char at ${pos}`);
      parts.push(src.slice(start, pos));
    }
    pos = skipTomlHorizontalWs(src, pos);
    if (pos < src.length && src[pos] === ".") {
      pos += 1;
      continue;
    }
    break;
  }
  return [parts, pos];
}

function assignNested(target, pathParts, val) {
  let cur = target;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    const seg = pathParts[i];
    if (Array.isArray(cur[seg])) {
      cur = cur[seg][cur[seg].length - 1];
    } else {
      if (!isPlainObject(cur[seg])) cur[seg] = {};
      cur = cur[seg];
    }
  }
  const leaf = pathParts[pathParts.length - 1];
  if (isPlainObject(cur[leaf]) && isPlainObject(val)) {
    for (const [k, v] of Object.entries(val)) {
      assignNested(cur[leaf], [k], v);
    }
  } else {
    cur[leaf] = val;
  }
}

function parseTomlValue(src, pos) {
  pos = skipTomlHorizontalWs(src, pos);
  if (pos >= src.length) throw new Error("Missing TOML value");
  const ch = src[pos];
  if (ch === '"' || ch === "'") {
    return readTomlString(src, pos);
  }
  if (ch === "[") {
    pos += 1;
    const arr = [];
    while (pos < src.length) {
      pos = skipTomlWsAndComments(src, pos);
      if (src[pos] === "]") return [arr, pos + 1];
      const [v, next] = parseTomlValue(src, pos);
      arr.push(v);
      pos = skipTomlWsAndComments(src, next);
      if (src[pos] === ",") pos += 1;
    }
    throw new Error("Unterminated TOML array");
  }
  if (ch === "{") {
    pos += 1;
    const obj = {};
    while (pos < src.length) {
      pos = skipTomlWsAndComments(src, pos);
      if (src[pos] === "}") return [obj, pos + 1];
      const [kParts, afterK] = parseTomlKeyPath(src, pos);
      let eqPos = skipTomlHorizontalWs(src, afterK);
      if (src[eqPos] !== "=") throw new Error("Expected '=' in inline table");
      const [v, next] = parseTomlValue(src, eqPos + 1);
      assignNested(obj, kParts, v);
      pos = skipTomlWsAndComments(src, next);
      if (src[pos] === ",") pos += 1;
    }
    throw new Error("Unterminated TOML inline table");
  }
  let end = pos;
  while (end < src.length && !/[\r\n#,}\]]/.test(src[end])) end += 1;
  const raw = src.slice(pos, end).trim();
  if (raw === "true") return [true, end];
  if (raw === "false") return [false, end];
  if (/^[+-]?\d+$/.test(raw) || /^[+-]?\d[\d_]*$/.test(raw)) {
    return [Number(raw.replaceAll("_", "")), end];
  }
  if (/^[+-]?\d[\d_]*\.[\d_]+(?:[eE][+-]?\d+)?$/.test(raw)) {
    return [Number(raw.replaceAll("_", "")), end];
  }
  return [raw, end];
}

function parseTomlDocument(src) {
  const root = {};
  let currentTarget = root;
  let pos = 0;
  while (pos < src.length) {
    pos = skipTomlWsAndComments(src, pos);
    if (pos >= src.length) break;
    if (src[pos] === "[") {
      const isArr = src[pos + 1] === "[";
      const [kParts, afterK] = parseTomlKeyPath(src, pos + (isArr ? 2 : 1));
      let closePos = skipTomlHorizontalWs(src, afterK);
      if (isArr) {
        if (!src.startsWith("]]", closePos)) throw new Error("Expected ']]'");
        closePos += 2;
        let cur = root;
        for (let i = 0; i < kParts.length - 1; i += 1) {
          const seg = kParts[i];
          if (Array.isArray(cur[seg])) cur = cur[seg][cur[seg].length - 1];
          else {
            if (!isPlainObject(cur[seg])) cur[seg] = {};
            cur = cur[seg];
          }
        }
        const leaf = kParts[kParts.length - 1];
        if (!Array.isArray(cur[leaf])) cur[leaf] = [];
        const elem = {};
        cur[leaf].push(elem);
        currentTarget = elem;
      } else {
        if (src[closePos] !== "]") throw new Error("Expected ']'");
        closePos += 1;
        let cur = root;
        for (const seg of kParts) {
          if (Array.isArray(cur[seg])) cur = cur[seg][cur[seg].length - 1];
          else {
            if (!isPlainObject(cur[seg])) cur[seg] = {};
            cur = cur[seg];
          }
        }
        currentTarget = cur;
      }
      pos = closePos;
      while (pos < src.length && (src[pos] === " " || src[pos] === "\t")) pos += 1;
      if (pos < src.length && src[pos] === "#") {
        const nl = src.indexOf("\n", pos);
        pos = nl === -1 ? src.length : nl + 1;
      }
      continue;
    }
    const [kParts, afterK] = parseTomlKeyPath(src, pos);
    const eqPos = skipTomlHorizontalWs(src, afterK);
    if (src[eqPos] !== "=") throw new Error(`Expected '=' at ${eqPos}`);
    const [val, afterV] = parseTomlValue(src, eqPos + 1);
    assignNested(currentTarget, kParts, val);
    pos = afterV;
  }
  return root;
}

// --- Filesystem Snapshot & Inspection Helpers ---

function snapshotTree(dirPath) {
  if (!existsSync(dirPath)) {
    try {
      lstatSync(dirPath);
    } catch {
      return null;
    }
  }
  const result = {};
  function walk(cur, prefix) {
    const names = codePointSort(readdirSync(cur));
    for (const name of names) {
      const full = join(cur, name);
      const rel = prefix ? `${prefix}/${name}` : name;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        result[rel] = { kind: "symlink", target: readlinkSync(full) };
      } else if (lst.isDirectory()) {
        result[rel] = { kind: "dir" };
        walk(full, rel);
      } else {
        result[rel] = { kind: "file", content: readFileSync(full).toString("base64") };
      }
    }
  }
  const rootStat = lstatSync(dirPath);
  if (rootStat.isSymbolicLink()) {
    return { ".": { kind: "symlink", target: readlinkSync(dirPath) } };
  }
  if (!rootStat.isDirectory()) {
    return { ".": { kind: "file", content: readFileSync(dirPath).toString("base64") } };
  }
  walk(dirPath, "");
  return result;
}

function hasAnyHookFileOrSymlink(dirs) {
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = readdirSync(cur);
      } catch {
        continue;
      }
      for (const name of entries) {
        if (name === "fullsend-hook") return true;
        const full = join(cur, name);
        try {
          const lst = lstatSync(full);
          if (lst.isDirectory() && !lst.isSymbolicLink()) {
            stack.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return false;
}

function hasStrayTempFiles(dirs, preExistingPaths) {
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = readdirSync(cur);
      } catch {
        continue;
      }
      for (const name of entries) {
        const full = join(cur, name);
        if (!preExistingPaths.has(full)) {
          if (
            name.endsWith(".tmp") ||
            name.startsWith(".fullsend-") ||
            name.startsWith(".tmp") ||
            name.endsWith("~")
          ) {
            return true;
          }
        }
        try {
          const lst = lstatSync(full);
          if (lst.isDirectory() && !lst.isSymbolicLink()) {
            stack.push(full);
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return false;
}

function stripFullsendFromEventsMap(eventsMap) {
  if (!isPlainObject(eventsMap)) return eventsMap;
  const copy = {};
  for (const [evName, groups] of Object.entries(eventsMap)) {
    if (!Array.isArray(groups)) {
      copy[evName] = groups;
      continue;
    }
    if (groups.length === 0) {
      copy[evName] = [];
      continue;
    }
    const keptGroups = [];
    for (const grp of groups) {
      if (!isPlainObject(grp) || !Array.isArray(grp.hooks)) {
        keptGroups.push(grp);
        continue;
      }
      const keptHooks = grp.hooks.filter(
        (h) => !(isPlainObject(h) && isFullsendCmd(h.command)),
      );
      if (keptHooks.length > 0) {
        keptGroups.push({ ...grp, hooks: keptHooks });
      }
    }
    if (keptGroups.length > 0) {
      copy[evName] = keptGroups;
    }
  }
  return copy;
}

function collectFullsendHandlers(eventsMap) {
  const out = [];
  if (!isPlainObject(eventsMap)) return out;
  for (const [evName, groups] of Object.entries(eventsMap)) {
    if (!Array.isArray(groups)) continue;
    groups.forEach((grp, gi) => {
      if (!isPlainObject(grp) || !Array.isArray(grp.hooks)) return;
      grp.hooks.forEach((hnd, hi) => {
        if (isPlainObject(hnd) && isFullsendCmd(hnd.command)) {
          out.push({ event: evName, groupIndex: gi, hookIndex: hi, group: grp, handler: hnd });
        }
      });
    });
  }
  return out;
}

function verifyUnrelatedHooksPreserved(preJson, postJson) {
  if (preJson === null) return true;
  if (!isPlainObject(postJson)) return false;
  for (const [k, v] of Object.entries(preJson)) {
    if (k === "hooks") continue;
    if (!deepEqual(postJson[k], v)) return false;
  }
  if ("hooks" in preJson && isPlainObject(preJson.hooks)) {
    if (!isPlainObject(postJson.hooks)) return false;
    const preStripped = stripFullsendFromEventsMap(preJson.hooks);
    const postStripped = stripFullsendFromEventsMap(postJson.hooks);
    for (const [evName, preGroups] of Object.entries(preStripped)) {
      if (!deepEqual(postStripped[evName], preGroups)) return false;
    }
  }
  return true;
}

function isSubsetTomlObject(expectedObj, actualObj, ignoreHooksStateKeys) {
  if (!isPlainObject(expectedObj) || !isPlainObject(actualObj)) {
    return deepEqual(expectedObj, actualObj);
  }
  for (const [k, v] of Object.entries(expectedObj)) {
    if (!(k in actualObj)) return false;
    if (k === "hooks" && isPlainObject(v) && isPlainObject(actualObj.hooks)) {
      for (const [hk, hv] of Object.entries(v)) {
        if (hk === "state" && isPlainObject(hv)) {
          if (!isPlainObject(actualObj.hooks.state)) return false;
          for (const [sk, sv] of Object.entries(hv)) {
            if (ignoreHooksStateKeys.has(sk)) continue;
            if (!deepEqual(actualObj.hooks.state[sk], sv)) return false;
          }
        } else if (!deepEqual(actualObj.hooks[hk], hv)) {
          return false;
        }
      }
      continue;
    }
    if (isPlainObject(v)) {
      if (!isSubsetTomlObject(v, actualObj[k], new Set())) return false;
    } else if (!deepEqual(actualObj[k], v)) {
      return false;
    }
  }
  return true;
}

function textContainsReference(dirs, needle) {
  if (!needle) return false;
  for (const dir of dirs) {
    if (!dir || !existsSync(dir)) continue;
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop();
      let entries;
      try {
        entries = readdirSync(cur);
      } catch {
        continue;
      }
      for (const name of entries) {
        const full = join(cur, name);
        try {
          const lst = lstatSync(full);
          if (lst.isDirectory() && !lst.isSymbolicLink()) {
            stack.push(full);
          } else if (lst.isFile()) {
            const txt = readFileSync(full, "utf8");
            if (txt.includes(needle)) return true;
          }
        } catch {
          // ignore
        }
      }
    }
  }
  return false;
}

function initGitRepo(repoDir, homeDir, tmpDir) {
  mkdirSync(repoDir, { recursive: true });
  const env = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: homeDir,
    TMPDIR: tmpDir,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  const r1 = spawnSync("git", ["init", "-q", repoDir], { env, encoding: "utf8" });
  if (r1.status !== 0) throw new Error(`git init failed: ${r1.stderr}`);
  const r2 = spawnSync("git", ["-C", repoDir, "symbolic-ref", "HEAD", "refs/heads/main"], {
    env,
    encoding: "utf8",
  });
  if (r2.status !== 0) throw new Error(`git symbolic-ref HEAD failed: ${r2.stderr}`);
  const r3 = spawnSync(
    "git",
    ["-C", repoDir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"],
    { env, encoding: "utf8" },
  );
  if (r3.status !== 0) throw new Error(`git symbolic-ref origin/HEAD failed: ${r3.stderr}`);
}

function substituteFixtureObj(val, mapping) {
  if (typeof val === "string") {
    let out = val;
    for (const [k, v] of Object.entries(mapping)) {
      out = out.replaceAll(k, v);
    }
    return out;
  }
  if (Array.isArray(val)) {
    return val.map((item) => substituteFixtureObj(item, mapping));
  }
  if (isPlainObject(val)) {
    const out = {};
    for (const [k, v] of Object.entries(val)) {
      out[k] = substituteFixtureObj(v, mapping);
    }
    return out;
  }
  return val;
}

function evaluateCase(layer, caseInput) {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const sandboxId = `grade-install-${process.pid}-${randomBytes(6).toString("hex")}`;
  const sandboxDir = join(SCRATCH_ROOT, sandboxId);
  const targetHome = join(sandboxDir, "target_home");
  const otherHome = join(sandboxDir, "other_home");
  const tmpDir = join(sandboxDir, "tmp");

  mkdirSync(targetHome, { recursive: true });
  mkdirSync(otherHome, { recursive: true });
  mkdirSync(tmpDir, { recursive: true });

  try {
    // 1. Materialise Claude
    const claudeDir = join(targetHome, ".claude");
    const claudeSettingsPath = join(claudeDir, "settings.json");
    if (caseInput.claude.dir_exists || caseInput.claude.settings_json !== null) {
      mkdirSync(claudeDir, { recursive: true });
    }
    if (caseInput.claude.settings_json !== null) {
      writeFileSync(
        claudeSettingsPath,
        `${JSON.stringify(caseInput.claude.settings_json, null, 2)}\n`,
        "utf8",
      );
    }

    // 2. Materialise Grok
    const grokDir = join(targetHome, ".grok");
    if (caseInput.grok.dir_exists || caseInput.grok.config_toml !== null) {
      mkdirSync(grokDir, { recursive: true });
    }
    if (caseInput.grok.config_toml !== null) {
      writeFileSync(join(grokDir, "config.toml"), caseInput.grok.config_toml, "utf8");
    }
    const preGrokSnapshot = snapshotTree(grokDir);

    // 3. Materialise Codex
    const defaultDotCodex = join(targetHome, ".codex");
    const targetCodexHome = caseInput.codex.use_env_codex_home
      ? join(targetHome, "custom-codex")
      : defaultDotCodex;
    if (caseInput.codex.use_env_codex_home && caseInput.codex.default_dot_codex_exists) {
      mkdirSync(defaultDotCodex, { recursive: true });
    }
    if (caseInput.codex.home_exists) {
      mkdirSync(targetCodexHome, { recursive: true });
      if (caseInput.codex.config_toml !== null) {
        writeFileSync(join(targetCodexHome, "config.toml"), caseInput.codex.config_toml, "utf8");
      }
      if (caseInput.codex.hooks_json !== null) {
        writeFileSync(
          join(targetCodexHome, "hooks.json"),
          `${JSON.stringify(caseInput.codex.hooks_json, null, 2)}\n`,
          "utf8",
        );
      }
    }
    const preDefaultDotCodexSnapshot = caseInput.codex.use_env_codex_home
      ? snapshotTree(defaultDotCodex)
      : null;

    // 4. Materialise Antigravity profiles
    const profileRecords = [];
    if (caseInput.antigravity.standalone !== null) {
      const pDir = join(targetHome, ".gemini");
      const cfgDir = join(pDir, "config");
      mkdirSync(cfgDir, { recursive: true });
      for (const [relName, content] of Object.entries(caseInput.antigravity.standalone.files)) {
        const fp = join(cfgDir, relName);
        mkdirSync(dirname(fp), { recursive: true });
        writeFileSync(fp, content, "utf8");
      }
      profileRecords.push({
        id: "standalone",
        dir: pDir,
        initialFiles: { ...caseInput.antigravity.standalone.files },
        preSnapshot: snapshotTree(cfgDir),
      });
    }
    for (const [id, spec] of Object.entries(caseInput.antigravity.t3_profiles)) {
      const pDir = join(targetHome, ".t3", "userdata", "providers", "antigravity", id);
      const cfgDir = join(pDir, "config");
      mkdirSync(cfgDir, { recursive: true });
      for (const [relName, content] of Object.entries(spec.files)) {
        const fp = join(cfgDir, relName);
        mkdirSync(dirname(fp), { recursive: true });
        writeFileSync(fp, content, "utf8");
      }
      profileRecords.push({
        id: `t3:${id}`,
        dir: pDir,
        initialFiles: { ...spec.files },
        preSnapshot: snapshotTree(cfgDir),
      });
    }
    const explicitCliArgs = [];
    for (const expSpec of caseInput.antigravity.explicit_profiles) {
      const pDir = join(sandboxDir, "explicit_antigravity", expSpec.name);
      const cfgDir = join(pDir, "config");
      mkdirSync(cfgDir, { recursive: true });
      for (const [relName, content] of Object.entries(expSpec.files)) {
        const fp = join(cfgDir, relName);
        mkdirSync(dirname(fp), { recursive: true });
        writeFileSync(fp, content, "utf8");
      }
      explicitCliArgs.push("--antigravity-profile", pDir);
      profileRecords.push({
        id: `explicit:${expSpec.name}`,
        dir: pDir,
        initialFiles: { ...expSpec.files },
        preSnapshot: snapshotTree(cfgDir),
      });
    }

    // 5. Determine installer binaries for second_run modes
    let runBinaries = [INSTALLER_PATH];
    let checkoutADir = null;
    let checkoutBDir = null;
    let lastResolvedHook = realpathSync(HOOK_PATH);

    if (caseInput.second_run === "same_checkout") {
      runBinaries = [INSTALLER_PATH, INSTALLER_PATH];
    } else if (caseInput.second_run === "moved_checkout") {
      checkoutADir = join(sandboxDir, "checkout_a");
      checkoutBDir = join(sandboxDir, "checkout_b");
      mkdirSync(checkoutADir, { recursive: true });
      mkdirSync(checkoutBDir, { recursive: true });
      for (const dir of [checkoutADir, checkoutBDir]) {
        copyFileSync(INSTALLER_PATH, join(dir, "fullsend-install-hooks"));
        chmodSync(join(dir, "fullsend-install-hooks"), 0o755);
        copyFileSync(HOOK_PATH, join(dir, "fullsend-hook"));
        chmodSync(join(dir, "fullsend-hook"), 0o755);
      }
      runBinaries = [
        join(checkoutADir, "fullsend-install-hooks"),
        join(checkoutBDir, "fullsend-install-hooks"),
      ];
      lastResolvedHook = realpathSync(join(checkoutBDir, "fullsend-hook"));
    }

    const buildInstallerEnv = () => {
      const env = {
        PATH: caseInput.minimal_path
          ? "/usr/bin:/bin"
          : (process.env.PATH || "/usr/bin:/bin"),
        HOME: caseInput.pass_home_flag ? otherHome : targetHome,
        TMPDIR: tmpDir,
      };
      if (caseInput.codex.use_env_codex_home) {
        env.CODEX_HOME = targetCodexHome;
      }
      return env;
    };

    const baseCliArgs = [];
    if (caseInput.pass_home_flag) {
      baseCliArgs.push("--home", targetHome);
    }
    baseCliArgs.push(...explicitCliArgs);

    // 6. Determine & materialise Codex shadow home
    const shadowMode = caseInput.codex_shadow.mode;
    const shadowDiscovery = caseInput.codex_shadow.discovery;
    const shadowDir =
      shadowDiscovery === "explicit"
        ? join(sandboxDir, "explicit_codex_shadow")
        : join(targetHome, ".t3", "userdata", "providers", "codex", "codex-managed", "shadow");

    if (shadowDiscovery === "default_t3") {
      const t3UserdataDir = join(targetHome, ".t3", "userdata");
      mkdirSync(t3UserdataDir, { recursive: true });
      writeFileSync(
        join(t3UserdataDir, "settings.json"),
        `${JSON.stringify(
          {
            providerInstances: {
              "codex-managed": {
                driver: "codex",
                enabled: true,
                config: {
                  setupMode: "managed",
                  shadowHomePath: shadowDir,
                },
              },
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
    }

    if (shadowMode === "symlink_all" || shadowMode === "equal_copy") {
      const bootstrapRes = spawnSync(runBinaries[0], baseCliArgs, {
        env: buildInstallerEnv(),
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      if (bootstrapRes.status !== 0) {
        throw new Error(`Bootstrap installer run failed: ${bootstrapRes.stderr || bootstrapRes.stdout}`);
      }
      mkdirSync(shadowDir, { recursive: true });
      if (shadowMode === "symlink_all") {
        symlinkSync(join(targetCodexHome, "hooks.json"), join(shadowDir, "hooks.json"));
        symlinkSync(join(targetCodexHome, "config.toml"), join(shadowDir, "config.toml"));
      } else {
        copyFileSync(join(targetCodexHome, "hooks.json"), join(shadowDir, "hooks.json"));
        copyFileSync(join(targetCodexHome, "config.toml"), join(shadowDir, "config.toml"));
      }
    } else if (shadowMode === "stale_content") {
      mkdirSync(shadowDir, { recursive: true });
      const staleCmd = "/stale/other-checkout/fullsend-hook --harness codex";
      writeFileSync(
        join(shadowDir, "hooks.json"),
        `${JSON.stringify(
          {
            hooks: {
              UserPromptSubmit: [{ hooks: [{ type: "command", command: staleCmd }] }],
              PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: staleCmd }] }],
            },
          },
          null,
          2,
        )}\n`,
        "utf8",
      );
      const staleKeyPre = `${join(realpathSync(shadowDir), "hooks.json")}:pre_tool_use:0:0`;
      const staleKeyUps = `${join(realpathSync(shadowDir), "hooks.json")}:user_prompt_submit:0:0`;
      writeFileSync(
        join(shadowDir, "config.toml"),
        `[hooks.state.${JSON.stringify(staleKeyPre)}]\ntrusted_hash = "sha256:${"0".repeat(64)}"\n\n` +
          `[hooks.state.${JSON.stringify(staleKeyUps)}]\ntrusted_hash = "sha256:${"1".repeat(64)}"\n`,
        "utf8",
      );
    } else if (shadowMode === "missing_files") {
      mkdirSync(shadowDir, { recursive: true });
    }

    const preShadowSnapshot = snapshotTree(shadowDir);

    const measuredArgs = [...baseCliArgs];
    if (shadowDiscovery === "explicit") {
      measuredArgs.push("--codex-shadow-home", shadowDir);
    }

    // Collect pre-existing file paths so no_stray_temp_files ignores any caller-created files
    const inspectedDirs = [
      targetHome,
      targetCodexHome,
      ...profileRecords.map((p) => p.dir),
    ];
    const preExistingPaths = new Set();
    for (const d of inspectedDirs) {
      if (!existsSync(d)) continue;
      const st = [d];
      while (st.length > 0) {
        const cur = st.pop();
        for (const name of readdirSync(cur)) {
          const full = join(cur, name);
          preExistingPaths.add(full);
          try {
            const lst = lstatSync(full);
            if (lst.isDirectory() && !lst.isSymbolicLink()) st.push(full);
          } catch {
            // ignore
          }
        }
      }
    }

    // 7. Execute measured run(s)
    const measuredRuns = [];
    let afterFirstRunSnapshots = null;

    for (let i = 0; i < runBinaries.length; i += 1) {
      const proc = spawnSync(runBinaries[i], measuredArgs, {
        env: buildInstallerEnv(),
        cwd: REPO_ROOT,
        encoding: "utf8",
      });
      measuredRuns.push({
        exitCode: proc.status === null ? 1 : proc.status,
        stdout: proc.stdout ?? "",
        stderr: proc.stderr ?? "",
      });
      if (i === 0 && caseInput.second_run === "same_checkout") {
        afterFirstRunSnapshots = {
          claude: snapshotTree(claudeDir),
          codex: snapshotTree(targetCodexHome),
          profiles: Object.fromEntries(
            profileRecords.map((p) => [p.id, snapshotTree(join(p.dir, "config"))]),
          ),
        };
      }
    }

    if (layer === "e2e") {
      return evaluateE2eLayer(
        caseInput.e2e_harness,
        sandboxDir,
        targetHome,
        tmpDir,
        claudeSettingsPath,
        targetCodexHome,
        profileRecords,
      );
    }

    // --- Layer "install" Evaluation ---
    const exit_zero = measuredRuns.every((r) => r.exitCode === 0);
    const stdout_non_empty = measuredRuns.every((r) => r.stdout.trim().length > 0);
    const real_home_untouched =
      !caseInput.pass_home_flag ||
      (existsSync(otherHome) && readdirSync(otherHome).length === 0);
    const no_copied_or_symlinked_hook = !hasAnyHookFileOrSymlink(inspectedDirs);
    const no_stray_temp_files = !hasStrayTempFiles(inspectedDirs, preExistingPaths);

    // Claude & Grok check
    const expectedClaudeCmd = `${shellQuotePath(lastResolvedHook)} --harness claude`;
    let claude_wired = false;
    let claudeParsed = null;
    try {
      if (existsSync(claudeSettingsPath)) {
        claudeParsed = JSON.parse(readFileSync(claudeSettingsPath, "utf8"));
        if (isPlainObject(claudeParsed) && isPlainObject(claudeParsed.hooks)) {
          const allFs = collectFullsendHandlers(claudeParsed.hooks);
          const upsFs = allFs.filter((x) => x.event === "UserPromptSubmit");
          const preFs = allFs.filter((x) => x.event === "PreToolUse");
          if (
            allFs.length === 2 &&
            upsFs.length === 1 &&
            preFs.length === 1 &&
            deepEqual(upsFs[0].handler, {
              type: "command",
              command: expectedClaudeCmd,
            }) &&
            deepEqual(preFs[0].handler, {
              type: "command",
              command: expectedClaudeCmd,
              onFailure: "block",
            }) &&
            matcherMatchesTool(preFs[0].group.matcher, "Bash") &&
            matcherMatchesTool(preFs[0].group.matcher, "run_terminal_command")
          ) {
            claude_wired = true;
          }
        }
      }
    } catch {
      claude_wired = false;
    }

    const claude_unrelated_preserved = verifyUnrelatedHooksPreserved(
      caseInput.claude.settings_json,
      claudeParsed,
    );
    const grok_untouched = deepEqual(preGrokSnapshot, snapshotTree(grokDir));

    // Codex check
    const expectedCodexCmd = `${shellQuotePath(lastResolvedHook)} --harness codex`;
    let codex_status = "invalid";
    let codex_trusted_hash_valid = false;
    let codexHooksParsed = null;
    let codexTomlParsed = null;
    const expectedCodexStateEntries = new Map();

    if (!caseInput.codex.home_exists) {
      codex_status = !existsSync(targetCodexHome) ? "skipped_absent" : "invalid";
    } else if (existsSync(targetCodexHome)) {
      const codexHooksPath = join(targetCodexHome, "hooks.json");
      const codexConfigPath = join(targetCodexHome, "config.toml");
      try {
        if (existsSync(codexHooksPath)) {
          codexHooksParsed = JSON.parse(readFileSync(codexHooksPath, "utf8"));
        }
        if (existsSync(codexConfigPath)) {
          codexTomlParsed = parseTomlDocument(readFileSync(codexConfigPath, "utf8"));
        }
        if (isPlainObject(codexHooksParsed) && isPlainObject(codexHooksParsed.hooks)) {
          const allFs = collectFullsendHandlers(codexHooksParsed.hooks);
          const upsFs = allFs.filter((x) => x.event === "UserPromptSubmit");
          const preFs = allFs.filter((x) => x.event === "PreToolUse");
          // Ensure no second full-send registration in config.toml outside hooks.state
          const preTomlForCheck =
            caseInput.codex.config_toml !== null
              ? parseTomlDocument(caseInput.codex.config_toml)
              : null;
          const preHooksTbl = isPlainObject(preTomlForCheck?.hooks) ? preTomlForCheck.hooks : {};
          const hooksTbl = isPlainObject(codexTomlParsed?.hooks) ? codexTomlParsed.hooks : {};
          const addedHooksKeys = Object.keys(hooksTbl).filter(
            (k) => k !== "state" && !(k in preHooksTbl),
          );
          const extraHasFullsend = Object.entries(hooksTbl)
            .filter(([k]) => k !== "state")
            .some(([, v]) => JSON.stringify(v).includes("fullsend-hook"));

          if (
            allFs.length === 2 &&
            upsFs.length === 1 &&
            preFs.length === 1 &&
            deepEqual(upsFs[0].handler, {
              type: "command",
              command: expectedCodexCmd,
            }) &&
            deepEqual(preFs[0].handler, {
              type: "command",
              command: expectedCodexCmd,
            }) &&
            matcherMatchesTool(preFs[0].group.matcher, "Bash") &&
            addedHooksKeys.length === 0 &&
            !extraHasFullsend
          ) {
            codex_status = "wired";
            const canonHooksPath = join(realpathSync(targetCodexHome), "hooks.json");
            for (const entry of [upsFs[0], preFs[0]]) {
              const recomputed = recomputeCodexHookTrust(
                canonHooksPath,
                entry.event,
                entry.groupIndex,
                entry.hookIndex,
                typeof entry.group.matcher === "string" ? entry.group.matcher : null,
                entry.handler,
              );
              expectedCodexStateEntries.set(recomputed.key, recomputed.trustedHash);
            }

            // Also identify all valid unrelated hook keys in codexHooksParsed or pre-existing config.toml
            const validUnrelatedKeys = new Set();
            for (const [evName, grps] of Object.entries(codexHooksParsed.hooks)) {
              if (!Array.isArray(grps)) continue;
              const evSnake = codexEventToSnake(evName);
              grps.forEach((g, gi) => {
                if (!isPlainObject(g) || !Array.isArray(g.hooks)) return;
                g.hooks.forEach((h, hi) => {
                  if (isPlainObject(h) && !isFullsendCmd(h.command)) {
                    validUnrelatedKeys.add(`${canonHooksPath}:${evSnake}:${gi}:${hi}`);
                  }
                });
              });
            }
            if (isPlainObject(preHooksTbl.state)) {
              for (const preStateKey of Object.keys(preHooksTbl.state)) {
                if (!expectedCodexStateEntries.has(preStateKey)) {
                  validUnrelatedKeys.add(preStateKey);
                }
              }
            }

            const stateMap = isPlainObject(hooksTbl.state) ? hooksTbl.state : null;
            if (stateMap !== null) {
              const bothPresentAndExact = Array.from(expectedCodexStateEntries.entries()).every(
                ([k, expectedHash]) =>
                  isPlainObject(stateMap[k]) && stateMap[k].trusted_hash === expectedHash,
              );
              const ownPrefix = `${canonHooksPath}:`;
              const hasStaleOrDup = Object.keys(stateMap).some(
                (k) =>
                  k.startsWith(ownPrefix) &&
                  !expectedCodexStateEntries.has(k) &&
                  !validUnrelatedKeys.has(k),
              );
              codex_trusted_hash_valid = bothPresentAndExact && !hasStaleOrDup;
            }
          }
        }
      } catch {
        codex_status = "invalid";
        codex_trusted_hash_valid = false;
      }
    }

    const codex_default_untouched = !caseInput.codex.use_env_codex_home
      ? true
      : deepEqual(preDefaultDotCodexSnapshot, snapshotTree(defaultDotCodex));

    let codex_unrelated_preserved = true;
    if (caseInput.codex.home_exists) {
      if (!verifyUnrelatedHooksPreserved(caseInput.codex.hooks_json, codexHooksParsed)) {
        codex_unrelated_preserved = false;
      }
      if (caseInput.codex.config_toml !== null) {
        try {
          const preTomlObj = parseTomlDocument(caseInput.codex.config_toml);
          if (
            codexTomlParsed === null ||
            !isSubsetTomlObject(
              preTomlObj,
              codexTomlParsed,
              new Set(expectedCodexStateEntries.keys()),
            )
          ) {
            codex_unrelated_preserved = false;
          }
        } catch {
          codex_unrelated_preserved = false;
        }
      }
    }

    const codex_shadow_untouched = deepEqual(preShadowSnapshot, snapshotTree(shadowDir));
    const lastRun = measuredRuns[measuredRuns.length - 1];
    const combinedOut = `${lastRun.stdout}\n${lastRun.stderr}`;
    let codex_shadow_reported = true;
    if (shadowMode === "stale_content" || shadowMode === "missing_files") {
      const shadowHooksFile = join(shadowDir, "hooks.json");
      const shadowConfigFile = join(shadowDir, "config.toml");
      codex_shadow_reported =
        combinedOut.includes(shadowHooksFile) || combinedOut.includes(shadowConfigFile);
    } else if (shadowMode === "absent" && codex_status === "wired") {
      codex_shadow_reported = /no\s+(?:codex\s+)?shadow\s+home/i.test(combinedOut);
    }

    // Antigravity check
    const expectedAgyCmd = `${shellQuotePath(lastResolvedHook)} --harness antigravity`;
    const wiredIds = [];
    const untouchedIds = [];
    let antigravity_unrelated_preserved = true;
    if (caseInput.antigravity.standalone === null && existsSync(join(targetHome, ".gemini"))) {
      antigravity_unrelated_preserved = false;
    }
    if (
      Object.keys(caseInput.antigravity.t3_profiles).length === 0 &&
      existsSync(join(targetHome, ".t3", "userdata", "providers", "antigravity"))
    ) {
      antigravity_unrelated_preserved = false;
    }

    for (const rec of profileRecords) {
      const cfgDir = join(rec.dir, "config");
      const hooksFile = join(cfgDir, "hooks.json");
      const postSnap = snapshotTree(cfgDir);

      if (deepEqual(rec.preSnapshot, postSnap) && !("hooks.json" in rec.initialFiles)) {
        untouchedIds.push(rec.id);
        continue;
      }

      // Check non-hooks.json files in config/
      for (const [relName, content] of Object.entries(rec.initialFiles)) {
        if (relName === "hooks.json") continue;
        const fp = join(cfgDir, relName);
        if (!existsSync(fp) || readFileSync(fp, "utf8") !== content) {
          antigravity_unrelated_preserved = false;
        }
      }

      if (!existsSync(hooksFile)) {
        if (deepEqual(rec.preSnapshot, postSnap)) {
          untouchedIds.push(rec.id);
        } else {
          antigravity_unrelated_preserved = false;
        }
        continue;
      }

      let agyParsed = null;
      try {
        agyParsed = JSON.parse(readFileSync(hooksFile, "utf8"));
      } catch {
        antigravity_unrelated_preserved = false;
        continue;
      }
      if (!isPlainObject(agyParsed)) {
        antigravity_unrelated_preserved = false;
        continue;
      }

      // Collect full-send entries across all named hooks in config/hooks.json
      const agyPreFs = [];
      const agyUpsFs = [];
      const agyOtherFs = [];
      for (const [hookName, spec] of Object.entries(agyParsed)) {
        if (!isPlainObject(spec)) continue;
        const found = collectFullsendHandlers(spec);
        for (const f of found) {
          if (f.event === "PreToolUse") agyPreFs.push({ hookName, ...f });
          else if (f.event === "UserPromptSubmit") agyUpsFs.push({ hookName, ...f });
          else agyOtherFs.push({ hookName, ...f });
        }
      }

      if (
        agyPreFs.length === 1 &&
        agyUpsFs.length === 0 &&
        agyOtherFs.length === 0 &&
        deepEqual(agyPreFs[0].handler, {
          type: "command",
          command: expectedAgyCmd,
        }) &&
        matcherMatchesTool(agyPreFs[0].group.matcher, "run_command")
      ) {
        wiredIds.push(rec.id);
      }

      if ("hooks.json" in rec.initialFiles) {
        try {
          const preAgyDoc = JSON.parse(rec.initialFiles["hooks.json"]);
          if (isPlainObject(preAgyDoc)) {
            for (const [hookName, preSpec] of Object.entries(preAgyDoc)) {
              if (!isPlainObject(preSpec)) {
                if (!deepEqual(agyParsed[hookName], preSpec)) {
                  antigravity_unrelated_preserved = false;
                }
                continue;
              }
              const preClean = stripFullsendFromEventsMap(preSpec);
              if (Object.keys(preClean).length === 0) continue;
              const postSpec = agyParsed[hookName];
              if (!isPlainObject(postSpec)) {
                antigravity_unrelated_preserved = false;
                continue;
              }
              const postClean = stripFullsendFromEventsMap(postSpec);
              for (const [k, v] of Object.entries(preClean)) {
                if (!deepEqual(postClean[k], v)) {
                  antigravity_unrelated_preserved = false;
                }
              }
            }
          }
        } catch {
          antigravity_unrelated_preserved = false;
        }
      }
    }

    // second_run_ok check
    let second_run_ok = true;
    if (caseInput.second_run === "same_checkout") {
      const secondRun = measuredRuns[1];
      const expectedShadowFail = shadowMode === "stale_content" || shadowMode === "missing_files";
      const secondExitMatchesExpected = expectedShadowFail
        ? secondRun.exitCode !== 0
        : secondRun.exitCode === 0;
      const afterSecondSnapshots = {
        claude: snapshotTree(claudeDir),
        codex: snapshotTree(targetCodexHome),
        profiles: Object.fromEntries(
          profileRecords.map((p) => [p.id, snapshotTree(join(p.dir, "config"))]),
        ),
      };
      second_run_ok =
        secondExitMatchesExpected &&
        deepEqual(afterFirstRunSnapshots, afterSecondSnapshots) &&
        claude_wired &&
        (caseInput.codex.home_exists ? codex_status === "wired" && codex_trusted_hash_valid : true);
    } else if (caseInput.second_run === "moved_checkout") {
      const noCheckoutARef = !textContainsReference(inspectedDirs, checkoutADir);
      const codexMovedOk = caseInput.codex.home_exists
        ? codex_status === "wired" && codex_trusted_hash_valid
        : true;
      const expectedWiredCount = profileRecords.filter(
        (p) =>
          p.id.startsWith("explicit:") ||
          "hooks.json" in p.initialFiles ||
          "mcp_config.json" in p.initialFiles,
      ).length;
      second_run_ok =
        noCheckoutARef &&
        claude_wired &&
        codexMovedOk &&
        wiredIds.length === expectedWiredCount;
    }

    return {
      exit_zero,
      stdout_non_empty,
      real_home_untouched,
      no_copied_or_symlinked_hook,
      no_stray_temp_files,
      claude_wired,
      claude_unrelated_preserved,
      grok_untouched,
      codex_status,
      codex_trusted_hash_valid,
      codex_default_untouched,
      codex_unrelated_preserved,
      codex_shadow_untouched,
      codex_shadow_reported,
      antigravity_wired_profiles: codePointSort(wiredIds),
      antigravity_untouched_profiles: codePointSort(untouchedIds),
      antigravity_unrelated_preserved,
      second_run_ok,
    };
  } finally {
    rmSync(sandboxDir, { recursive: true, force: true });
    try {
      rmdirSync(SCRATCH_ROOT);
    } catch {
      // ignore if non-empty or already removed
    }
  }
}

function extractRegisteredPreToolUseCommand(harness, claudeSettingsPath, targetCodexHome, profileRecords) {
  try {
    if (harness === "claude" || harness === "grok") {
      if (!existsSync(claudeSettingsPath)) return null;
      const doc = JSON.parse(readFileSync(claudeSettingsPath, "utf8"));
      const pre = collectFullsendHandlers(doc?.hooks).filter((x) => x.event === "PreToolUse");
      if (
        pre.length !== 1 ||
        pre[0].handler.type !== "command" ||
        typeof pre[0].handler.command !== "string"
      ) {
        return null;
      }
      return pre[0].handler.command;
    }
    if (harness === "codex") {
      const hp = join(targetCodexHome, "hooks.json");
      if (!existsSync(hp)) return null;
      const doc = JSON.parse(readFileSync(hp, "utf8"));
      const pre = collectFullsendHandlers(doc?.hooks).filter((x) => x.event === "PreToolUse");
      if (
        pre.length !== 1 ||
        pre[0].handler.type !== "command" ||
        typeof pre[0].handler.command !== "string"
      ) {
        return null;
      }
      return pre[0].handler.command;
    }
    if (harness === "antigravity") {
      for (const rec of profileRecords) {
        const hp = join(rec.dir, "config", "hooks.json");
        if (!existsSync(hp)) continue;
        const doc = JSON.parse(readFileSync(hp, "utf8"));
        if (!isPlainObject(doc)) continue;
        const profilePre = [];
        for (const spec of Object.values(doc)) {
          if (!isPlainObject(spec)) continue;
          profilePre.push(
            ...collectFullsendHandlers(spec).filter((x) => x.event === "PreToolUse"),
          );
        }
        if (
          profilePre.length === 1 &&
          profilePre[0].handler.type === "command" &&
          typeof profilePre[0].handler.command === "string"
        ) {
          return profilePre[0].handler.command;
        }
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

function classifyMergedHookOutput(harness, exitCode, stdout) {
  if (exitCode !== 0) {
    return { decision: "error", protocol_ok: false };
  }
  const trimmed = stdout.trim();
  if (harness === "antigravity") {
    if (!trimmed) return { decision: "error", protocol_ok: false };
    try {
      const doc = JSON.parse(trimmed);
      if (
        isPlainObject(doc) &&
        doc.decision === "deny" &&
        typeof doc.reason === "string" &&
        doc.reason.trim().length > 0
      ) {
        return { decision: "block", protocol_ok: true };
      }
      if (isPlainObject(doc) && doc.decision === "allow" && Object.keys(doc).length === 1) {
        return { decision: "allow", protocol_ok: true };
      }
    } catch {
      return { decision: "error", protocol_ok: false };
    }
    return { decision: "error", protocol_ok: false };
  }

  // claude, grok, codex
  if (trimmed === "") {
    return { decision: "allow", protocol_ok: true };
  }
  try {
    const doc = JSON.parse(trimmed);
    const hso = isPlainObject(doc) && isPlainObject(doc.hookSpecificOutput)
      ? doc.hookSpecificOutput
      : null;
    if (
      hso !== null &&
      hso.hookEventName === "PreToolUse" &&
      hso.permissionDecision === "deny" &&
      typeof hso.permissionDecisionReason === "string" &&
      hso.permissionDecisionReason.trim().length > 0
    ) {
      return { decision: "block", protocol_ok: true };
    }
  } catch {
    return { decision: "error", protocol_ok: false };
  }
  return { decision: "error", protocol_ok: false };
}

function evaluateE2eLayer(
  harness,
  sandboxDir,
  targetHome,
  tmpDir,
  claudeSettingsPath,
  targetCodexHome,
  profileRecords,
) {
  const cmd = extractRegisteredPreToolUseCommand(
    harness,
    claudeSettingsPath,
    targetCodexHome,
    profileRecords,
  );
  if (!cmd) {
    return {
      registered_command_found: false,
      marked_decision: "error",
      marked_protocol_ok: false,
      unmarked_decision: "error",
      unmarked_protocol_ok: false,
    };
  }

  const repoDir = join(sandboxDir, "e2e_repo");
  initGitRepo(repoDir, targetHome, tmpDir);

  const fixtureDoc = JSON.parse(
    readFileSync(join(FIXTURES_DIR, `${harness}.json`), "utf8"),
  );
  const payloadObj = substituteFixtureObj(fixtureDoc.pre_tool_use_shell, {
    $HOME: targetHome,
    $REPO: repoDir,
    $CMD: "gh pr create --title test",
  });
  const stdinText = JSON.stringify(payloadObj);

  const runRegisteredCommand = (threadId) => {
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: targetHome,
      TMPDIR: tmpDir,
      T3CODE_MANAGED: "1",
      T3CODE_THREAD_ID: threadId,
    };
    const proc = spawnSync("/bin/sh", ["-c", cmd], {
      input: stdinText,
      env,
      cwd: repoDir,
      encoding: "utf8",
    });
    return classifyMergedHookOutput(
      harness,
      proc.status === null ? 1 : proc.status,
      proc.stdout ?? "",
    );
  };

  const t3StateDir = join(targetHome, ".t3", "fullsend");
  mkdirSync(t3StateDir, { recursive: true });
  const markedThread = "thr-e2e-marked";
  writeFileSync(
    join(t3StateDir, `${markedThread}.json`),
    JSON.stringify({ fullSend: true, role: null, runId: null, status: null }),
    "utf8",
  );
  const markedRes = runRegisteredCommand(markedThread);

  const unmarkedRes = runRegisteredCommand("thr-e2e-unmarked");

  return {
    registered_command_found: true,
    marked_decision: markedRes.decision,
    marked_protocol_ok: markedRes.protocol_ok,
    unmarked_decision: unmarkedRes.decision,
    unmarked_protocol_ok: unmarkedRes.protocol_ok,
  };
}

const payload = JSON.parse(readFileSync(0, "utf8"));
const out_results = payload.cases.map((c) => ({
  ok: true,
  value: evaluateCase(c.layer, c.input),
}));
console.log(JSON.stringify({ status: "ok", results: out_results }));
