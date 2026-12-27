// Fails when any crate in the Rust dependency graph lacks an accepted licence.
import { execFileSync } from 'node:child_process';

const PREFERRED = new Set(['MIT', 'Apache-2.0']);
// Also permissive, with no copyleft. Listed in the output so they stay visible.
const ACCEPTED = new Set([
  ...PREFERRED,
  'BSD-2-Clause',
  'BSD-3-Clause',
  'CDLA-Permissive-2.0',
  'ISC',
  'MIT-0',
  'Unicode-3.0',
  'Zlib',
]);
// File-level MPL-2.0 is accepted strictly for documented kanidm WebAuthn passkey crates (see NOTICE.md).
const DOCUMENTED_MPL2_CRATES = new Set([
  'crypto-glue',
  'webauthn-attestation-ca',
  'webauthn-authenticator-rs',
  'webauthn-rs-core',
  'webauthn-rs-proto',
]);
const BANNED = /^(unrar|unrar_sys|kumiko|panelizer)/;

/** Whether an SPDX expression can be met using only licences in `allowed`. */
function satisfies(expression, allowed) {
  const tokens = expression.replaceAll('/', ' OR ').match(/\(|\)|[^\s()]+/g) ?? [];
  let at = 0;
  const atom = () => {
    if (tokens[at] === '(') {
      at += 1;
      const inner = any();
      at += 1;
      return inner;
    }
    const id = tokens[at++];
    if (tokens[at] === 'WITH') {
      at += 2;
      return false; // An exception form; its plain alternative is checked on its own.
    }
    return allowed.has(id);
  };
  const all = () => {
    let ok = atom();
    while (tokens[at] === 'AND') {
      at += 1;
      ok = atom() && ok;
    }
    return ok;
  };
  const any = () => {
    let ok = all();
    while (tokens[at] === 'OR') {
      at += 1;
      ok = all() || ok;
    }
    return ok;
  };
  return any();
}

const metadata = JSON.parse(
  execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], { maxBuffer: 1 << 28 }),
);
const refused = [];
const other = [];
const mpl = [];
for (const { name, version, license } of metadata.packages) {
  const expression = license ?? 'none stated';
  const allowed = DOCUMENTED_MPL2_CRATES.has(name) ? new Set([...ACCEPTED, 'MPL-2.0']) : ACCEPTED;
  if (BANNED.test(name) || !satisfies(expression, allowed)) refused.push(`${name} ${version}: ${expression}`);
  else if (!satisfies(expression, ACCEPTED)) mpl.push(`${name}: ${expression}`);
  else if (!satisfies(expression, PREFERRED)) other.push(`${name}: ${expression}`);
}
console.log(`${metadata.packages.length} crates checked, all targets included.`);
if (other.length) console.log(`Permissive but not MIT/Apache-2.0 alone: ${other.join('; ')}`);
if (mpl.length) console.log(`Documented MPL-2.0 exceptions (covered in NOTICE.md): ${mpl.join('; ')}`);
if (refused.length) {
  console.error(`Refused:\n  ${refused.join('\n  ')}`);
  process.exit(1);
}
