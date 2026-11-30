// Entry point: `npm run ref -- <command>`. The real world handed to `run` (cli.ts).

import { readdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { run } from './cli.ts';

const code = await run(process.argv.slice(2), {
  env: process.env,
  fetch,
  now: () => new Date(),
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  readFile: (path) => readFile(path, 'utf8'),
  writeFile: (path, text) => writeFile(path, text, 'utf8'),
  async listJson(path) {
    const info = await stat(path).catch(() => undefined);
    if (!info?.isDirectory()) return undefined;
    return (await readdir(path))
      .filter((n) => n.endsWith('.json'))
      .sort()
      .map((n) => join(path, n));
  },
});
process.exitCode = code;
