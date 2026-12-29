import React, { useCallback, useEffect, useState } from "react";
import { RefreshCw, RotateCcw } from "lucide-react";
import { ApiError } from "../api/client";
import { approveClaim, describeQueued, listClaims, type ApiClaim, type ClaimStatus } from "../api/orderOperations";

// Live mode: returns read from Trendyol and n11 (ADR 0021). Approving refunds the customer, so it
// always goes to Onay Kuyruğu first; the seller chooses whether the items go back into stock.

const STATUS_LABEL: Record<ClaimStatus, string> = {
  WAITING: "Onayınızı bekliyor",
  ACCEPTED: "Onaylandı",
  REJECTED: "Reddedildi",
  CANCELLED: "İptal edildi",
  OTHER: "Diğer",
};

const MARKETPLACE_NAME: Record<string, string> = { trendyol: "Trendyol", n11: "n11", hepsiburada: "Hepsiburada" };

export const LiveReturnsView: React.FC = () => {
  const [claims, setClaims] = useState<ApiClaim[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [restock, setRestock] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    setError(null);
    try {
      setClaims(await listClaims());
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "İadeler yüklenemedi.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const approve = async (c: ApiClaim) => {
    try {
      const res = await approveClaim(c.id, restock[c.id] ?? true);
      setNotes((n) => ({ ...n, [c.id]: describeQueued(res) }));
      await load();
    } catch (err) {
      setNotes((n) => ({ ...n, [c.id]: err instanceof ApiError ? err.message : "İade onayı gönderilemedi." }));
    }
  };

  return (
    <section className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm" aria-label="İadeler">
      <div className="flex items-center justify-between mb-3">
        <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
          <RotateCcw className="w-4 h-4 text-indigo-600" /> İadeler
        </h2>
        <button
          type="button"
          onClick={() => void load()}
          className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-bold flex items-center gap-1.5"
        >
          <RefreshCw className="w-3.5 h-3.5" /> Yenile
        </button>
      </div>
      <p className="text-xs text-slate-500 mb-4">
        Trendyol ve n11 iadeleri senkronla gelir. Hepsiburada iadeleri için henüz Hepsiburada panelini kullanmanız
        gerekiyor.
      </p>
      {error && <p className="text-xs text-red-700">{error}</p>}
      {claims && claims.length === 0 && <p className="text-sm text-slate-600">Son iki haftada iade yok.</p>}
      <ul className="space-y-3">
        {(claims ?? []).map((c) => (
          <li key={c.id} className="rounded-xl border border-slate-200 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-bold text-slate-900">
                {MARKETPLACE_NAME[c.marketplace] ?? c.marketplace} · Sipariş {c.orderNumber}
              </p>
              <span className="text-xs font-bold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700">
                {c.awaitingApproval ? "Onay kuyruğunda" : STATUS_LABEL[c.status]}
              </span>
            </div>
            {c.reason && <p className="text-xs text-slate-600 mt-1">Neden: {c.reason}</p>}
            <ul className="text-xs text-slate-700 mt-2 list-disc pl-5">
              {c.lines.map((l, i) => (
                <li key={`${l.lineId}-${i}`}>
                  {l.productName} × {l.quantity}
                </li>
              ))}
            </ul>
            {c.restocked && <p className="text-xs text-emerald-700 mt-2">Ürünler stoğa geri eklendi.</p>}
            {c.status === "WAITING" && !c.awaitingApproval && (
              <div className="flex flex-wrap items-center gap-3 mt-3">
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={restock[c.id] ?? true}
                    onChange={(e) => setRestock((r) => ({ ...r, [c.id]: e.target.checked }))}
                  />
                  Ürünleri stoğa geri ekle
                </label>
                <button
                  type="button"
                  onClick={() => void approve(c)}
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold"
                >
                  İadeyi onaya gönder
                </button>
              </div>
            )}
            {notes[c.id] && (
              <p role="status" className="text-xs text-slate-700 mt-2">
                {notes[c.id]}
              </p>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};
