# Third-Party Notices

Copyright 2026 Readwan Contributors.

Readwan's original source code is dual-licensed under **MIT OR Apache-2.0**.

Third-party components and libraries used in Readwan carry their own licenses:

- **`foliate-js`** (MIT License, Copyright (c) 2022 John Factotum): vendored and patched minimal fork in `packages/foliate-fork/` for EPUB parsing, pagination, non-destructive SVG overlays, and footnotes.
- **`MangaReader`** (Apache License 2.0, Copyright meangrinch): reference inspiration for split-spread/vertical-strip luma seam matching and device-pixel snapping.
- **`webauthn-rs-core`, `webauthn-rs-proto`, `webauthn-attestation-ca`, `crypto-glue` (and test-only `webauthn-authenticator-rs`, never shipped)** (Mozilla Public License 2.0, https://github.com/kanidm/webauthn-rs and https://github.com/kanidm/crypto-glue): used unmodified from crates.io in `server/crates/readwan-auth/` for WebAuthn passkey ceremonies. MPL-2.0 applies file by file and does not change the license of Readwan's own files. Anyone distributing a Readwan binary must retain this notice and point recipients to the upstream source at the versions recorded in `Cargo.lock`.
- **Bundled typefaces (`web/design-system/fonts/`)**: `Newsreader`, `Literata`, `Atkinson Hyperlegible`, and `Inter`, each bundled under the SIL Open Font License (full license files included alongside the font assets).

The web app ships with the full license text of every package and font it bundles, in `assets/THIRD-PARTY-NOTICES.txt`. The Docker image also has it in `/usr/share/doc/readwan/`. `web/app/notices.mjs` lists them.

The Docker image has the license text of every Rust crate in the server in `/usr/share/doc/readwan/RUST-THIRD-PARTY-NOTICES.txt`. For a binary you build yourself, run `node bench/rust/rust-notices.mjs <output file>`.

Zero code is copied from GPL/AGPL projects (`Readest`, `Kavita`, `Kumiko`), restrictive archive libraries (`unrar`), or non-commercial research weight distributions (`Magi v2`).
