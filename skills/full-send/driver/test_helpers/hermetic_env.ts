// Preloaded by bunfig.toml before every `bun test` run.
// A driven full-send run executes its proof commands under the driver's own environment, where
// scripts/fullsend exports FULLSEND_DIFFERENTIAL_HARNESS=1. Tests that want the harness set it
// explicitly in the env they pass, so the inherited value is removed here.
delete process.env.FULLSEND_DIFFERENTIAL_HARNESS;
