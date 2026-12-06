import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(fileURLToPath(import.meta.url));

const RUST_PROBE_SOURCE = `
use std::io::{self, BufRead, Write};

use core_types::Count;
use tally::{ItemName, Prefix, StoreError, Tally, TallyError, TallyStore, find};

struct InMemoryStore {
    state: Tally,
    injected_load_error: Option<StoreError>,
    wrote: bool,
}

impl TallyStore for InMemoryStore {
    fn load(&mut self) -> Result<Tally, StoreError> {
        match self.injected_load_error {
            Some(err) => Err(err),
            None => Ok(self.state.clone()),
        }
    }

    fn save(&mut self, tally: &Tally) -> Result<(), StoreError> {
        self.wrote = true;
        self.state = tally.clone();
        Ok(())
    }
}

fn to_hex(text: &str) -> String {
    let mut buf = String::with_capacity(text.len() * 2);
    for byte in text.as_bytes() {
        buf.push_str(&format!("{byte:02x}"));
    }
    buf
}

fn from_hex(hex: &str) -> String {
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|idx| u8::from_str_radix(&hex[idx..idx + 2], 16).unwrap())
        .collect();
    String::from_utf8(bytes).unwrap()
}

fn format_variant(err: TallyError) -> &'static str {
    match err {
        TallyError::InvalidName => "InvalidName",
        TallyError::InvalidPrefix => "InvalidPrefix",
        TallyError::CountFull => "CountFull",
        TallyError::Store(StoreError::Unavailable) => "Store(Unavailable)",
        TallyError::Store(StoreError::Corrupt) => "Store(Corrupt)",
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut lines = stdin.lock().lines();
    let mut writer = io::BufWriter::new(stdout.lock());

    while let Some(next_line) = lines.next() {
        let header = next_line.unwrap();
        if let Some(hex_raw) = header.strip_prefix("P|") {
            let raw = from_hex(hex_raw);
            match Prefix::parse(&raw) {
                Ok(_) => writeln!(writer, "OK").unwrap(),
                Err(err) => {
                    writeln!(writer, "ERR|{}|{}", format_variant(err), to_hex(&err.to_string())).unwrap();
                }
            }
        } else if let Some(rest) = header.strip_prefix("F|") {
            let mut fields = rest.splitn(3, '|');
            let hex_prefix = fields.next().unwrap();
            let err_kind = fields.next().unwrap();
            let count: usize = fields.next().unwrap().parse().unwrap();

            let parsed_prefix = Prefix::parse(&from_hex(hex_prefix)).unwrap();
            let injected_load_error = match err_kind {
                "NONE" => None,
                "Unavailable" => Some(StoreError::Unavailable),
                "Corrupt" => Some(StoreError::Corrupt),
                unexpected => panic!("unexpected load error kind: {unexpected}"),
            };

            let mut initial = Tally::default();
            for _ in 0..count {
                let row = lines.next().unwrap().unwrap();
                let (name_hex, num_str) = row.split_once('|').unwrap();
                let item_name = ItemName::parse(&from_hex(name_hex)).unwrap();
                let item_count = Count::new(num_str.parse::<u32>().unwrap());
                initial = initial.with(item_name, item_count);
            }

            let mut store = InMemoryStore {
                state: initial,
                injected_load_error,
                wrote: false,
            };

            match find(&mut store, &parsed_prefix) {
                Ok(found) => {
                    writeln!(writer, "MATCHES|{}", found.len()).unwrap();
                    for (item_name, item_count) in found {
                        writeln!(writer, "{}|{}", to_hex(item_name.as_str()), item_count.value()).unwrap();
                    }
                }
                Err(err) => {
                    writeln!(writer, "ERR|{}|{}", format_variant(err), to_hex(&err.to_string())).unwrap();
                }
            }

            let remaining: Vec<(String, u32)> = store
                .state
                .entries()
                .map(|(n, c)| (to_hex(n.as_str()), c.value()))
                .collect();
            let wrote_bit = if store.wrote { 1 } else { 0 };
            writeln!(writer, "STATE|{}|{}", wrote_bit, remaining.len()).unwrap();
            for (name_hex, val) in remaining {
                writeln!(writer, "{name_hex}|{val}").unwrap();
            }
        } else {
            panic!("unrecognized probe directive: {header}");
        }
    }
    writer.flush().unwrap();
}
`;

