/** Says where, when and on which commit something was measured. No machine or person is named. */
import { execFileSync } from 'node:child_process';
import os from 'node:os';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', cwd: import.meta.dirname }).trim();

/** The kind of machine. Two runs with the same name can be compared on time and memory. */
export const environmentName = () =>
  process.env.READWAN_BENCH_ENVIRONMENT ?? `${os.platform()}-${os.arch()}-headless-${os.availableParallelism()}cpu-${process.env.GITHUB_ACTIONS ? 'github' : 'shared'}`;

export function whereAndWhen(command) {
  return {
    environment: environmentName(),
    machine: { system: `${os.type()} ${os.release()}`, processor: os.cpus()[0]?.model ?? 'unknown', cpus: os.cpus().length, load: Number(os.loadavg()[0].toFixed(1)) },
    commit: git('rev-parse', '--short=12', 'HEAD') + (git('status', '--porcelain') ? '+changes' : ''),
    measuredAt: new Date().toISOString(),
    command,
  };
}
