#!/usr/bin/env bash
# Spike 3: archive serving, database and Guided View benchmark.
#
# Builds a fixed synthetic corpus, scores the panel detector on 300 labelled pages, then runs the
# synthetic archive harness twice under load while it scans the library:
#   two-cpus  held to CPUs 0 and 1 and 2 GiB for a fixed 40 seconds of measurement
#   all-cpus  until all 1,000 files are imported, then re-imports them to look for duplicates
# Latency comes from the two-cpus run, which is how the scorecard defines those limits. Memory and
# access results take the worse of the two. The report must pass bench/gate.mjs.
#
#   bench/rust/run-spike3.sh
#
# READWAN_SPIKE3_CORPUS   corpus folder   (default /tmp/readwan-spike3-corpus)
# READWAN_SPIKE3_REPORTS  results folder  (default bench/reports/spike3)
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/../.."

corpus=${READWAN_SPIKE3_CORPUS:-/tmp/readwan-spike3-corpus}
reports=${READWAN_SPIKE3_REPORTS:-bench/reports/spike3}
mkdir -p "$corpus" "$reports"
# Databases and port files are per run, so an earlier run can never answer for this one.
run=$(mktemp -d "$corpus/run-XXXXXX")
server_pid=
cleanup() {
  if [[ -n $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; fi
  rm -rf -- "${run:?}"
}
trap cleanup EXIT

node bench/rust/licences.mjs
echo "Production router smoke test for progress during scan and session revocation"
cargo test --locked -p readwan-server --test server sync::production_router_smoke -- --exact --nocapture 2>&1 | tee "$reports/router-smoke.txt"
grep -q 'test result: ok. 1 passed' "$reports/router-smoke.txt"
echo "Latency, memory and revocation metrics below measure the synthetic archive harness"
cargo build --release --locked -p readwan-bench
bench=${CARGO_TARGET_DIR:-target}/release/readwan-bench

"$bench" corpus "$corpus" &
corpus_pid=$!
"$bench" panels "$reports/panels.json" | tee "$reports/panels.txt"
wait "$corpus_pid"

# scope <systemd properties...> -- <command...>
#
# taskset alone only forbids other CPUs; on a shared machine it leaves the server whatever its
# neighbours do not use. A systemd scope also sets the memory cap, and a weight so that the two
# CPUs are really there. The quota keeps the whole server at two CPUs whatever the weight.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
if systemd-run --user --scope --quiet true 2>/dev/null; then
  scope() {
    local properties=()
    while [[ $1 != -- ]]; do properties+=(-p "$1"); shift; done
    shift
    exec systemd-run --user --scope --quiet "${properties[@]}" "$@"
  }
else
  echo "No systemd user scopes here: CPU share is not reserved and memory is not capped." >&2
  scope() {
    while [[ $1 != -- ]]; do shift; done
    shift
    exec "$@"
  }
fi

# load <label> <server cpus> <client cpus> <server scope properties> [seconds]
load() {
  local label=$1 server_cpus=$2 client_cpus=$3 properties=$4
  # shellcheck disable=SC2086 # properties are separate words
  (scope $properties -- \
    taskset -c "$server_cpus" "$bench" serve "$corpus" "$run/$label.db" "$run/$label.port") &
  server_pid=$!
  (scope CPUWeight=1000 -- \
    taskset -c "$client_cpus" "$bench" load "$label" "$corpus" "$run/$label.port" \
    "$reports/$label.json" ${5:+"$5"})
  wait "$server_pid"
  server_pid=
}

last=$(($(nproc --all) - 1))
if ((last >= 3)); then clients=2-$last; else clients=0-$last; fi
load two-cpus 0,1 "$clients" "CPUWeight=1000 CPUQuota=200% MemoryMax=2G MemorySwapMax=0" 40
load all-cpus "0-$last" "0-$last" "CPUWeight=100"

status=0
"$bench" report "$reports/scorecard-report.json" "$reports/panels.json" \
  "$reports/two-cpus.json" "$reports/all-cpus.json" || status=1
node --input-type=module -e '
import fs from "node:fs";
import { whereAndWhen } from "./bench/lib/environment.mjs";
const [src, dst] = process.argv.slice(1);
const metrics = JSON.parse(fs.readFileSync(src, "utf8"));
fs.writeFileSync(dst, JSON.stringify({ ...whereAndWhen("bench/rust/run-spike3.sh"), metrics }, null, 2) + "\n");
' "$reports/scorecard-report.json" "$run/gated-report.json" && \
  node --import tsx bench/gate.mjs --report "$run/gated-report.json" || status=1
exit "$status"
