import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const extensionRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const requireFromHere = createRequire(import.meta.url);
const vitePkgPath = requireFromHere.resolve('vite/package.json');
const esbuild = createRequire(vitePkgPath)('esbuild');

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

const externalRootJsPlugin = {
  name: 'external-root-js',
  setup(build) {
    build.onResolve({ filter: /^\.\.?\/.*\.js$/ }, (args) => {
      if (!args.resolveDir) return null;
      const abs = resolve(args.resolveDir, args.path);
      if (
        abs.startsWith(extensionRoot) &&
        !abs.includes(`${extensionRoot}/node_modules`) &&
        !abs.includes(`${extensionRoot}/src`) &&
        existsSync(abs)
      ) {
        return { path: pathToFileURL(abs).href, external: true };
      }
      return null;
    });
  },
};

/**
 * Compile and dynamically import TypeScript/TSX modules from apps/extension/
 * so `.test.mjs` suites can exercise the real modular source implementations.
 */
export async function loadTsModules(relativePaths) {
  const wxtDir = resolve(extensionRoot, '.wxt');
  await mkdir(wxtDir, { recursive: true });
  const tempDir = await mkdtemp(resolve(wxtDir, 'ts-mod-'));
  const entryPoints = relativePaths.map((item) => resolve(extensionRoot, item));
  try {
    const result = await esbuild.build({
      entryPoints,
      outdir: tempDir,
      outbase: extensionRoot,
      outExtension: { '.js': '.mjs' },
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      jsx: 'automatic',
      tsconfigRaw: { compilerOptions: { jsx: 'react-jsx' } },
      packages: 'external',
      plugins: [stubCssPlugin, externalRootJsPlugin],
      write: true,
    });
    if (result.errors.length > 0) {
      throw new Error(`Failed to bundle TS modules: ${relativePaths.join(', ')}`);
    }
    const modules = await Promise.all(
      entryPoints.map(async (entry) => {
        const rel = relative(extensionRoot, entry);
        const ext = extname(rel);
        const outFile = resolve(tempDir, `${rel.slice(0, -ext.length)}.mjs`);
        return import(pathToFileURL(outFile).href);
      }),
    );
    return modules;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}
