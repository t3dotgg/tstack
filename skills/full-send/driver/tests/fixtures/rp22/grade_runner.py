import atexit
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts"))
from tools import rust_env  # noqa: E402

PROBE_RS = r'''
use std::io::{self, BufRead, Write};

use core_types::Count;
use tally::{ItemName, Prefix, StoreError, Tally, TallyError, TallyStore, find};

struct MemStore {
    saved: Tally,
    load_error: Option<StoreError>,
    save_called: bool,
}

impl TallyStore for MemStore {
    fn load(&mut self) -> Result<Tally, StoreError> {
        if let Some(err) = self.load_error {
            return Err(err);
        }
        Ok(self.saved.clone())
    }

    fn save(&mut self, tally: &Tally) -> Result<(), StoreError> {
        self.save_called = true;
        self.saved = tally.clone();
        Ok(())
    }
}

fn hex_encode(s: &str) -> String {
    let mut out = String::with_capacity(s.len() * 2);
    for b in s.as_bytes() {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn hex_decode(hex: &str) -> String {
    let bytes: Vec<u8> = (0..hex.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&hex[i..i + 2], 16).unwrap())
        .collect();
    String::from_utf8(bytes).unwrap()
}

fn error_tag(err: TallyError) -> &'static str {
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
    let mut out = io::BufWriter::new(stdout.lock());

    while let Some(line_res) = lines.next() {
        let line = line_res.unwrap();
        if let Some(raw_hex) = line.strip_prefix("PARSE:") {
            let raw = hex_decode(raw_hex);
            match Prefix::parse(&raw) {
                Ok(_) => writeln!(out, "OK").unwrap(),
                Err(err) => {
                    writeln!(out, "ERR:{}:{}", error_tag(err), hex_encode(&err.to_string())).unwrap();
                }
            }
            out.flush().unwrap();
        } else if let Some(rest) = line.strip_prefix("FIND:") {
            let mut parts = rest.splitn(3, ':');
            let prefix_hex = parts.next().unwrap();
            let load_err_str = parts.next().unwrap();
            let entry_count: usize = parts.next().unwrap().parse().unwrap();

            let prefix = Prefix::parse(&hex_decode(prefix_hex)).unwrap();
            let load_error = match load_err_str {
                "NONE" => None,
                "Unavailable" => Some(StoreError::Unavailable),
                "Corrupt" => Some(StoreError::Corrupt),
                other => panic!("unexpected load_error: {other}"),
            };

            let mut tally = Tally::default();
            for _ in 0..entry_count {
                let entry_line = lines.next().unwrap().unwrap();
                let (name_hex, count_str) = entry_line.split_once(':').unwrap();
                let item = ItemName::parse(&hex_decode(name_hex)).unwrap();
                let count = Count::new(count_str.parse::<u32>().unwrap());
                tally = tally.with(item, count);
            }

            let mut store = MemStore { saved: tally, load_error, save_called: false };
            match find(&mut store, &prefix) {
                Ok(matches) => {
                    writeln!(out, "OK:{}", matches.len()).unwrap();
                    for (item, count) in matches {
                        writeln!(out, "{}:{}", hex_encode(item.as_str()), count.value()).unwrap();
                    }
                }
                Err(err) => {
                    writeln!(out, "ERR:{}:{}", error_tag(err), hex_encode(&err.to_string())).unwrap();
                }
            }

            let after: Vec<(String, u32)> = store
                .saved
                .entries()
                .map(|(n, c)| (hex_encode(n.as_str()), c.value()))
                .collect();
            let save_flag = if store.save_called { 1 } else { 0 };
            writeln!(out, "SAVED:{save_flag}:{}", after.len()).unwrap();
            for (name_hex, value) in after {
                writeln!(out, "{name_hex}:{value}").unwrap();
            }
            out.flush().unwrap();
        } else {
            panic!("unknown command: {line}");
        }
    }
}
'''


