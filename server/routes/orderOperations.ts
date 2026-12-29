import { PLATFORMS } from "../integrations/platforms";
import { Router, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import type { AnyDb } from "../db/seed";
import { tenantIdOf } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { recordAudit } from "../services/audit";
import { CLAIM_STATUSES, listClaims, submitClaimApproval } from "../services/claims";
import {
  CANCEL_REASONS,
  CARGO_PROVIDERS,
  ORDER_OPERATIONS,
  submitOrderOperation,
  type OrderOperationRequest,
} from "../services/orderOperations";
import type { AdapterResolver } from "../services/pendingActions";
import { auditDeductions, listExpectations, saveExpectation } from "../services/settlements";
import type { ClaimStatus } from "../integrations/types";

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const limiter = (limit: number) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: Parameters<typeof tenantIdOf>[0]) => tenantIdOf(req),
    handler: (_req, res) => fail(res, 429, "RATE_LIMITED", "Çok fazla istek. Lütfen biraz sonra tekrar deneyin."),
  });

const reasons = Object.keys(CANCEL_REASONS) as [keyof typeof CANCEL_REASONS, ...(keyof typeof CANCEL_REASONS)[]];

const operationBody = z.discriminatedUnion("type", [
  z.object({ type: z.literal("PICKING") }),
  z.object({ type: z.literal("INVOICED"), invoiceNumber: z.string().max(32).optional() }),
  z.object({ type: z.literal("CARGO_PROVIDER"), cargoProvider: z.string().min(1).max(32) }),
  z.object({
    type: z.literal("INVOICE_LINK"),
    url: z.string().url().max(2048),
    invoiceNumber: z.string().max(32).optional(),
    invoiceDate: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("CANCEL_LINES"),
    lineIds: z
      .array(z.string().regex(/^\d{1,18}$/))
      .min(1)
      .max(100),
    reason: z.enum(reasons),
  }),
]);

const OPERATION_ERRORS = {
  NOT_FOUND: 404,
  NOT_SUPPORTED: 400,
  NOT_CONNECTED: 409,
  INVALID_STATE: 409,
  INVALID: 400,
  NO_LINE_IDS: 409,
  ALREADY_QUEUED: 409,
} as const;

const approveBody = z.object({ restock: z.boolean() });

const CLAIM_ERRORS = {
  NOT_FOUND: [404, "İade bulunamadı."],
  NOT_WAITING: [409, "Bu iade artık onay beklemiyor."],
  NOT_SUPPORTED: [400, "Bu pazaryerinde iade onayı API'de yok; pazaryeri panelinden yapılmalı."],
  ALREADY_QUEUED: [409, "Bu iadenin onayı zaten onay kuyruğunda bekliyor."],
} as const;

const expectationBody = z.object({
  marketplace: z.enum(PLATFORMS.filter((p) => p.kind === "marketplace").map((p) => p.code) as [string, ...string[]]),
  commissionRate: z.number().min(0).max(100).nullable(),
  cargoFee: z.number().min(0).max(100_000).nullable(),
  tolerance: z.number().min(0).max(10_000).default(1),
});

// Order operations, returns and deduction audit (ADR 0021). Writes never go to a marketplace from
// here directly: they pass the safety brake (submitAction), and invoices, cancellations and return
// approvals wait in /api/pending-actions for a person.
export function createOrderOperationsRouter(db: AnyDb, resolve: AdapterResolver) {
  const router = Router();
  const readLimiter = limiter(120);
  const writeLimiter = limiter(30);

  router.get("/api/order-operations", readLimiter, (_req, res) => {
    res.json({
      success: true,
      operations: ORDER_OPERATIONS,
      cargoProviders: Object.fromEntries(
        Object.entries(CARGO_PROVIDERS).map(([m, list]) => [
          m,
          Object.entries(list).map(([code, name]) => ({ code, name })),
        ]),
      ),
      cancelReasons: Object.entries(CANCEL_REASONS).map(([code, label]) => ({ code, label })),
    });
  });

  router.post("/api/orders/:id/operations", writeLimiter, validate(operationBody), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", "Sipariş bulunamadı.");
      const request = req.body as OrderOperationRequest;
      const out = await submitOrderOperation(
        db,
        { tenantId: tenantIdOf(req), userId: req.auth?.userId ?? null },
        id,
        request,
        resolve,
      );
      if ("reason" in out) return fail(res, OPERATION_ERRORS[out.reason], out.reason, out.message);
      await recordAudit(db, req, {
        action: "order.operation.submit",
        targetType: "order",
        targetId: id,
        summary: `${request.type}: ${out.outcome}`,
      });
      res.status(202).json({ success: true, outcome: out.outcome, action: out.action });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/claims", readLimiter, async (req, res, next) => {
    try {
      const status = req.query.status;
      if (status !== undefined && !CLAIM_STATUSES.includes(status as ClaimStatus)) {
        return fail(res, 400, "INVALID_STATUS", "Geçersiz iade durumu.");
      }
      res.json({ success: true, claims: await listClaims(db, tenantIdOf(req), status as ClaimStatus | undefined) });
    } catch (err) {
      next(err);
    }
  });

  router.post("/api/claims/:id/approve", writeLimiter, validate(approveBody), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", CLAIM_ERRORS.NOT_FOUND[1]);
      const { restock } = req.body as z.infer<typeof approveBody>;
      const out = await submitClaimApproval(
        db,
        { tenantId: tenantIdOf(req), userId: req.auth?.userId ?? null },
        id,
        { restock },
        resolve,
      );
      if ("reason" in out) {
        const [status, message] = CLAIM_ERRORS[out.reason];
        return fail(res, status, out.reason, message);
      }
      await recordAudit(db, req, {
        action: "claim.approve.submit",
        targetType: "claim",
        targetId: id,
        summary: `iade onayı ${restock ? "stoğa ekleyerek" : "stoğa eklemeden"} kuyrukta: ${out.outcome}`,
      });
      res.status(202).json({ success: true, outcome: out.outcome, action: out.action });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/deductions/audit", readLimiter, async (req, res, next) => {
    try {
      res.json({ success: true, ...(await auditDeductions(db, tenantIdOf(req))) });
    } catch (err) {
      next(err);
    }
  });

  router.get("/api/deductions/expectations", readLimiter, async (req, res, next) => {
    try {
      res.json({ success: true, expectations: await listExpectations(db, tenantIdOf(req)) });
    } catch (err) {
      next(err);
    }
  });

  router.put("/api/deductions/expectations", writeLimiter, validate(expectationBody), async (req, res, next) => {
    try {
      const body = req.body as z.infer<typeof expectationBody>;
      await saveExpectation(db, tenantIdOf(req), {
        marketplace: body.marketplace,
        commissionRate: body.commissionRate ?? null,
        cargoFee: body.cargoFee ?? null,
        tolerance: body.tolerance,
      });
      await recordAudit(db, req, {
        action: "deductions.expectation.save",
        targetType: "marketplace",
        targetId: body.marketplace,
        summary: `komisyon %${body.commissionRate ?? "-"}, kargo ${body.cargoFee ?? "-"} TL`,
      });
      res.json({ success: true, expectations: await listExpectations(db, tenantIdOf(req)) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
