---
name: model-routing
description: Use before delegating any work in T3 Code, including implementation, research, and reviews by Gemini, Claude, or OpenAI models.
---

# Model routing

Honor explicit provider choices. Outside T3 Code, use native delegation.
In T3 Code, choose each delegate's provider by model family, regardless of
the parent provider. A model name alone requests the default route below.

| Model family | `target.providerInstanceId` | `target.model` |
| --- | --- | --- |
| Gemini (including Neon) | `antigravity` | Exact Gemini model ID |
| Claude (including Opus and Fable) | `claudeAgent` | Exact Claude model ID |
| OpenAI (including Astra and Sol) | `acpRegistry_factory-droid` | `custom:chatgpt/<slug>` |

- Plan all roles before calling `orchestrator_capabilities`. Search for a single
  model by name or slug. For multiple models omit the filter. A shortened
  catalog can omit valid IDs. Use known exact IDs when the provider is enabled.
- Set both target fields on `delegate_task`. For example, “4 Neon as the
  reviewer” defaults to `antigravity` even in a Factory chat. Use Factory
  built-in models only on explicit request. For ChatGPT, prefix the bare
  OpenAI model ID with `custom:chatgpt/` exactly once.
- Use only the chosen provider's options. For Droid, set `reasoning_effort`
  when requested and `autonomy_level: "normal"` for read-only reviews.
- Before launch, if no default applies or the preferred route is unavailable,
  use normal same-model delegation only when permitted. Report any fallback.
  Never substitute models or override a required provider.

## Delegate briefs

Applies both in and outside T3 Code: tell delegates to keep temporary files
in one task folder, close browsers normally, and end with a list of what they
left behind for [clean-up](../clean-up/SKILL.md). If a delegate fails or
reports nothing, do not guess its paths.

## Delegate failures

For a single required T3 reviewer, prefer `mode: "wait"` for the initial
response so launch failures surface promptly. If still running, follow the
task's `next` instruction. A wait expiring is not a failed review.

Report provider, authentication, and quota errors immediately on receipt.
Name the model, attempted provider, and error. Quota exhaustion
(`model_usage_exhausted`) or denied access blocks the affected work.
Do not retry that route. Apart from the fallback below, ask before
switching providers. A failed or missing review never counts as approval.

## ChatGPT quota fallback

Factory can report `model_usage_exhausted` for a `custom:chatgpt/<slug>`
model while the ChatGPT plan still has usage. If that happens and the `codex`
provider is enabled, rerun the same task once on `codex` with the bare
`<slug>`:

- Keep the model, brief, and role. Pass `reasoning_effort` as
  `reasoningEffort` and drop `autonomy_level`. The brief keeps reviewers
  read-only.
- Report the fallback. Send later ChatGPT delegates in this thread straight
  to `codex`.
- If `codex` also fails, or the user required Factory, stop and ask.