class _RunnerContext:
    def __init__(self):
        self.env = None
        self.app_bin = None
        self.tally_rlib = None
        self.core_types_rlib = None
        self.deps_dir = None
        self.probe_dir = None
        self.probe_proc = None

    def ensure_built(self):
        if self.app_bin is not None:
            return
        self.env = rust_env()
        proc = subprocess.run(
            ["cargo", "build", "--package", "tally", "--package", "app", "--message-format=json"],
            cwd=ROOT,
            env=self.env,
            capture_output=True,
            text=True,
        )
        if proc.returncode != 0:
            raise RuntimeError(f"cargo build failed:\n{proc.stderr}")

        for line in proc.stdout.splitlines():
            if not line.startswith("{"):
                continue
            msg = json.loads(line)
            if msg.get("reason") != "compiler-artifact":
                continue
            target = msg.get("target", {})
            name = target.get("name")
            kinds = target.get("kind", [])
            if name == "app" and "bin" in kinds and msg.get("executable"):
                self.app_bin = Path(msg["executable"])
            elif name == "tally" and "lib" in kinds:
                for fn in msg.get("filenames", []):
                    if fn.endswith(".rlib"):
                        self.tally_rlib = Path(fn)
            elif name == "core_types" and "lib" in kinds:
                for fn in msg.get("filenames", []):
                    if fn.endswith(".rlib"):
                        self.core_types_rlib = Path(fn)

        if not self.app_bin or not self.tally_rlib or not self.core_types_rlib:
            raise RuntimeError(
                f"missing build artifacts: app={self.app_bin}, tally={self.tally_rlib}, core_types={self.core_types_rlib}"
            )
        self.deps_dir = Path(self.env["CARGO_TARGET_DIR"]) / "debug" / "deps"

    def ensure_probe(self):
        if self.probe_proc is not None:
            return self.probe_proc
        self.ensure_built()
        self.probe_dir = Path(tempfile.mkdtemp(prefix="tally-grade-probe-"))
        atexit.register(self.cleanup)
        src = self.probe_dir / "probe.rs"
        exe = self.probe_dir / "probe"
        src.write_text(PROBE_RS, encoding="utf-8")
        rustc_cmd = [
            "rustc",
            "--edition=2024",
            str(src),
            "-o",
            str(exe),
            "--extern",
            f"tally={self.tally_rlib}",
            "--extern",
            f"core_types={self.core_types_rlib}",
            "-L",
            f"dependency={self.deps_dir}",
        ]
        if Path("/usr/bin/cc").is_file():
            rustc_cmd.extend(["-C", "linker=/usr/bin/cc"])
        compile_proc = subprocess.run(
            rustc_cmd,
            cwd=ROOT,
            env=self.env,
            capture_output=True,
            text=True,
        )
        if compile_proc.returncode != 0:
            raise RuntimeError(f"probe compile failed:\n{compile_proc.stderr}")
        self.probe_proc = subprocess.Popen(
            [str(exe)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
        )
        return self.probe_proc

    def cleanup(self):
        if self.probe_proc is not None:
            try:
                if self.probe_proc.stdin:
                    self.probe_proc.stdin.close()
                self.probe_proc.wait(timeout=5)
            except Exception:
                self.probe_proc.kill()
            self.probe_proc = None
        if self.probe_dir is not None:
            shutil.rmtree(self.probe_dir, ignore_errors=True)
            self.probe_dir = None


_CTX = _RunnerContext()


def _hex_encode(text: str) -> str:
    return text.encode("utf-8").hex()


def _hex_decode(raw_hex: str) -> str:
    return bytes.fromhex(raw_hex).decode("utf-8")


def _eval_parse(case_input: dict) -> dict:
    proc = _CTX.ensure_probe()
    proc.stdin.write(f"PARSE:{_hex_encode(case_input['raw'])}\n")
    proc.stdin.flush()
    line = proc.stdout.readline().rstrip("\n")
    if line == "OK":
        return {"op": "parse", "result": {"ok": True}}
    if line.startswith("ERR:"):
        _, tag, msg_hex = line.split(":", 2)
        return {"op": "parse", "result": {"error": tag, "message": _hex_decode(msg_hex)}}
    raise RuntimeError(f"unexpected probe response for parse: {line!r}")


def _eval_find(case_input: dict) -> dict:
    proc = _CTX.ensure_probe()
    load_error = case_input["load_error"]
    load_error_tok = "NONE" if load_error is None else load_error
    entries = case_input["entries"]
    proc.stdin.write(f"FIND:{_hex_encode(case_input['prefix'])}:{load_error_tok}:{len(entries)}\n")
    for name, count in entries:
        proc.stdin.write(f"{_hex_encode(name)}:{count}\n")
    proc.stdin.flush()

    head = proc.stdout.readline().rstrip("\n")
    if head.startswith("OK:"):
        match_count = int(head.split(":", 1)[1])
        found = []
        for _ in range(match_count):
            name_hex, count_str = proc.stdout.readline().rstrip("\n").split(":", 1)
            found.append([_hex_decode(name_hex), int(count_str)])
        result = {"entries": found}
    elif head.startswith("ERR:"):
        _, tag, msg_hex = head.split(":", 2)
        result = {"error": tag, "message": _hex_decode(msg_hex)}
    else:
        raise RuntimeError(f"unexpected probe response for find: {head!r}")

    saved_head = proc.stdout.readline().rstrip("\n")
    _, save_flag, after_count_str = saved_head.split(":", 2)
    after_count = int(after_count_str)
    entries_after = []
    for _ in range(after_count):
        name_hex, count_str = proc.stdout.readline().rstrip("\n").split(":", 1)
        entries_after.append([_hex_decode(name_hex), int(count_str)])

    return {
        "op": "find",
        "result": result,
        "save_called": save_flag == "1",
        "entries_after": entries_after,
    }


def _eval_cli(case_input: dict) -> dict:
    _CTX.ensure_built()
    read_only = bool(case_input.get("read_only_folder", False))
    tally_file = case_input["tally_file"]
    with tempfile.TemporaryDirectory(prefix="tally-grade-cli-") as tmp:
        folder = Path(tmp)
        tally_path = folder / "tally.txt"
        if isinstance(tally_file, str):
            tally_path.write_bytes(tally_file.encode("utf-8"))
        elif isinstance(tally_file, dict) and tally_file.get("directory") is True:
            tally_path.mkdir()
        elif tally_file is not None:
            raise ValueError(f"unexpected tally_file value: {tally_file!r}")

        if read_only:
            os.chmod(folder, 0o555)
        try:
            args = [str(folder) if a == "<folder>" else a for a in case_input["args"]]
            proc = subprocess.run([str(_CTX.app_bin), *args], capture_output=True)
        finally:
            if read_only:
                os.chmod(folder, 0o755)

        if tally_path.is_dir():
            tally_after = {"directory": True}
        elif tally_path.exists():
            tally_after = tally_path.read_bytes().decode("utf-8")
        else:
            tally_after = None

        return {
            "op": "cli",
            "exit_code": proc.returncode,
            "stdout": proc.stdout.decode("utf-8"),
            "stderr": proc.stderr.decode("utf-8"),
            "tally_file_after": tally_after,
        }


def evaluate_case(layer, case_input):
    op = case_input["op"]
    if op == "parse":
        return _eval_parse(case_input)
    if op == "find":
        return _eval_find(case_input)
    if op == "cli":
        return _eval_cli(case_input)
    raise ValueError(f"unsupported op: {op!r}")


def main():
    payload = json.load(sys.stdin)
    results = []
    for case in payload["cases"]:
        value = evaluate_case(case["layer"], case["input"])
        results.append({"ok": True, "value": value})
    json.dump({"status": "ok", "results": results}, sys.stdout)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()
