import type { CustomerQuestion, MarketplaceType } from "../types";
import { apiFetch } from "./client";
import type { PendingActionView } from "./pendingActions";

// Customer questions read by the server from Trendyol and n11 (ADR 0020). Answers enter the
// approval queue; nothing reaches the customer until a person approves it.

export interface ApiQuestion {
  id: string;
  marketplace: string;
  externalId: string;
  text: string;
  customerName: string | null;
  status: "WAITING" | "ANSWERED" | "CLOSED";
  answer: string | null;
  askedAt: number;
  answeredAt: number | null;
  pendingActionId: string | null;
  product: {
    id: string | null;
    name: string | null;
    sku: string | null;
    barcode: string | null;
    availableStock: number | null;
    channelPrice: number | null;
  };
}

export interface QuestionDraft {
  answer: string;
  source: "gemini" | "rules";
}

export const listQuestions = async () => (await apiFetch<{ questions: ApiQuestion[] }>("/api/questions")).questions;

export const draftQuestionAnswer = async (id: string) =>
  apiFetch<QuestionDraft & { success: true }>(`/api/questions/${encodeURIComponent(id)}/draft`, { method: "POST" });

export const submitQuestionAnswer = async (id: string, answer: string) =>
  apiFetch<{ outcome: "PENDING" | "EXECUTED" | "FAILED"; action: PendingActionView }>(
    `/api/questions/${encodeURIComponent(id)}/answer`,
    { method: "POST", body: { answer } },
  );

const formatDate = (ms: number) =>
  new Date(ms).toLocaleString("tr-TR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

/** Maps a server question onto the existing screen type. CLOSED shows as REJECTED (no longer answerable). */
export function toCustomerQuestion(q: ApiQuestion): CustomerQuestion {
  return {
    id: q.id,
    marketplace: q.marketplace as MarketplaceType,
    customerName: q.customerName ?? "Müşteri",
    productName: q.product.name ?? "Ürün",
    productBarcode: q.product.barcode ?? "",
    productImageUrl: "",
    question: q.text,
    questionDate: formatDate(q.askedAt),
    status: q.status === "CLOSED" ? "REJECTED" : q.status,
    answer: q.answer ?? undefined,
    answeredAt: q.answeredAt ? formatDate(q.answeredAt) : undefined,
    awaitingApproval: q.status === "WAITING" && q.pendingActionId !== null ? true : undefined,
  };
}
