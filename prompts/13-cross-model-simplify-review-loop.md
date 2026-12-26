# Cross-model simplify review loop

- **Source:** [26:33](https://www.youtube.com/watch?v=vndWIXZtD1A&t=1593s)
- **Category:** Review & verification

## Prompt

```text
Have Astra and Neon look at this work. They should verify it is sound and find ways to simplify. Keep iterating and re-reviewing until they all agree the code is as good and simple as it possibly can be. Cap at five loops.
```

## Notes

- Requires an orchestrator or harness that can invoke reviewer models from different subscriptions.
- Always include an explicit loop cap; Theo recommends five max after accidentally running uncapped loops past 40 rounds.
- Replace `Astra and Neon` with your preferred cross-family reviewer models.
