import React, { useCallback, useEffect, useState } from "react";
import { CheckCircle2, ExternalLink, Plug } from "lucide-react";
import { listAccounts, saveAccount, testAccount, type AccountView } from "../api/marketplaceAccounts";
import { listPlatforms, supportLabels, type PlatformInfo } from "../api/platforms";
import { errorMessageOf } from "./common/apiErrors";

// Every platform the server knows, drawn from GET /api/platforms (ADR 0022). A new platform shows
// up here without a code change: its fields, what it supports and where the seller gets the keys.

type Values = Record<string, string | boolean>;

export const PlatformConnectionsPanel: React.FC = () => {
  const [platforms, setPlatforms] = useState<PlatformInfo[] | null>(null);
  const [accounts, setAccounts] = useState<AccountView[]>([]);
  const [open, setOpen] = useState<string | null>(null);
  const [values, setValues] = useState<Values>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [p, a] = await Promise.all([listPlatforms(), listAccounts()]);
      setPlatforms(p);
      setAccounts(a);
    } catch (err) {
      setLoadError(errorMessageOf(err));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const accountOf = (code: string) => accounts.find((a) => a.marketplace === code);

  const start = (p: PlatformInfo) => {
    setMessage(null);
    setOpen(open === p.code ? null : p.code);
    setValues({ ...(accountOf(p.code)?.config ?? {}) });
  };

  const connect = async (p: PlatformInfo) => {
    setBusy(true);
    setMessage(null);
    try {
      const saved = await saveAccount(accountOf(p.code)?.id, p.code, values);
      const res = await testAccount(saved.id);
      setMessage({ ok: true, text: res.message });
      await load();
    } catch (err) {
      setMessage({ ok: false, text: errorMessageOf(err) });
      await load();
    } finally {
      setBusy(false);
    }
  };

  if (loadError) return <p className="text-sm text-rose-600">{loadError}</p>;
  if (!platforms) return <p className="text-sm text-slate-500">Platformlar yükleniyor…</p>;

  return (
    <section
      className="bg-white rounded-xl border border-slate-200 shadow-sm p-5 space-y-3"
      aria-label="Bütün platformlar"
    >
      <div className="flex items-center gap-2">
        <Plug className="w-4 h-4 text-amber-600" />
        <h3 className="font-bold text-slate-900">Bütün platformlar</h3>
      </div>
      <p className="text-xs text-slate-500">
        Bağladığınız her platformun ürünleri, stokları ve siparişleri tek panelde toplanır. Desteklenmeyen işler için o
        platformun kendi paneli gerekir.
      </p>
      <ul className="divide-y divide-slate-100">
        {platforms.map((p) => {
          const account = accountOf(p.code);
          const connected = account?.status === "CONNECTED";
          return (
            <li key={p.code} className="py-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-semibold text-sm text-slate-900 flex items-center gap-2">
                    {p.name}
                    {p.kind === "store" && <span className="text-[10px] text-slate-500">kendi mağazanız</span>}
                    {connected && (
                      <span className="inline-flex items-center gap-1 text-[11px] text-emerald-700">
                        <CheckCircle2 className="w-3 h-3" /> Bağlı
                      </span>
                    )}
                  </p>
                  <p className="text-xs text-slate-500 mt-0.5">{supportLabels(p).join(" · ")}</p>
                </div>
                <button
                  type="button"
                  onClick={() => start(p)}
                  className="shrink-0 text-xs font-semibold px-3 py-1.5 rounded-lg border border-slate-300 hover:bg-slate-50"
                >
                  {account ? "Düzenle" : "Bağla"}
                </button>
              </div>
              {open === p.code && (
                <form
                  className="mt-3 space-y-2 bg-slate-50 rounded-lg p-3"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void connect(p);
                  }}
                >
                  <p className="text-xs text-slate-600">{p.access}</p>
                  {p.fields.map((f) =>
                    f.type === "boolean" ? (
                      <label key={f.key} className="flex items-center gap-2 text-xs text-slate-700">
                        <input
                          type="checkbox"
                          checked={values[f.key] === true}
                          onChange={(e) => setValues({ ...values, [f.key]: e.target.checked })}
                        />
                        {f.label}
                      </label>
                    ) : (
                      <label key={f.key} className="block text-xs text-slate-700">
                        {f.label}
                        {f.required ? " *" : ""}
                        <input
                          type={f.secret ? "password" : "text"}
                          autoComplete="off"
                          className="mt-1 w-full border border-slate-300 rounded-md px-2 py-1.5 text-sm"
                          value={typeof values[f.key] === "string" ? (values[f.key] as string) : ""}
                          onChange={(e) => setValues({ ...values, [f.key]: e.target.value })}
                        />
                        {f.help && <span className="text-[11px] text-slate-500">{f.help}</span>}
                      </label>
                    ),
                  )}
                  <div className="flex items-center gap-3 pt-1">
                    <button
                      type="submit"
                      disabled={busy}
                      className="text-xs font-semibold px-3 py-1.5 rounded-lg bg-slate-900 text-white disabled:opacity-50"
                    >
                      {busy ? "Deneniyor…" : "Kaydet ve bağlantıyı dene"}
                    </button>
                    {p.docsUrl && (
                      <a
                        href={p.docsUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-xs text-slate-600"
                      >
                        Resmi belge <ExternalLink className="w-3 h-3" />
                      </a>
                    )}
                  </div>
                  {message && (
                    <p role="status" className={`text-xs ${message.ok ? "text-emerald-700" : "text-rose-600"}`}>
                      {message.text}
                    </p>
                  )}
                  <p className="text-[11px] text-slate-500">{p.deductions.note}</p>
                </form>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
};
