import { createDeepResearchConnector, type DeepResearchConnectorOptions } from './deep-research-connector.ts';
import { createLocalBackend, type LocalBackendOptions } from './local-backend.ts';
import type { ProductFlavor, ReaderBackend } from './types.ts';
import { resolveRuntimeFlavor } from './types.ts';

export { createLocalBackend, createDeepResearchConnector };
export type { LocalBackendOptions, DeepResearchConnectorOptions };

export type BackendMode = 'local' | 'platform' | boolean;

export type ResolveBackendOptions = LocalBackendOptions & DeepResearchConnectorOptions;

const isCompiledStandalone = typeof __READER_FLAVOR__ !== 'undefined' && __READER_FLAVOR__ === 'standalone';

/**
 * Resolves the active `ReaderBackend` for the given product flavor and connection mode.
 * `standalone` flavor always returns `LocalBackend` with `canConnectPlatform: false`,
 * even if platform credentials exist in storage.
 */
export function resolveReaderBackend(
  flavor: ProductFlavor = resolveRuntimeFlavor(),
  mode: BackendMode = 'local',
  options: ResolveBackendOptions = {},
): ReaderBackend {
  if (isCompiledStandalone || flavor === 'standalone') {
    return createLocalBackend({ ...options, flavor: 'standalone' });
  }
  const connected = mode === true || mode === 'platform';
  if (connected) {
    return createDeepResearchConnector(options);
  }
  return createLocalBackend({ ...options, flavor: 'full' });
}
