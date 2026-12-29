import { isPlatformCode } from "./platforms";
import { AdapterNotRegisteredError, UnknownMarketplaceError, type MarketplaceAdapter } from "./types";

export type AdapterFactory<Ctx> = (ctx: Ctx) => MarketplaceAdapter;

// A factory function (no module-level state) so every test and app gets its own registry.
export function createAdapterRegistry<Ctx = void>() {
  const factories = new Map<string, AdapterFactory<Ctx>>();
  return {
    register(code: string, factory: AdapterFactory<Ctx>) {
      factories.set(code, factory);
    },
    create(code: string, ctx: Ctx): MarketplaceAdapter {
      const factory = factories.get(code);
      if (factory) return factory(ctx);
      if (!isPlatformCode(code)) throw new UnknownMarketplaceError(code);
      throw new AdapterNotRegisteredError(code);
    },
  };
}
