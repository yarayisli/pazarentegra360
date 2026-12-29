import { Router, type Response } from "express";
import rateLimit from "express-rate-limit";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import type { AnyDb } from "../db/seed";
import { orderLines, orders, productChannelListings, products } from "../db/schema";
import { tenantIdOf } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { recordAudit } from "../services/audit";
import {
  setChannelPrice,
  SYNCABLE_MARKETPLACES,
  setMasterStock,
  syncAccount,
  type AccountSyncSummary,
  type SyncScope,
} from "../services/catalogSync";
import { getAccountWithConfig, listConnectedAccounts } from "../services/marketplaceAccounts";
import type { AdapterResolver } from "../services/pendingActions";
import { MARKETPLACE_CODES } from "../integrations/types";

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SCOPES: SyncScope[] = ["all", "products", "orders", "questions", "claims", "settlements"];

const stockBody = z.object({ stock: z.number().int().min(0).max(1_000_000) });
const priceBody = z.object({
  marketplace: z.enum(MARKETPLACE_CODES as unknown as [string, ...string[]]),
  price: z.number().positive().max(10_000_000),
});

const n = (v: string | null) => (v === null ? null : Number(v));

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => fail(res, 429, "RATE_LIMITED", "Çok fazla istek. Lütfen biraz sonra tekrar deneyin."),
  });

