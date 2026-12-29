import { Router } from "express";
import { ORDER_OPERATION_LABEL } from "../services/orderOperations";
import { PLATFORMS } from "../integrations/platforms";

// The platform list for the panel (ADR 0022): connection fields and what each platform supports.
// Static and secret-free; the screens draw every platform from it.
export function createPlatformsRouter() {
  const router = Router();
  router.get("/api/platforms", (_req, res) => {
    res.json({
      success: true,
      platforms: PLATFORMS.map((p) => ({
        code: p.code,
        name: p.name,
        kind: p.kind,
        fields: p.fields,
        connectable: p.createAdapter !== undefined,
        supports: {
          products: p.capabilities.includes("fetchProducts"),
          orders: p.capabilities.includes("fetchOrders"),
          stockPriceWrite: p.stockPriceWritable && p.capabilities.includes("updateStockPrice"),
          questions: p.capabilities.includes("fetchQuestions"),
          answers: p.answerLimits !== undefined && p.capabilities.includes("answerQuestion"),
          claims: p.capabilities.includes("fetchClaims"),
          claimApproval: p.capabilities.includes("approveClaim"),
          settlements: p.capabilities.includes("fetchSettlements"),
        },
        orderOperations: p.orderOperations.map((op) => ({ type: op, label: ORDER_OPERATION_LABEL[op] })),
        deductions: p.deductions,
        access: p.access,
        docsUrl: p.docsUrl ?? null,
      })),
    });
  });
  return router;
}
