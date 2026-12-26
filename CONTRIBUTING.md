# Contributing to Readwan

Readwan is dual-licensed under **MIT OR Apache-2.0**.

## Licensing & Content Hygiene
- All original contributions are dual-licensed under `MIT OR Apache-2.0`.
- Dependencies must be license-audited before merging (no unreviewed GPL/AGPL code copying, no restrictive non-permissive archive libraries like UnRAR, and no non-commercial ML weights bundled in the repository).
- **Zero copyrighted pages or commercial books** may be committed to `bench/fixtures/`, tests, or README screenshots. Use deterministic synthetic generators or verified public-domain / CC-BY works with documented provenance.

## Required Checks Before Opening a PR
```bash
npm run typecheck
npm run verify:task
npm run bench:gate
cargo test --workspace
cargo clippy --workspace --all-targets -- -D warnings
```
For deterministic business-rule modules registered in `semantic/mutation.json`, run:
```bash
npm run coverage:task -- <module>
npm run mutation:task -- <module>
```
