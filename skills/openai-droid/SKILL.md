---
name: openai-droid
description: Prefer Factory Droid ACP when delegating OpenAI models in T3 Code.
---

# OpenAI via Factory Droid

Outside T3 Code, use native delegation. In T3 Code, prefer Factory Droid ACP
unless the user specifies another provider.

- When the model is known, include `search: "<slug>"` in the initial
  `orchestrator_capabilities` call. A truncated list can omit available models.
- Target `acpRegistry_factory-droid` with `custom:chatgpt/<slug>` using the
  selected model's bare slug. Never use Factory's built-in OpenAI models.
- In `target.options`, set the requested `reasoning_effort` and use
  `autonomy_level: "normal"` for read-only reviews.

If the preferred route is unavailable, use normal delegation for the same
model when permitted. Report any fallback or blocker. Never substitute models.
