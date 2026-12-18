import { apiFetch } from "./client";

// Suggestions computed by the server from the store's own data (ADR 0020).

export type SuggestionTarget = "orders" | "inventory" | "questions" | "approvals" | "saas";

export interface Suggestion {
  kind: string;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
  items: string[];
  target: SuggestionTarget;
}

export interface SuggestionsResponse {
  suggestions: Suggestion[];
  summary: string | null;
  source: "rules" | "gemini";
}

export const getSuggestions = async (withSummary = false) =>
  apiFetch<SuggestionsResponse & { success: true }>("/api/ai/suggestions", {
    query: { summary: withSummary ? "1" : undefined },
  });
