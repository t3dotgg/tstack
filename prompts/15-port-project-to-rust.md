# Port project to Rust

- **Source:** [33:22](https://www.youtube.com/watch?v=vndWIXZtD1A&t=2002s)
- **Category:** Exploration & rewrites

## Prompt

```text
Port everything in this project to Rust so I can see how it benefits. Start by porting the unit tests over so we can validate that all of those pass once we have the Rust port completed. You can use boat.dev if you really want.
```

## Notes

- Speculative rewrite prompt for burning leftover quota while exploring performance gains.
- Porting unit tests first gives the agent an objective pass/fail check once the implementation is done.
- Offloading builds to `boat.dev` or another remote machine prevents Rust compiles from saturating local CPU.
