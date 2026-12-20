---
name: openai-droid
description: Use before delegating any OpenAI work in T3 Code, including implementation, research, and review.
---

# OpenAI via Factory Droid

Honor explicit provider choices. Outside T3 Code, default to native delegation.
In T3 Code, prefer Factory Droid ACP for every OpenAI delegate, even when
the parent runs the same model on Codex.

- Plan all roles before calling `orchestrator_capabilities`. For one known
  model, use `search: "<slug>"`. For multiple models, omit the filter so
  other providers' models stay visible. A shortened catalog can omit valid
  Droid IDs. If Droid can run children, use the exact ID below for a known slug.
- For Droid, use `delegate_task` with `target.providerInstanceId` set to
  `acpRegistry_factory-droid` and `target.model` set to `custom:chatgpt/<slug>`.
  Native `spawn_agent` inherits Codex on a Codex parent. Never use Factory's
  built-in OpenAI models.
- In Droid's `target.options`, set `reasoning_effort` when requested and
  `autonomy_level: "normal"` for read-only reviews.

If the route is unavailable, including when the harness mandates native
delegation, report why. If the user required that provider, stop. Otherwise
use normal delegation for the same model only when permitted. Report any
fallback. Never substitute models.
