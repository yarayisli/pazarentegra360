import dotenv from "dotenv";
import { createDb, getDatabaseUrl } from "../db/client";
import { createMarketplaceRegistry } from "../integrations/adapters";
import { createAccountAdapterResolver } from "../services/accountAdapters";
import { createExpirePendingActionsJob } from "./expirePendingActions";
import { createBoss, registerJobs } from "./queue";
import { jobDefinitions } from "./registry";
import { createSyncMarketplacesJob } from "./syncMarketplaces";

dotenv.config();

async function main() {
  const boss = createBoss(getDatabaseUrl(), "worker");
  boss.on("error", (err) => console.error("[job] pg-boss error", err));
  await boss.start();
  const { db } = createDb();
  const resolve = createAccountAdapterResolver(db, createMarketplaceRegistry());
  const defs = [...jobDefinitions, createExpirePendingActionsJob(db), createSyncMarketplacesJob(db, resolve)];
  await registerJobs(boss, defs);
  console.log(`Worker started with ${defs.length} job(s).`);

  const shutdown = async () => {
    await boss.stop({ graceful: true });
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
