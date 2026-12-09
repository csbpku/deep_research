// Preserve locked tool versions without copying a second application tree.
import { cpSync, mkdirSync, readFileSync, realpathSync, symlinkSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';

const [source, output] = process.argv.slice(2);
if (!source || !output) throw new Error('Usage: package-web-tooling.mjs <web-root> <output>');
const destination = resolve(output, 'node_modules');
const copied = new Map();
function copyPackage(name, parent) {
  const require = createRequire(join(parent, 'package.json'));
  const manifest = require.resolve(`${name}/package.json`);
  const directory = dirname(realpathSync(manifest));
  const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
  if (copied.has(name)) {
    if (copied.get(name) !== pkg.version) throw new Error(`Conflicting tool version: ${name}`);
    return;
  }
  copied.set(name, pkg.version);
  cpSync(directory, join(destination, name), {
    recursive: true,
    filter: (path) => path === directory || !path.slice(directory.length + 1).split('/').includes('node_modules'),
  });
  for (const dependency of Object.keys(pkg.dependencies ?? {})) copyPackage(dependency, directory);
  for (const dependency of Object.keys(pkg.optionalDependencies ?? {})) {
    // esbuild lists every platform binary; only copy the one actually installed.
    try { require.resolve(`${dependency}/package.json`); } catch (error) {
      if (error.code === 'MODULE_NOT_FOUND') continue;
      throw error;
    }
    copyPackage(dependency, directory);
  }
}
for (const name of ['prisma', 'tsx']) copyPackage(name, resolve(source));
mkdirSync(join(destination, '.bin'), { recursive: true });
symlinkSync('../tsx/dist/cli.mjs', join(destination, '.bin/tsx'));
console.log(`Packaged ${copied.size} migration/bootstrap tool packages`);
