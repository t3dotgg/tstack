import { readFileSync } from "node:fs";
import { reportRunLifecycle, type RunReportScenarioInput } from "./run_report_lifecycle.ts";

async function main(): Promise<void> {
  const payload = JSON.parse(readFileSync(0, "utf8")) as {
    readonly cases: ReadonlyArray<{ readonly layer: string; readonly input: RunReportScenarioInput }>;
  };
  const results = [];
  for (const c of payload.cases) {
    const value = await reportRunLifecycle(c.input);
    results.push({ ok: true, value });
  }
  console.log(JSON.stringify({ status: "ok", results }));
}

await main();
