import { readFileSync } from "node:fs";
import { evaluateLockGraphContract, type LockGraphContractInput } from "./lock_graph_contract.ts";

const payload = JSON.parse(readFileSync(0, "utf8")) as {
  cases: Array<{ layer: string; input: LockGraphContractInput }>;
};
const out_results = payload.cases.map((c) => ({
  ok: true,
  value: evaluateLockGraphContract(c.input),
}));
console.log(JSON.stringify({ status: "ok", results: out_results }));
