#!/usr/bin/env node
// Compile a NestJS service's src/ into dist/ with SWC (ADR-0014 §4).
//
//   node ../../scripts/build-service.mjs        # from a service's directory: its `build` target
//
// Every .ts under src/ becomes a .js beside a source map, with the repository's .swcrc: legacy
// decorators, the decorator metadata Nest's injector reads, and `./x.ts` imports rewritten to
// `./x.js`. Only the service's own files are compiled. The workspace libraries it imports stay
// source, loaded by Node's strip-only TypeScript as before, which is why none of them may use a
// decorator. @swc/core is called directly rather than through @swc/cli, which adds nothing here and
// brings a dependency with an open advisory.

import { mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transformFile } from '@swc/core';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const configFile = join(root, '.swcrc');
const service = process.cwd();
const src = join(service, 'src');
const dist = join(service, 'dist');

const walk = (dir) =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );

// A clean build: a file deleted from src/ must not survive in dist/ and still be importable.
rmSync(dist, { recursive: true, force: true });
const files = walk(src);
for (const file of files) {
  const out = join(dist, relative(src, file)).replace(/\.ts$/, '.js');
  const { code, map } = await transformFile(file, {
    configFile,
    swcrc: false,
    sourceFileName: relative(dirname(out), file).replaceAll('\\', '/'),
  });
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${code}\n//# sourceMappingURL=${out.split(/[\\/]/).pop()}.map\n`);
  if (map) writeFileSync(`${out}.map`, map);
}
console.log(`compiled ${files.length} files: ${relative(root, src)} -> ${relative(root, dist)}`);
