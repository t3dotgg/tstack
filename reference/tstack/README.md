# reference/tstack (quarantined prior art)

This directory holds the skills this repository was forked from:
[t3dotgg/tstack](https://github.com/t3dotgg/tstack), by Theo Browne, under the
MIT licence reproduced in [LICENSE](LICENSE).

They are kept **unmodified** as reference material. They are **not** Pat Stack
skills:

- They do not declare a Pat Stack manifest or meta-contract version.
- They do not implement the universal lifecycle, operating modes or
  interaction protocol defined in [`core/`](../../core/).
- Pat Stack conformance tooling must not scan this directory, and nothing in
  Pat Stack may depend on it.

`skills/` at the repository root is reserved for skills that conform to the
Pat Stack Skill Contract.

The upstream README is preserved as [README.upstream.md](README.upstream.md).

A skill here may later be ported into Pat Stack. Porting means rewriting it
against the Skill Contract under `skills/`, not editing it in place.
