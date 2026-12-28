#!/usr/bin/env node
import type { Outcome } from './main.ts';

let outcome: Outcome;
try {
  // Imported here, so that a tool that cannot even load still answers as PS-EXE-011 requires.
  const { main } = await import('./main.ts');
  outcome = main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  outcome = {
    exitCode: 2,
    output: { tool: 'patstack validate', error: { code: 'internal', message } },
  };
}
// Not `process.exit`, which would cut piped output off.
process.exitCode = outcome.exitCode;
// A reader that closed the pipe got no result: not exit 1, which means violations.
process.stdout.on('error', () => {
  process.exitCode = 2;
});
process.stdout.write(`${JSON.stringify(outcome.output, null, 2)}\n`);
