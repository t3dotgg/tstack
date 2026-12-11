---
name: epicycles
description: >-
  Use when the user says "epicycles", asks to simplify piled-on complexity, or
  after a sol-loop hits its budget.
---

# Epicycles

Ancient astronomers kept adding epicycles to fix their planetary model until
they stepped back and realized the Earth orbits the Sun.

When local fixes keep pushing bugs somewhere else, stop patching the symptom
and question the model. Step back, read the change as a whole, and ask what
underlying assumption, contract, or piece of architecture is forcing all this
machinery — or whether the "bug" should just be out of scope.

Optimize for simple, idiomatic code that behaves well in real cases. Do not
preserve accidental, legacy, or hypothetical contracts that fight a cleaner
design; just call out any real caller-visible change. Leave small,
self-contained fixes alone.

On an in-progress change or review loop, apply the simpler design directly and
drop tests that only existed for the old workaround. On existing code, pitch
the simpler model first unless the user asked to edit now.
