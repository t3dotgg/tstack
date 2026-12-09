import { readFileSync } from "node:fs";
import { isPrMergeStateReady, type PrChecksSnapshot } from "./pr.ts";

interface GradeCaseInput {
  readonly snap: PrChecksSnapshot;
  readonly opts: {
    readonly locked: boolean;
    readonly requiredPolicyResolved?: boolean;
    readonly requiredWorkflowCount?: number;
  };
}

function evaluateCase(_layer: string, caseInput: GradeCaseInput): boolean {
  return isPrMergeStateReady(caseInput.snap, caseInput.opts);
}

const payload = JSON.parse(readFileSync(0, "utf8")) as {
  readonly cases: ReadonlyArray<{ readonly layer: string; readonly input: GradeCaseInput }>;
};
const out_results = payload.cases.map((c) => ({
  ok: true,
  value: evaluateCase(c.layer, c.input),
}));
console.log(JSON.stringify({ status: "ok", results: out_results }));
