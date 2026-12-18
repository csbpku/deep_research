import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, matchesGlob, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(import.meta.url);
const vitePkgPath = requireFromRoot.resolve('vite/package.json');
const esbuild = createRequire(vitePkgPath)('esbuild');

async function walkFiles(dir) {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const files = [];
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.wxt' || entry.name === '.output') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await walkFiles(full));
    } else if (entry.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function isGlobPattern(input) {
  return /[*?[\]{}]/u.test(input);
}

async function resolveInputs(args) {
  const patterns = args.length > 0 ? args : ['src/**/*.test.ts', 'src/**/*.test.tsx'];
  const allFiles = patterns.some(isGlobPattern) ? await walkFiles(root) : [];
  const matched = new Set();

  for (const pattern of patterns) {
    if (!isGlobPattern(pattern)) {
      const abs = resolve(root, pattern);
      await stat(abs);
      matched.add(abs);
      continue;
    }
    for (const file of allFiles) {
      const rel = relative(root, file).replaceAll('\\', '/');
      if (matchesGlob(rel, pattern)) {
        matched.add(file);
      }
    }
  }

  return [...matched].sort();
}

const stubCssPlugin = {
  name: 'stub-css',
  setup(build) {
    build.onResolve({ filter: /\.css(\?.*)?$/ }, (args) => ({
      path: args.path,
      namespace: 'stub-css',
    }));
    build.onLoad({ filter: /.*/, namespace: 'stub-css' }, () => ({
      contents: 'export default {};',
      loader: 'js',
    }));
  },
};

const entryFiles = await resolveInputs(process.argv.slice(2));
if (entryFiles.length === 0) {
  console.error('No TypeScript test files matched.');
  process.exit(1);
}

const wxtDir = resolve(root, '.wxt');
await mkdir(wxtDir, { recursive: true });
const tempDir = await mkdtemp(resolve(wxtDir, 'ts-tests-'));

try {
  const result = await esbuild.build({
    entryPoints: entryFiles,
    outdir: tempDir,
    outbase: root,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    jsx: 'automatic',
    tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
    packages: 'external',
    sourcemap: 'inline',
    plugins: [stubCssPlugin],
    write: true,
  });

  if (result.errors.length > 0) {
    process.exit(1);
  }

  const compiledFiles = entryFiles.map((file) => {
    const rel = relative(root, file);
    const ext = extname(rel);
    return resolve(tempDir, `${rel.slice(0, -ext.length)}.mjs`);
  });

  const exitCode = await new Promise((resolveExit, reject) => {
    const child = spawn(process.execPath, ['--test', ...compiledFiles], {
      cwd: root,
      stdio: 'inherit',
      env: process.env,
    });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      if (signal) resolveExit(1);
      else resolveExit(code ?? 1);
    });
  });

  process.exitCode = exitCode;
} finally {
  await rm(tempDir, { recursive: true, force: true });
}
