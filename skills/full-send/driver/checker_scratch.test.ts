import { describe, expect, test } from "bun:test";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { commitFile } from "./test_helpers/pipeline_scenario.ts";
import { withDocsHarness } from "./test_helpers/stages_scenario.ts";

// R-P25 (Proof-8, fs-20261205-130239-ad7fabd3): key writer B wrote its generator draft to
// /private/tmp/gen_b.py. Its provider ran in a mode that pauses for approval, so the
// out-of-checkout write became a pending approval and the unattended run stopped in `key`.
describe("R-P25: checker scratch space stays inside its checkout", () => {
  test("a key writer that writes outside its checkout does not stall the key stage on approval", async () => {
    await withDocsHarness("rp25-scratch-outside-checkout", async (h) => {
      // The fake provider asks for approval of the /tmp write unless the thread runs in full-access.
      h.injectWaitFault(
        "key_writer_b",
        { kind: "stalled_on_approval", pendingRequestCount: 1, threadStatus: "waiting" },
        (t) => t.runtimeMode !== "full-access",
      );

      await h.runKey({ waitPollTimeoutMs: 25 });

      const keyWriters = h.fake.launchedThreads.filter((t) => t.title.includes("key_writer"));
      expect(keyWriters).toHaveLength(2);
      for (const thread of keyWriters) {
        expect(thread.runtimeMode).toBe("full-access");
        expect(thread.messages[0]).toContain("Write scratch files only under the `.scratch/` folder at the root of this workspace");
        expect(thread.messages[0]).toContain('export TMPDIR="$(git rev-parse --show-toplevel)/.scratch"');
      }
    });

    // A repo that already tracks `.scratch` gets a unique checkout-local `.scratch-*` folder without EEXIST,
    // and both the brief folder and TMPDIR point to that exact created directory.
    await withDocsHarness("rp25-tracked-scratch-collision", async (h) => {
      const trackedScratchBase = commitFile(h.repoDir, ".scratch", "tracked file\n", "track .scratch file");
      const capturedScratchByTitle = new Map<string, string>();
      h.fake.setOutputHandler((args) => {
        const title = String(args.title ?? "");
        const projectId = String(args.projectId ?? "");
        const workspaceRoot = h.fake.projects.get(projectId)?.workspaceRoot ?? "";
        if (title.includes("key_writer") && workspaceRoot) {
          const fallbackDirs = readdirSync(workspaceRoot).filter(
            (name) => name.startsWith(".scratch-") && statSync(join(workspaceRoot, name)).isDirectory(),
          );
          expect(fallbackDirs).toHaveLength(1);
          capturedScratchByTitle.set(title, fallbackDirs[0]!);
        }
        return { status: "no_contract", oracle_command: null, grade_mode: null, entry_point: null, rules: [], public_fixtures: [], base_runner: null, reason: "Docs only." };
      });

      await h.runKey({ baseSha: trackedScratchBase, waitPollTimeoutMs: 25 });

      const keyWriters = h.fake.launchedThreads.filter((t) => t.title.includes("key_writer"));
      expect(keyWriters).toHaveLength(2);
      for (const thread of keyWriters) {
        expect(thread.runtimeMode).toBe("full-access");
        const exactDir = capturedScratchByTitle.get(thread.title);
        expect(exactDir).toBeDefined();
        expect(thread.messages[0]).toContain(
          `Write scratch files only under the \`${exactDir}/\` folder at the root of this workspace, never in /tmp or anywhere outside it: run \`export TMPDIR="$(git rev-parse --show-toplevel)/${exactDir}"\` before any command that makes temporary files.`,
        );
      }
    });
  });
});
