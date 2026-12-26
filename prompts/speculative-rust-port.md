# Speculative Rust port

Explore whether a rewrite pays off by porting the unit tests first, then implementing against them on a remote build machine. Source: [33:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2002s).

## Prompt

```text
Port everything in this project to Rust so I can see how it benefits. Start by porting the unit tests over so we can validate that all of them pass once the Rust port is complete. Feel free to use <remote-compute, e.g. boat.dev> for builds.
```

## Notes

- Porting tests first gives the agent an objective pass/fail target once the implementation lands.
- Offloading Rust compiles to a remote host or `boat.dev` avoids saturating local CPU.
