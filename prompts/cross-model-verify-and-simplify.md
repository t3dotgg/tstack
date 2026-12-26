# Cross-model verify and simplify

Short prompts for sending work to other models to verify correctness, cut complexity, and finish without premature check-ins. Source: [13:43](https://www.youtube.com/watch?v=vndWIXZtD1A&t=823s), [26:33](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1593s).

## Verify and simplify loop

```text
Have <reviewer-models, e.g. Astra and Neon> review this work. They should verify it is sound and find ways to simplify. Keep iterating and re-reviewing until they all agree the code is as clean and simple as it can be. Cap at five loops.
```

## Autonomous merge-or-close check

```text
Verify with <reviewer-models, e.g. Neon and Astra> that this PR is ready to go. Don't interrupt me until you are either confident it is low risk and worth merging, or you have proven it is not needed and closed it.
```

## Notes

- Always cap review loops (3 to 5 rounds max); without a cap, models can ping-pong for dozens of rounds.
- For reusable workflows with attribution and guardrails, see [`council`](../skills/council/SKILL.md), [`sol-loop`](../skills/sol-loop/SKILL.md), and [`full-stop`](../skills/full-stop/SKILL.md).
- Replace `<reviewer-models>` with models from other providers available in your harness.
