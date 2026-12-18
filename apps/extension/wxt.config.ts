import { defineConfig } from 'wxt';
import { resolveExtensionManifest, resolveFlavor } from './scripts/manifest-config.mjs';

const flavor = resolveFlavor(process.env);

export default defineConfig({
  modules: ['@wxt-dev/module-react'],
  manifestVersion: 3,
  manifest: resolveExtensionManifest(process.env),
  vite: () => ({
    define: {
      __READER_FLAVOR__: JSON.stringify(flavor),
    },
  }),
});
