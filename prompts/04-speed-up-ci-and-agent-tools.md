# Speed up CI and agent tools

- **Source:** [12:46](https://www.youtube.com/watch?v=vndWIXZtD1A&t=766s)
- **Category:** CI & performance

## Prompt

```text
Make our CI faster. Hunt for anything that takes longer than five minutes and shave it down to under five minutes. Also find tools that our agents use that take too long and figure out how to make them shorter.
```

## Notes

- Theo describes this as a prompt pattern rather than reading a single chat message verbatim.
- Adjust the five-minute threshold to match the slowest jobs in your repo.
- Shortening slow agent tool calls also helps keep subsequent turns inside prompt-cache TTL windows.
