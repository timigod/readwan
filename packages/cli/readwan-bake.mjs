#!/usr/bin/env node
import { bake } from './bake.ts';

const usage = 'Usage: readwan bake <input-dir> <output-dir> [--title "My Library"] [--base-url "/"]';
const args = process.argv.slice(2);
if (args[0] === 'bake') args.shift();
if (args[0] === '--help' || args[0] === '-h') {
  console.log(usage);
} else {
  try {
    const [input, output, ...flags] = args;
    if (!input || !output || input.startsWith('--') || output.startsWith('--')) throw new Error(usage);
    const options = {};
    for (let i = 0; i < flags.length; i += 2) {
      const value = flags[i + 1];
      if (!value || value.startsWith('--')) throw new Error(usage);
      if (flags[i] === '--title') options.title = value;
      else if (flags[i] === '--base-url') options.baseUrl = value;
      else throw new Error(usage);
    }
    const result = await bake(input, output, options);
    console.log(`${result.title}: ${result.publications.length} publications in ${output}`);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
