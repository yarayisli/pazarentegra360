import { Router, type Response } from "express";
import rateLimit from "express-rate-limit";
import { z } from "zod";
import type { AnyDb } from "../db/seed";
import { tenantIdOf } from "../middleware/auth";
import { validate } from "../middleware/validate";
import { getGeminiClient, type AiClient } from "../services/ai";
import { recordAudit } from "../services/audit";
import type { AdapterResolver } from "../services/pendingActions";
import {
  QUESTION_STATUSES,
  draftAnswer,
  getQuestion,
  listQuestions,
  submitAnswer,
  type QuestionStatus,
} from "../services/questions";

const fail = (res: Response, status: number, code: string, message: string) =>
  res.status(status).json({ success: false, error: { code, message } });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const answerBody = z.object({ answer: z.string().max(4000) });

const limiter = (limit: number, keyed = false) =>
  rateLimit({
    windowMs: 60_000,
    limit,
    standardHeaders: true,
    legacyHeaders: false,
    ...(keyed ? { keyGenerator: (req: Parameters<typeof tenantIdOf>[0]) => tenantIdOf(req) } : {}),
    handler: (_req, res) => fail(res, 429, "RATE_LIMITED", "Çok fazla istek. Lütfen biraz sonra tekrar deneyin."),
  });

const ANSWER_ERRORS = {
  NOT_FOUND: [404, "Soru bulunamadı."],
  NOT_WAITING: [409, "Bu soru artık yanıt beklemiyor."],
  NOT_SUPPORTED: [400, "Bu pazaryerinde soru yanıtlama henüz açık değil."],
  ALREADY_QUEUED: [409, "Bu sorunun yanıtı zaten onay kuyruğunda bekliyor."],
  LENGTH: [400, "Yanıt uzunluğu bu pazaryerinin sınırına uymuyor."],
} as const;

export interface QuestionsRouterOptions {
  getClient?: () => AiClient | null;
}

// Customer questions from the marketplaces (ADR 0020). Answers never go out from here directly:
// they enter the approval queue and a person approves them under /api/pending-actions.
export function createQuestionsRouter(
  db: AnyDb,
  resolve: AdapterResolver,
  { getClient = getGeminiClient }: QuestionsRouterOptions = {},
) {
  const router = Router();
  const readLimiter = limiter(120);
  const writeLimiter = limiter(30);
  // Drafts may call Gemini, which costs money: limit per tenant.
  const draftLimiter = limiter(20, true);

  router.get("/api/questions", readLimiter, async (req, res, next) => {
    try {
      const status = typeof req.query.status === "string" ? req.query.status : undefined;
      if (status !== undefined && !QUESTION_STATUSES.includes(status as QuestionStatus)) {
        return fail(res, 400, "INVALID_STATUS", "Geçersiz durum.");
      }
      const questions = await listQuestions(db, tenantIdOf(req), { status: status as QuestionStatus | undefined });
      res.json({ success: true, questions });
    } catch (err) {
      next(err);
    }
  });

  router.post("/api/questions/:id/draft", draftLimiter, async (req, res, next) => {
    try {
      const id = String(req.params.id);
      const question = UUID.test(id) ? await getQuestion(db, tenantIdOf(req), id) : null;
      if (!question) return fail(res, 404, "NOT_FOUND", "Soru bulunamadı.");
      try {
        const draft = await draftAnswer(getClient(), question);
        res.json({ success: true, ...draft });
      } catch (err) {
        // The AI failing must not block the seller: fall back to the rule-based draft.
        req.log?.error({ err }, "AI question draft failed");
        res.json({ success: true, ...(await draftAnswer(null, question)) });
      }
    } catch (err) {
      next(err);
    }
  });

  router.post("/api/questions/:id/answer", writeLimiter, validate(answerBody), async (req, res, next) => {
    try {
      const id = String(req.params.id);
      if (!UUID.test(id)) return fail(res, 404, "NOT_FOUND", ANSWER_ERRORS.NOT_FOUND[1]);
      const { answer } = req.body as z.infer<typeof answerBody>;
      const out = await submitAnswer(
        db,
        { tenantId: tenantIdOf(req), userId: req.auth?.userId ?? null },
        id,
        answer,
        resolve,
      );
      if ("reason" in out) {
        const [status, message] = ANSWER_ERRORS[out.reason];
        return fail(res, status, out.reason, out.message ?? message);
      }
      await recordAudit(db, req, {
        action: "question.answer.submit",
        targetType: "question",
        targetId: id,
        summary: `yanıt onay kuyruğunda: ${out.outcome}`,
      });
      res.status(202).json({ success: true, outcome: out.outcome, action: out.action });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
