import React, { useCallback, useEffect, useState } from "react";
import { AlertTriangle, RefreshCw, ShieldCheck } from "lucide-react";
import { ApiError } from "../api/client";
import {
  getDeductionAudit,
  saveDeductionExpectation,
  type DeductionAudit,
  type DeductionExpectation,
} from "../api/orderOperations";

// Live mode, read only: commission and cargo deductions per order, compared with what the seller
// agreed with each marketplace (ADR 0021). Nothing here writes to a marketplace.

const MARKETPLACE_NAME: Record<string, string> = { trendyol: "Trendyol", n11: "n11", hepsiburada: "Hepsiburada" };
const EDITABLE = ["trendyol", "n11"] as const;

const tl = (n: number | null | undefined) =>
  n === null || n === undefined
    ? "—"
    : `${n.toLocaleString("tr-TR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} TL`;

type Draft = { commissionRate: string; cargoFee: string; tolerance: string };

const toDraft = (e?: DeductionExpectation): Draft => ({
  commissionRate: e?.commissionRate === null || e?.commissionRate === undefined ? "" : String(e.commissionRate),
  cargoFee: e?.cargoFee === null || e?.cargoFee === undefined ? "" : String(e.cargoFee),
  tolerance: String(e?.tolerance ?? 1),
});

const parse = (v: string) => (v.trim() === "" ? null : Number(v.replace(",", ".")));

