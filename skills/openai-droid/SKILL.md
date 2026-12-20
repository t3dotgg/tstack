---
name: openai-droid
description: Use whenever invoking an OpenAI model (gpt-*) for review or delegation in any skill.
---

# OpenAI via Factory Droid

Route OpenAI models (`gpt-*`) through **Factory Droid** using your logged-in
ChatGPT/Codex subscription (`custom:chatgpt/<slug>`), with normal T3 Code /
harness resolution as fallback.

## 1. Resolve the model slug

- Take the requested OpenAI model (or the parent thread's OpenAI
  `inheritedModel` from `orchestrator_capabilities` when matching the current
  thread). Strip any `openai/` or `custom:chatgpt/` prefix to get `<slug>`
  (for example, `gpt-6.1-sol`).
- Map to `custom:chatgpt/<slug>` for Factory Droid. **Never** use bare `<slug>`
  on Factory Droid (that can bill Factory credits instead of your ChatGPT/Codex
  subscription).
- Clamp unsupported effort levels (`ultra`, `persistent`) to `max` on Factory
  Droid.

## 2. Preferred route: Factory Droid

- **In T3 Code:**
  - Confirm the Factory Droid provider instance (`acpRegistry_factory-droid`,
    `canRunChildTask: true`) via `orchestrator_capabilities`.
  - Factory Droid's default short list hides `custom:chatgpt/*` models inside
    `omittedModels`. Pass `search: "<slug>"` on `orchestrator_capabilities`
    when looking up a single OpenAI model (as in `sol-loop`), or pass
    `target.model: "custom:chatgpt/<slug>"` directly once Factory Droid is
    confirmed enabled (as in `council`, or verify with `search: "<slug>"`).
  - Set `target.providerInstanceId` to Factory Droid, `target.model` to
    `"custom:chatgpt/<slug>"`, and `target.options`:
    - `reasoning_effort`: requested effort (`low` | `medium` | `high` | `xhigh` | `max`)
    - `autonomy_level`: `"normal"` for read-only reviews (raise only if the
      task explicitly allows edits)
- **Outside T3 Code:**
  - Run `droid exec -m "custom:chatgpt/<slug>" -r <effort> --cwd "<repo>"`.
  - Keep the default read-only mode (no `--auto` flag) for reviews. Pass the
    prompt inline or via `-f /tmp/<file>` — **never** write a prompt/brief file
    inside the repo working tree.

## 3. Fallback

- Only if Factory Droid or `custom:chatgpt/<slug>` is unavailable, fall back to
  resolving `<slug>` normally through another enabled T3 Code provider (using
  its catalog effort option, e.g. `target.options.reasoningEffort` on `codex`) or
  the harness's native subagent outside T3 Code.
- Note the fallback in your report so it is never silent.
- If no route can run the exact selected model, report the blocker — never
  silently substitute another model.
