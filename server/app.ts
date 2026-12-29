import express from "express";
import type { PgBoss } from "pg-boss";
import type { AnyDb } from "./db/seed";
import { createRequireAuth } from "./middleware/auth";
import { createAuthRouter } from "./routes/auth";
import { createHealthRouter } from "./routes/health";
import { createWebhooksRouter } from "./routes/webhooks";
import { createOrdersRouter } from "./routes/orders";
import { createAiRouter, type AiRouterOptions } from "./routes/ai";
import { createIntegrationsRouter } from "./routes/integrations";
import { createMarketplaceAccountsRouter } from "./routes/marketplaceAccounts";
import { createJobsRouter } from "./routes/jobs";
import { createAuditRouter } from "./routes/audit";
import { createPendingActionsRouter } from "./routes/pendingActions";
import { createCatalogRouter } from "./routes/catalog";
import { createOrderOperationsRouter } from "./routes/orderOperations";
import { createQuestionsRouter } from "./routes/questions";
import { createPlatformsRouter } from "./routes/platforms";
import type { AdapterResolver } from "./services/pendingActions";
import { createAccountAdapterResolver } from "./services/accountAdapters";
import { createMarketplaceRegistry } from "./integrations/adapters";
import type { AdapterDeps } from "./integrations/common";
import { apiNotFound, errorHandler } from "./middleware/errorHandler";
import { requestContext } from "./middleware/requestContext";

// Creates the Express app; all state lives in `db`, so tests get isolated state per database.
export function createApp({
  db,
  boss,
  ai,
  resolveAdapter,
  marketplaceDeps,
}: {
  db: AnyDb;
  boss?: PgBoss;
  ai?: AiRouterOptions;
  resolveAdapter?: AdapterResolver;
  /** HTTP injection for marketplace adapters (tests pass a fake `fetch`). */
  marketplaceDeps?: AdapterDeps;
}) {
  // Real adapters built from each account's encrypted credentials.
  const resolve = resolveAdapter ?? createAccountAdapterResolver(db, createMarketplaceRegistry(marketplaceDeps));
  const app = express();
  // Express 5 defaults to the "simple" query parser; keep Express 4 behaviour (a[]=x → array).
  app.set("query parser", "extended");
  app.use(requestContext());
  app.use(express.json());

  // Public routes come first; everything mounted after requireAuth needs a session.
  app.use(createHealthRouter());
  app.use(createAuthRouter(db));
  app.use("/api", createRequireAuth(db));

  app.use(createOrdersRouter(db));
  app.use(createWebhooksRouter(db));
  app.use(createAiRouter(db, ai));
  app.use(createIntegrationsRouter());
  app.use(createPlatformsRouter());
  app.use(createMarketplaceAccountsRouter(db, resolve));
  app.use(createCatalogRouter(db, resolve));
  app.use(createQuestionsRouter(db, resolve, { getClient: ai?.getClient }));
  app.use(createOrderOperationsRouter(db, resolve));
  app.use(createJobsRouter(boss));
  app.use(createPendingActionsRouter(db, resolve));
  app.use(createAuditRouter(db));

  app.use("/api", apiNotFound);
  app.use(errorHandler);

  return app;
}
