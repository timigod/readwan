# Third-party notice: `readwan-auth`

`readwan-auth` is licensed `MIT OR Apache-2.0`.

It links these libraries, which are licensed under the Mozilla Public License 2.0:

| Library | Source | Used for |
| --- | --- | --- |
| `webauthn-rs-core`, `webauthn-rs-proto` and their `webauthn-*` support crates | https://github.com/kanidm/webauthn-rs | Passkey ceremonies |
| `webauthn-authenticator-rs` (tests only, never shipped) | https://github.com/kanidm/webauthn-rs | Software passkey for tests |

They are used unmodified from crates.io. MPL-2.0 applies file by file, so it does not change the
licence of Readwan's own files. Anyone distributing a Readwan binary must keep this notice and tell
recipients where to get the source of the MPL-2.0 files (the link above, at the versions in
`Cargo.lock`). Anyone changing one of those files must publish that changed file under MPL-2.0. The
full licence text is in `LICENSE-MPL-2.0`.
