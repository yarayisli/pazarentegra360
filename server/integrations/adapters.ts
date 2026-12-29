import type { AdapterConfig, AdapterDeps } from "./common";
import { PLATFORMS } from "./platforms";
import { createAdapterRegistry } from "./registry";

export interface AccountAdapterContext {
  config: AdapterConfig;
}

/** Registry with every platform that has a real adapter (ADR 0022). `deps.fetch` is mocked in tests. */
export function createMarketplaceRegistry(deps: AdapterDeps = {}) {
  const registry = createAdapterRegistry<AccountAdapterContext>();
  for (const platform of PLATFORMS) {
    const create = platform.createAdapter;
    if (create) registry.register(platform.code, ({ config }) => create(config, deps));
  }
  return registry;
}

export type MarketplaceRegistry = ReturnType<typeof createMarketplaceRegistry>;