function encodeHex(text) {
  return Buffer.from(text, "utf8").toString("hex");
}

function decodeHex(hex) {
  return Buffer.from(hex, "hex").toString("utf8");
}

function loadRustEnv() {
  const snippet =
    "import json, sys; sys.path.insert(0, sys.argv[1]); from tools import rust_env; print(json.dumps(rust_env()))";
  const raw = execFileSync("python3", ["-c", snippet, join(ROOT, "scripts")], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return JSON.parse(raw);
}

function buildWorkspace(env) {
  const raw = execFileSync(
    "cargo",
    ["build", "--package", "tally", "--package", "app", "--message-format=json"],
    {
      cwd: ROOT,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    },
  );

  let appBin = null;
  let tallyRlib = null;
  let coreTypesRlib = null;

  for (const line of raw.split("\n")) {
    if (!line.startsWith("{")) continue;
    const msg = JSON.parse(line);
    if (msg.reason !== "compiler-artifact") continue;
    const target = msg.target ?? {};
    const kinds = target.kind ?? [];
    if (target.name === "app" && kinds.includes("bin") && msg.executable) {
      appBin = msg.executable;
    } else if (target.name === "tally" && kinds.includes("lib")) {
      const rlib = (msg.filenames ?? []).find((f) => f.endsWith(".rlib"));
      if (rlib) tallyRlib = rlib;
    } else if (target.name === "core_types" && kinds.includes("lib")) {
      const rlib = (msg.filenames ?? []).find((f) => f.endsWith(".rlib"));
      if (rlib) coreTypesRlib = rlib;
    }
  }

  if (!appBin || !tallyRlib || !coreTypesRlib) {
    throw new Error(
      `Failed to locate built artifacts: app=${appBin}, tally=${tallyRlib}, core_types=${coreTypesRlib}`,
    );
  }

  return {
    appBin,
    tallyRlib,
    coreTypesRlib,
    depsDir: join(env.CARGO_TARGET_DIR, "debug", "deps"),
  };
}

function runProbeBatch(cases, artifacts, env) {
  const probeIndices = [];
  const wireLines = [];

  cases.forEach((entry, idx) => {
    const inp = entry.input;
    if (inp.op === "parse") {
      probeIndices.push({ idx, op: "parse" });
      wireLines.push(`P|${encodeHex(inp.raw)}`);
    } else if (inp.op === "find") {
      probeIndices.push({ idx, op: "find" });
      const errTok = inp.load_error === null ? "NONE" : inp.load_error;
      wireLines.push(`F|${encodeHex(inp.prefix)}|${errTok}|${inp.entries.length}`);
      for (const [name, count] of inp.entries) {
        wireLines.push(`${encodeHex(name)}|${count}`);
      }
    }
  });

  const resolved = new Map();
  if (probeIndices.length === 0) return resolved;

  const scratch = mkdtempSync(join(tmpdir(), "tally-probe-"));
  try {
    const srcPath = join(scratch, "probe.rs");
    const binPath = join(scratch, "probe");
    writeFileSync(srcPath, RUST_PROBE_SOURCE, "utf8");

    const rustcArgs = [
      "--edition=2024",
      srcPath,
      "-o",
      binPath,
      "--extern",
      `tally=${artifacts.tallyRlib}`,
      "--extern",
      `core_types=${artifacts.coreTypesRlib}`,
      "-L",
      `dependency=${artifacts.depsDir}`,
    ];
    if (existsSync("/usr/bin/cc")) {
      rustcArgs.push("-C", "linker=/usr/bin/cc");
    }

    execFileSync("rustc", rustcArgs, {
      cwd: ROOT,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const run = spawnSync(binPath, [], {
      input: `${wireLines.join("\n")}\n`,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    if (run.status !== 0) {
      throw new Error(`Rust probe failed (${run.status}): ${run.stderr}`);
    }

    const outLines = run.stdout.split("\n");
    let cursor = 0;
    const take = () => outLines[cursor++];

    for (const item of probeIndices) {
      if (item.op === "parse") {
        const line = take();
        if (line === "OK") {
          resolved.set(item.idx, { op: "parse", result: { ok: true } });
        } else if (line.startsWith("ERR|")) {
          const [, variant, msgHex] = line.split("|");
          resolved.set(item.idx, {
            op: "parse",
            result: { error: variant, message: decodeHex(msgHex) },
          });
        } else {
          throw new Error(`Unexpected parse output from probe: ${line}`);
        }
      } else {
        const head = take();
        let result;
        if (head.startsWith("MATCHES|")) {
          const n = Number.parseInt(head.slice("MATCHES|".length), 10);
          const entries = [];
          for (let i = 0; i < n; i += 1) {
            const [nameHex, valStr] = take().split("|");
            entries.push([decodeHex(nameHex), Number.parseInt(valStr, 10)]);
          }
          result = { entries };
        } else if (head.startsWith("ERR|")) {
          const [, variant, msgHex] = head.split("|");
          result = { error: variant, message: decodeHex(msgHex) };
        } else {
          throw new Error(`Unexpected find output from probe: ${head}`);
        }

        const stateHead = take();
        const [, wroteBit, afterCountStr] = stateHead.split("|");
        const afterCount = Number.parseInt(afterCountStr, 10);
        const entriesAfter = [];
        for (let i = 0; i < afterCount; i += 1) {
          const [nameHex, valStr] = take().split("|");
          entriesAfter.push([decodeHex(nameHex), Number.parseInt(valStr, 10)]);
        }

        resolved.set(item.idx, {
          op: "find",
          result,
          save_called: wroteBit === "1",
          entries_after: entriesAfter,
        });
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }

  return resolved;
}

function runCliCase(spec, appBin) {
  const folder = mkdtempSync(join(tmpdir(), "tally-cli-"));
  const tallyPath = join(folder, "tally.txt");
  const lockDir = spec.read_only_folder === true;

  try {
    if (typeof spec.tally_file === "string") {
      writeFileSync(tallyPath, spec.tally_file, "utf8");
    } else if (
      spec.tally_file !== null &&
      typeof spec.tally_file === "object" &&
      spec.tally_file.directory === true
    ) {
      mkdirSync(tallyPath);
    } else if (spec.tally_file !== null) {
      throw new Error(`Invalid tally_file specification: ${JSON.stringify(spec.tally_file)}`);
    }

    if (lockDir) {
      chmodSync(folder, 0o555);
    }

    let proc;
    try {
      const argv = spec.args.map((token) => (token === "<folder>" ? folder : token));
      proc = spawnSync(appBin, argv, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      });
    } finally {
      if (lockDir) {
        chmodSync(folder, 0o755);
      }
    }

    let tallyFileAfter = null;
    if (existsSync(tallyPath)) {
      tallyFileAfter = lstatSync(tallyPath).isDirectory()
        ? { directory: true }
        : readFileSync(tallyPath, "utf8");
    }

    return {
      op: "cli",
      exit_code: proc.status,
      stdout: proc.stdout,
      stderr: proc.stderr,
      tally_file_after: tallyFileAfter,
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const payload = JSON.parse(readFileSync(0, "utf8"));
const rustEnv = loadRustEnv();
const artifacts = buildWorkspace(rustEnv);
const probeResults = runProbeBatch(payload.cases, artifacts, rustEnv);

const out_results = payload.cases.map((c, idx) => {
  const value =
    c.input.op === "cli" ? runCliCase(c.input, artifacts.appBin) : probeResults.get(idx);
  return { ok: true, value };
});

console.log(JSON.stringify({ status: "ok", results: out_results }));
