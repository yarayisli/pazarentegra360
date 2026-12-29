import type { AnyDb } from "../db/seed";
import type { MarketplaceRegistry } from "../integrations/adapters";
import { getAccountWithConfig } from "./marketplaceAccounts";
import type { AdapterResolver } from "./pendingActions";

export class AccountNotFoundError extends Error {
  constructor() {
    super("Pazaryeri hesabı bulunamadı.");
    this.name = "AccountNotFoundError";
  }
}

/** Builds the adapter for a stored marketplace account from its decrypted credentials. */
export function createAccountAdapterResolver(db: AnyDb, registry: MarketplaceRegistry): AdapterResolver {
  return async ({ tenantId, accountId, marketplace }) => {
    const account = accountId ? await getAccountWithConfig(db, tenantId, accountId) : null;
    if (!account || account.marketplace !== marketplace) throw new AccountNotFoundError();
    return registry.create(marketplace, { config: account.config });
  };
}
