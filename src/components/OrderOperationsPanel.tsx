import React, { useEffect, useState } from "react";
import { CheckCircle2, FileText, PackageCheck, Truck, XCircle } from "lucide-react";
import { ApiError } from "../api/client";
import {
  describeQueued,
  getOrderOperations,
  submitOrderOperation,
  type CancelReason,
  type OrderOperationBody,
  type OrderOperationsInfo,
} from "../api/orderOperations";
import type { ShipmentPackage } from "../types";

// Live mode: the order operations the marketplace's API allows (ADR 0021). Invoice links and
// cancellations go to Onay Kuyruğu first; nothing here bypasses the safety brake.

const MARKETPLACE_NAME: Record<string, string> = { trendyol: "Trendyol", n11: "n11", hepsiburada: "Hepsiburada" };

let infoPromise: Promise<OrderOperationsInfo> | null = null;
const loadInfo = () =>
  (infoPromise ??= getOrderOperations().catch((err) => ((infoPromise = null), Promise.reject(err))));

/** Test hook: forget the cached operation list. */
export const resetOrderOperationsCache = () => {
  infoPromise = null;
};

export const OrderOperationsPanel: React.FC<{ pkg: ShipmentPackage; onChanged: () => void }> = ({ pkg, onChanged }) => {
  const [info, setInfo] = useState<OrderOperationsInfo | null>(null);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [invoiceNumber, setInvoiceNumber] = useState(pkg.invoiceNumber ?? "");
  const [invoiceUrl, setInvoiceUrl] = useState("");
  const [cargo, setCargo] = useState("");
  const [reason, setReason] = useState<CancelReason>("OUT_OF_STOCK");
  const [cancelLines, setCancelLines] = useState<string[]>([]);

  useEffect(() => {
    loadInfo()
      .then(setInfo)
      .catch(() => setMessage({ ok: false, text: "Sipariş işlemleri yüklenemedi." }));
  }, []);

  if (!pkg.liveId) return null;
  const name = MARKETPLACE_NAME[pkg.marketplace] ?? pkg.marketplace;
  const ops = info?.operations[pkg.marketplace] ?? [];
  const status = pkg.packageStatus;

  const run = async (body: OrderOperationBody) => {
    setBusy(true);
    setMessage(null);
    try {
      const res = await submitOrderOperation(pkg.liveId!, body);
      setMessage({ ok: res.outcome !== "FAILED", text: describeQueued(res) });
      if (res.outcome === "EXECUTED") onChanged();
    } catch (err) {
      setMessage({ ok: false, text: err instanceof ApiError ? err.message : "İşlem gönderilemedi." });
    } finally {
      setBusy(false);
    }
  };

  const button = "px-3 py-2 rounded-lg text-xs font-bold disabled:opacity-50 flex items-center gap-1.5 justify-center";

  return (
    <section
      className="rounded-xl border border-indigo-200 bg-indigo-50/50 p-4 space-y-3"
      aria-label="Sipariş işlemleri"
    >
      <h3 className="text-xs font-bold text-indigo-900 uppercase tracking-wide">{name} sipariş işlemleri</h3>
      {info && ops.length === 0 && (
        <p className="text-xs text-slate-700">
          {name} için sipariş işlemleri henüz API'de açık değil. Kargo, fatura ve iptal işlemlerini {name} panelinden
          yapmanız gerekiyor.
        </p>
      )}

      {ops.includes("PICKING") && status === "Created" && (
        <button
          type="button"
          disabled={busy}
          onClick={() => void run({ type: "PICKING" })}
          className={`${button} bg-blue-600 hover:bg-blue-700 text-white`}
        >
          <PackageCheck className="w-4 h-4" /> Hazırlanıyor olarak bildir
        </button>
      )}

      {ops.includes("INVOICED") && status === "Picking" && (
        <div className="flex gap-2 items-end">
          <label className="flex-1 text-xs text-slate-700">
            Fatura numarası (isteğe bağlı)
            <input
              value={invoiceNumber}
              onChange={(e) => setInvoiceNumber(e.target.value)}
              placeholder="ABC2026000000001"
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-xs"
            />
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => void run({ type: "INVOICED", invoiceNumber: invoiceNumber.trim() || undefined })}
            className={`${button} bg-purple-600 hover:bg-purple-700 text-white`}
          >
            <CheckCircle2 className="w-4 h-4" /> Faturalandı olarak bildir
          </button>
        </div>
      )}

      {ops.includes("INVOICE_LINK") && (
        <div className="space-y-1">
          {pkg.invoiceLink && <p className="text-xs text-emerald-700">Gönderilen fatura: {pkg.invoiceLink}</p>}
          <div className="flex gap-2 items-end">
            <label className="flex-1 text-xs text-slate-700">
              Fatura linki (https)
              <input
                value={invoiceUrl}
                onChange={(e) => setInvoiceUrl(e.target.value)}
                placeholder="https://.../fatura.pdf"
                className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-xs"
              />
            </label>
            <button
              type="button"
              disabled={busy || !invoiceUrl.trim()}
              onClick={() =>
                void run({
                  type: "INVOICE_LINK",
                  url: invoiceUrl.trim(),
                  invoiceNumber: invoiceNumber.trim() || undefined,
                })
              }
              className={`${button} bg-slate-800 hover:bg-slate-900 text-white`}
            >
              <FileText className="w-4 h-4" /> Faturayı onaya gönder
            </button>
          </div>
          <p className="text-[11px] text-slate-500">Fatura müşteriye ulaşacağı için önce Onay Kuyruğu'na düşer.</p>
        </div>
      )}

      {ops.includes("CARGO_PROVIDER") && ["Created", "Picking", "Invoiced"].includes(status) && (
        <div className="flex gap-2 items-end">
          <label className="flex-1 text-xs text-slate-700">
            Kargo firması (şu an: {pkg.cargoProviderName || "bilinmiyor"})
            <select
              value={cargo}
              onChange={(e) => setCargo(e.target.value)}
              className="mt-1 w-full rounded-lg border border-slate-300 px-2 py-1.5 text-xs bg-white"
            >
              <option value="">Seçin</option>
              {(info?.cargoProviders[pkg.marketplace] ?? []).map((c) => (
                <option key={c.code} value={c.code}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <button
            type="button"
            disabled={busy || !cargo}
            onClick={() => void run({ type: "CARGO_PROVIDER", cargoProvider: cargo })}
            className={`${button} bg-cyan-700 hover:bg-cyan-800 text-white`}
          >
            <Truck className="w-4 h-4" /> Kargo firmasını değiştir
          </button>
        </div>
      )}

      {ops.includes("CANCEL_LINES") && ["Created", "Picking", "Invoiced"].includes(status) && (
        <fieldset className="space-y-1">
          <legend className="text-xs text-slate-700">Tedarik edilemeyen ürünleri iptal et</legend>
          {pkg.lines.map((l) =>
            l.marketplaceLineId ? (
              <label key={l.id} className="flex items-center gap-2 text-xs">
                <input
                  type="checkbox"
                  checked={cancelLines.includes(l.marketplaceLineId)}
                  onChange={(e) =>
                    setCancelLines((prev) =>
                      e.target.checked
                        ? [...prev, l.marketplaceLineId!]
                        : prev.filter((x) => x !== l.marketplaceLineId),
                    )
                  }
                />
                {l.productName} × {l.quantity}
              </label>
            ) : null,
          )}
          <div className="flex gap-2 items-end">
            <select
              aria-label="İptal nedeni"
              value={reason}
              onChange={(e) => setReason(e.target.value as CancelReason)}
              className="flex-1 rounded-lg border border-slate-300 px-2 py-1.5 text-xs bg-white"
            >
              {(info?.cancelReasons ?? []).map((r) => (
                <option key={r.code} value={r.code}>
                  {r.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={busy || cancelLines.length === 0}
              onClick={() => void run({ type: "CANCEL_LINES", lineIds: cancelLines, reason })}
              className={`${button} bg-red-600 hover:bg-red-700 text-white`}
            >
              <XCircle className="w-4 h-4" /> İptali onaya gönder
            </button>
          </div>
        </fieldset>
      )}

      {message && (
        <p role="status" className={`text-xs font-medium ${message.ok ? "text-emerald-700" : "text-red-700"}`}>
          {message.text}
        </p>
      )}
    </section>
  );
};
