import type { AnyDb } from "../db/seed";
import { syncAllAccounts } from "../services/catalogSync";
import type { AdapterResolver } from "../services/pendingActions";
import type { JobDefinition } from "./definitions";

// Pulls products and orders from every connected marketplace and pushes stock changed by new
// orders to the other channels (ADR 0019). Needs a db and adapters, so it is built by a factory.
export function createSyncMarketplacesJob(db: AnyDb, resolve: AdapterResolver): JobDefinition {
  return {
    name: "sync-marketplaces",
    cron: "*/15 * * * *",
    retryLimit: 1,
    retryDelaySeconds: 60,
    handler: async (_data, ctx) => {
      const summaries = await syncAllAccounts(db, resolve);
      for (const s of summaries) {
        if (s.error) ctx.log(`${s.marketplace} (${s.accountId}) sync failed: ${s.error}`);
        else ctx.log(`${s.marketplace} (${s.accountId}): ${s.orders?.created ?? 0} new order(s)`);
      }
    },
  };
}