export const DeductionAuditView: React.FC = () => {
  const [audit, setAudit] = useState<DeductionAudit | null>(null);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const res = await getDeductionAudit();
      setAudit(res);
      setDrafts(
        Object.fromEntries(EDITABLE.map((m) => [m, toDraft(res.expectations.find((e) => e.marketplace === m))])),
      );
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "Kesintiler yüklenemedi.");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async (marketplace: string) => {
    const d = drafts[marketplace];
    const values = [parse(d.commissionRate), parse(d.cargoFee), parse(d.tolerance)];
    if (values.some((v) => v !== null && Number.isNaN(v))) {
      setSaved("Lütfen sayı girin.");
      return;
    }
    try {
      await saveDeductionExpectation({
        marketplace,
        commissionRate: values[0],
        cargoFee: values[1],
        tolerance: values[2] ?? 1,
      });
      setSaved(`${MARKETPLACE_NAME[marketplace]} beklentileri kaydedildi.`);
      await load();
    } catch (err) {
      setSaved(err instanceof ApiError ? err.message : "Kaydedilemedi.");
    }
  };

  const flagged = audit?.orders.filter((o) => o.flags.length > 0) ?? [];

  return (
    <section className="space-y-5" aria-label="Kesinti denetimi">
      <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
        <div className="flex items-center justify-between mb-2">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-600" /> Kesinti denetimi
          </h2>
          <button
            type="button"
            onClick={() => void load()}
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-bold flex items-center gap-1.5"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Yenile
          </button>
        </div>
        <p className="text-xs text-slate-500">
          Pazaryerlerinin kestiği komisyon ve kargo bedelleri, sizin girdiğiniz oranlarla karşılaştırılır. Bu ekran
          yalnızca okur; pazaryerine hiçbir şey göndermez.
        </p>
        {error && <p className="text-xs text-red-700 mt-2">{error}</p>}
        {audit && (
          <ul className="mt-3 space-y-1 text-xs text-slate-700">
            {Object.entries(audit.coverage).map(([m, c]) => (
              <li key={m}>
                <span className="font-bold">{MARKETPLACE_NAME[m] ?? m}:</span> {c.note}
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
        <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wide mb-3">Anlaştığınız oranlar</h3>
        <div className="grid sm:grid-cols-2 gap-4">
          {EDITABLE.map((m) => {
            const d = drafts[m] ?? toDraft();
            const set = (k: keyof Draft) => (e: React.ChangeEvent<HTMLInputElement>) =>
              setDrafts((all) => ({ ...all, [m]: { ...d, [k]: e.target.value } }));
            return (
              <form
                key={m}
                className="rounded-xl border border-slate-200 p-3 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save(m);
                }}
              >
                <p className="text-xs font-bold">{MARKETPLACE_NAME[m]}</p>
                <label className="block text-xs">
                  Komisyon oranı (%)
                  <input
                    value={d.commissionRate}
                    onChange={set("commissionRate")}
                    inputMode="decimal"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1"
                  />
                </label>
                {m === "trendyol" && (
                  <label className="block text-xs">
                    Paket başına kargo bedeli (TL)
                    <input
                      value={d.cargoFee}
                      onChange={set("cargoFee")}
                      inputMode="decimal"
                      className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1"
                    />
                  </label>
                )}
                <label className="block text-xs">
                  Tolerans (TL)
                  <input
                    value={d.tolerance}
                    onChange={set("tolerance")}
                    inputMode="decimal"
                    className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1"
                  />
                </label>
                <button
                  type="submit"
                  className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold"
                >
                  Kaydet
                </button>
              </form>
            );
          })}
        </div>
        {saved && (
          <p role="status" className="text-xs text-slate-700 mt-2">
            {saved}
          </p>
        )}
      </div>

      {audit && (
        <div className="bg-white rounded-2xl border border-slate-200 p-5 shadow-sm">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mb-4 text-xs">
            <div>
              <p className="text-slate-500">Kontrol edilen sipariş</p>
              <p className="text-lg font-bold">{audit.summary.ordersChecked}</p>
            </div>
            <div>
              <p className="text-slate-500">Uyarı olan sipariş</p>
              <p className="text-lg font-bold text-red-700">{audit.summary.flaggedOrders}</p>
            </div>
            <div>
              <p className="text-slate-500">Kesilen komisyon</p>
              <p className="text-lg font-bold">{tl(audit.summary.commission)}</p>
            </div>
            <div>
              <p className="text-slate-500">Açıklanmayan kesinti</p>
              <p className="text-lg font-bold">{tl(audit.summary.unexplained)}</p>
            </div>
          </div>

          <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wide mb-2">
            Dikkat edilmesi gereken siparişler
          </h3>
          {flagged.length === 0 && <p className="text-sm text-slate-600">Beklentinizin dışında bir kesinti yok.</p>}
          <ul className="space-y-2">
            {flagged.map((o) => (
              <li key={`${o.marketplace}:${o.orderNumber}`} className="rounded-xl border border-slate-200 p-3">
                <p className="text-sm font-bold">
                  {MARKETPLACE_NAME[o.marketplace] ?? o.marketplace} · Sipariş {o.orderNumber}
                  {o.estimated && (
                    <span className="ml-2 text-[11px] font-normal text-slate-500">(oranlardan tahmin)</span>
                  )}
                </p>
                <p className="text-xs text-slate-600">
                  Satış {tl(o.sale)} · Komisyon {tl(o.commission)} (beklenen {tl(o.expectedCommission)}) · Kargo{" "}
                  {tl(o.cargo)} (anlaşılan {tl(o.expectedCargo)})
                </p>
                <ul className="mt-1 space-y-0.5">
                  {o.flags.map((f) => (
                    <li
                      key={f.code}
                      className={`text-xs flex items-start gap-1 ${f.level === "alert" ? "text-red-700" : "text-amber-700"}`}
                    >
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> {f.message}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>

          <h3 className="text-xs font-bold text-slate-900 uppercase tracking-wide mt-5 mb-2">Pazaryeri faturaları</h3>
          {audit.deductions.length === 0 && (
            <p className="text-sm text-slate-600">Son 30 günde kesinti faturası yok.</p>
          )}
          <ul className="space-y-1">
            {audit.deductions.map((d) => (
              <li
                key={`${d.marketplace}:${d.id}`}
                className="text-xs flex flex-wrap justify-between gap-2 border-b border-slate-100 py-1"
              >
                <span>
                  {MARKETPLACE_NAME[d.marketplace] ?? d.marketplace} · {d.type}
                  {d.description ? ` (${d.description})` : ""}
                </span>
                <span className={d.flag ? "text-red-700 font-bold" : ""}>{tl(Math.abs(d.amount))}</span>
                {d.flag && <span className="w-full text-red-700">{d.flag.message}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
};
