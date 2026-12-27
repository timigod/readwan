# Semantic quality

Before each coding handoff, classify changed production logic: given the same explicit inputs and fixed context, should it return the same business decision or value without reading or changing external state?

For a deterministic business rule, add focused behavioural tests, register its source and tests in semantic/mutation.json, run npm run coverage:task -- <module> (100% lines and branches), and npm run mutation:task -- <module> (100% score) while authoring. Report classification, commands, results and any unknowns. UI, I/O, credentials, lifecycle and integrations use their specialised proof.

Run npm run verify:task for all tests. Mutation is touched-module authoring proof only: never CI, --all, nightly, or a broad post-merge suite. A landing never waits over five minutes; slow modules remain manual/--semantic.

File length and decision counts are not landing requirements. Do not refactor solely to reduce them. Keep changes focused on the task. Refactor when it simplifies the implementation, removes duplication, isolates a dependency, or creates a coherent responsibility boundary. A useful extraction does not necessarily require a new file.

Register a module as {"modules":{"rule":{"source":"src/rule.ts","tests":["src/rule.test.ts"],"runner":"node"}}}. Use runner "vitest" only with repository-owned vitest and @vitest/coverage-v8 dependencies. Keep .bo-quality.json testScripts aligned with every test surface.