// Products, orders and sync triggers backed by the database (MVP catalog sync).
export function createCatalogRouter(db: AnyDb, resolve: AdapterResolver) {
  const router = Router();
  const readLimiter = limiter(120);
  const writeLimiter = limiter(30);
  // Sync hits every connected marketplace; keep it rare.
  const syncLimiter = limiter(6);

  router.get("/api/products", readLimiter, async (req, res, next) => {
    try {
      const tenantId = tenantIdOf(req);
      const rows = await db.select().from(products).where(eq(products.tenantId, tenantId)).orderBy(products.name);
      const listings = rows.length
        ? await db.select().from(productChannelListings).where(eq(productChannelListings.tenantId, tenantId))
        : [];
      res.json({
        success: true,
        products: rows.map((p) => ({
          id: p.id,
          name: p.name,
          barcode: p.barcode,
          sku: p.sku,
          category: p.category,
          brand: p.brand,
          imageUrl: p.imageUrl,
          totalStock: p.totalStock,
          reservedStock: p.reservedStock,
          buyingPrice: n(p.buyingPrice),
          basePrice: n(p.basePrice),
          vatRate: p.vatRate,
          channels: Object.fromEntries(
            listings
              .filter((l) => l.productId === p.id)
              .map((l) => [
                l.marketplace,
                {
                  active: l.active,
                  price: n(l.price),
                  listPrice: n(l.listPrice),
                  stock: l.stock,
                  commissionRate: n(l.commissionRate),
                  lastSyncAt: l.lastSyncAt?.getTime() ?? null,
                },
              ]),
          ),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/orders", readLimiter, async (req, res, next) => {
    try {
      const tenantId = tenantIdOf(req);
      const conditions = [eq(orders.tenantId, tenantId)];
      if (typeof req.query.marketplace === "string") conditions.push(eq(orders.marketplace, req.query.marketplace));
      if (typeof req.query.status === "string") conditions.push(eq(orders.packageStatus, req.query.status));
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      const rows = await db
        .select()
        .from(orders)
        .where(and(...conditions))
        .orderBy(desc(orders.orderDate))
        .limit(limit);
      const lines = rows.length
        ? await db
            .select()
            .from(orderLines)
            .where(
              and(
                eq(orderLines.tenantId, tenantId),
                inArray(
                  orderLines.orderId,
                  rows.map((r) => r.id),
                ),
              ),
            )
        : [];
      res.json({
        success: true,
        orders: rows.map((o) => ({
          id: o.id,
          externalId: o.externalId,
          marketplace: o.marketplace,
          orderNumber: o.orderNumber,
          packageStatus: o.packageStatus,
          customerFirstName: o.customerFirstName,
          customerLastName: o.customerLastName,
          grossAmount: n(o.grossAmount),
          totalPrice: n(o.totalPrice),
          cargoProviderName: o.cargoProviderName,
          cargoTrackingNumber: o.cargoTrackingNumber,
          invoiceNumber: o.invoiceNumber,
          invoiceLink: o.invoiceLink,
          orderDate: o.orderDate.getTime(),
          lines: lines
            .filter((l) => l.orderId === o.id)
            .map((l) => ({
              id: l.id,
              lineId: l.lineId === null ? null : String(l.lineId),
              productName: l.productName,
              barcode: l.barcode,
              merchantSku: l.merchantSku,
              quantity: l.quantity,
              price: Number(l.price),
              currencyCode: l.currencyCode,
            })),
        })),
      });
    } catch (err) {
      next(err);
    }
  });

  router.put("/api/products/:id/stock", writeLimiter, validate(stockBody), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", "Ürün bulunamadı.");
      const ctx = { tenantId: tenantIdOf(req), userId: req.auth!.userId };
      const results = await setMasterStock(db, ctx, id, req.body.stock, resolve);
      if (!results) return fail(res, 404, "NOT_FOUND", "Ürün bulunamadı.");
      await recordAudit(db, req, {
        action: "product.stock.set",
        targetType: "product",
        targetId: id,
        summary: `stok ${req.body.stock}; ${results.map((r) => `${r.marketplace}:${r.outcome}`).join(", ") || "kanal yok"}`,
      });
      res.json({ success: true, results });
    } catch (err) {
      next(err);
    }
  });

  router.put("/api/products/:id/price", writeLimiter, validate(priceBody), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", "Ürün bulunamadı.");
      const ctx = { tenantId: tenantIdOf(req), userId: req.auth!.userId };
      const out = await setChannelPrice(db, ctx, id, req.body.marketplace, req.body.price, resolve);
      if ("reason" in out) {
        if (out.reason === "NOT_FOUND") return fail(res, 404, "NOT_FOUND", "Ürün bulunamadı.");
        if (out.reason === "NOT_LISTED") return fail(res, 400, "NOT_LISTED", "Ürün bu pazaryerinde listelenmiyor.");
        if (out.reason === "NOT_SUPPORTED") {
          return fail(
            res,
            400,
            "NOT_SUPPORTED",
            "Bu pazaryerinde fiyat güncellemesi henüz açık değil; API belgesi doğrulanınca açılacak.",
          );
        }
        return fail(res, 400, "NOT_CONNECTED", "Bu pazaryeri için bağlı bir hesap yok.");
      }
      await recordAudit(db, req, {
        action: "product.price.set",
        targetType: "product",
        targetId: id,
        summary: `${req.body.marketplace} fiyat ${req.body.price}: ${out.result.outcome}`,
      });
      res.json({ success: true, result: out.result });
    } catch (err) {
      next(err);
    }
  });

  const scopeOf = (v: unknown): SyncScope | null =>
    v === undefined ? "all" : SCOPES.includes(v as SyncScope) ? (v as SyncScope) : null;

  router.post("/api/marketplace-accounts/:id/sync", syncLimiter, async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", "Hesap bulunamadı.");
      const scope = scopeOf(req.body?.scope);
      if (!scope) return fail(res, 400, "INVALID_SCOPE", "Geçersiz senkron kapsamı.");
      const tenantId = tenantIdOf(req);
      const account = await getAccountWithConfig(db, tenantId, id);
      if (!account) return fail(res, 404, "NOT_FOUND", "Hesap bulunamadı.");
      if (!SYNCABLE_MARKETPLACES.has(account.marketplace)) {
        return fail(res, 400, "NOT_SUPPORTED", "Bu pazaryeri için senkron henüz yok.");
      }
      if (account.status !== "CONNECTED") {
        return fail(res, 400, "NOT_CONNECTED", "Önce bağlantıyı test edin; hesap bağlı değil.");
      }
      const summary = await syncAccount(db, { ...account, tenantId }, resolve, { scope, userId: req.auth!.userId });
      await audit(req, [summary]);
      res.json({ success: true, summary });
    } catch (err) {
      next(err);
    }
  });

  router.post("/api/sync", syncLimiter, async (req, res, next) => {
    try {
      const scope = scopeOf(req.body?.scope);
      if (!scope) return fail(res, 400, "INVALID_SCOPE", "Geçersiz senkron kapsamı.");
      const tenantId = tenantIdOf(req);
      const summaries: AccountSyncSummary[] = [];
      for (const account of await listConnectedAccounts(db, tenantId)) {
        if (!SYNCABLE_MARKETPLACES.has(account.marketplace)) continue;
        summaries.push(await syncAccount(db, account, resolve, { scope, userId: req.auth!.userId }));
      }
      await audit(req, summaries);
      res.json({ success: true, summaries });
    } catch (err) {
      next(err);
    }
  });

  async function audit(req: Parameters<typeof recordAudit>[1], summaries: AccountSyncSummary[]) {
    await recordAudit(db, req, {
      action: "catalog.sync",
      targetType: "marketplace_account",
      targetId: summaries.length === 1 ? summaries[0].accountId : undefined,
      summary:
        summaries
          .map(
            (s) =>
              `${s.marketplace}: ${s.error ? "hata" : `ürün ${s.products?.fetched ?? 0}, sipariş ${s.orders?.created ?? 0} yeni`}`,
          )
          .join("; ") || "bağlı hesap yok",
    });
  }

  return router;
}
