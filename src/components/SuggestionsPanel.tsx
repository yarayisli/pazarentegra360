import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, Lightbulb, RefreshCw, Sparkles } from "lucide-react";
import { getSuggestions, type Suggestion, type SuggestionTarget } from "../api/suggestions";
import { ApiError } from "../api/client";

// Today's suggestions computed by the server from the store's own data. Works without an AI key;
// the Gemini summary is optional and only uses the same facts.

const TONE: Record<Suggestion["severity"], string> = {
  high: "border-red-200 bg-red-50 text-red-900",
  medium: "border-amber-200 bg-amber-50 text-amber-900",
  low: "border-slate-200 bg-slate-50 text-slate-800",
};

const TARGET_LABEL: Record<SuggestionTarget, string> = {
  orders: "Siparişlere git",
  inventory: "Stoğa git",
  questions: "Sorulara git",
  approvals: "Onaylara git",
  saas: "Bağlantılara git",
};

export const SuggestionsPanel: React.FC<{ onOpen: (target: SuggestionTarget) => void }> = ({ onOpen }) => {
  const [suggestions, setSuggestions] = useState<Suggestion[] | null>(null);
  const [summary, setSummary] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async (withSummary: boolean) => {
    setLoading(true);
    setError(null);
    try {
      const res = await getSuggestions(withSummary);
      setSuggestions(res.suggestions);
      if (withSummary) {
        setSummary(res.summary ?? "Yapay zeka özeti şu an hazırlanamadı; öneriler aşağıda.");
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Öneriler yüklenemedi.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(false);
  }, [load]);

  return (
    <section className="mb-6 bg-white rounded-2xl border border-slate-200 p-5 shadow-sm" aria-label="Günün önerileri">
      <div className="flex items-center justify-between gap-3 mb-3">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <Lightbulb className="w-4 h-4 text-amber-500" /> Günün önerileri
        </h2>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void load(true)}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white text-xs font-bold flex items-center gap-1.5"
          >
            <Sparkles className="w-3.5 h-3.5" /> Yapay zeka özeti
          </button>
          <button
            type="button"
            onClick={() => void load(false)}
            disabled={loading}
            aria-label="Önerileri yenile"
            className="p-1.5 rounded-lg border border-slate-200 text-slate-500 hover:bg-slate-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && (
        <p className="text-xs text-red-700 flex items-center gap-1.5">
          <AlertTriangle className="w-3.5 h-3.5" /> {error}
        </p>
      )}
      {summary && (
        <p className="mb-3 text-xs text-indigo-900 bg-indigo-50 border border-indigo-100 rounded-lg p-3 whitespace-pre-line">
          {summary}
        </p>
      )}
      {suggestions && suggestions.length === 0 && (
        <p className="text-xs text-slate-500">Şu an acil bir iş görünmüyor.</p>
      )}
      {suggestions && suggestions.length > 0 && (
        <ul className="space-y-2">
          {suggestions.map((s) => (
            <li key={s.kind} className={`rounded-xl border p-3 text-xs ${TONE[s.severity]}`}>
              <div className="flex items-start justify-between gap-3">
                <div>
                  <p className="font-bold">{s.title}</p>
                  <p className="mt-0.5 opacity-80">{s.detail}</p>
                  {s.items.length > 0 && <p className="mt-1 opacity-70">{s.items.join(" · ")}</p>}
                </div>
                <button
                  type="button"
                  onClick={() => onOpen(s.target)}
                  className="shrink-0 px-2.5 py-1 rounded-lg bg-white/70 border border-current/20 font-semibold hover:bg-white"
                >
                  {TARGET_LABEL[s.target]}
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};
