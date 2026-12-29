// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EMPTY_CREDENTIALS, clearLegacyCredentials } from "../credentials";
import { ApiSettingsAndSaasView } from "./ApiSettingsAndSaasView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

describe("ApiSettingsAndSaasView", () => {
  it("saves credentials through the API and never writes them to localStorage", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit = {}) => {
        calls.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
        if (init.method === "POST") {
          const config = JSON.parse(init.body as string).config;
          return json(
            {
              success: true,
              account: {
                id: "a1",
                marketplace: "trendyol",
                storeName: "x",
                status: "DISCONNECTED",
                config: { ...config, apiSecret: "••••9876" },
              },
            },
            201,
          );
        }
        return json({ success: true, accounts: [] });
      }),
    );
    const onUpdate = vi.fn();
    const creds = {
      ...EMPTY_CREDENTIALS,
      trendyol: { ...EMPTY_CREDENTIALS.trendyol, supplierId: "149208", apiKey: "key", apiSecret: "sec9876" },
    };
    render(<ApiSettingsAndSaasView credentials={creds} onUpdateCredentials={onUpdate} />);

    fireEvent.click(screen.getByText("Tüm Bağlantıları Kaydet"));
    await screen.findByText(/şifreli olarak kaydedildi/);

    // The platform list (ADR 0022) reads the platforms and accounts on mount; saving adds exactly these.
    const all = calls.map((c) => `${c.method} ${c.url}`);
    expect(all.slice(0, 2).sort()).toEqual(["GET /api/marketplace-accounts", "GET /api/platforms"]);
    expect(all.slice(2)).toEqual(["GET /api/marketplace-accounts", "POST /api/marketplace-accounts"]);
    expect(onUpdate.mock.calls[0][0].trendyol.apiSecret).toBe("••••9876");
    expect(localStorage.length).toBe(0);
  });

  it("verifies the connection and marks Trendyol connected", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit = {}) => {
        if (url.endsWith("/test")) return json({ success: true, status: "CONNECTED", message: "Bağlantı tamam" });
        if (init.method === "PUT")
          return json({
            success: true,
            account: {
              id: "a1",
              marketplace: "trendyol",
              storeName: "x",
              status: "DISCONNECTED",
              config: { supplierId: "1" },
            },
          });
        return json({
          success: true,
          accounts: [{ id: "a1", marketplace: "trendyol", storeName: "x", status: "DISCONNECTED", config: {} }],
        });
      }),
    );
    const onUpdate = vi.fn();
    const creds = { ...EMPTY_CREDENTIALS, trendyol: { ...EMPTY_CREDENTIALS.trendyol, supplierId: "1" } };
    render(<ApiSettingsAndSaasView credentials={creds} onUpdateCredentials={onUpdate} />);

    fireEvent.click(screen.getByText("API Bağlantısını Doğrula"));
    await screen.findByText("Bağlantı tamam");
    expect(onUpdate.mock.calls.at(-1)?.[0].trendyol.isConnected).toBe(true);
  });

  it("shows the server error when saving fails or nothing is filled in", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json({ success: false, error: { code: "CONFIG_MISSING", message: "Anahtar yok" } }, 503)),
    );
    render(<ApiSettingsAndSaasView credentials={EMPTY_CREDENTIALS} onUpdateCredentials={vi.fn()} />);
    fireEvent.click(screen.getByText("Tüm Bağlantıları Kaydet"));
    await screen.findByText("Anahtar yok");

    vi.stubGlobal(
      "fetch",
      vi.fn(() => json({ success: true, accounts: [] })),
    );
    fireEvent.click(screen.getByText("API Bağlantısını Doğrula"));
    await waitFor(() => expect(screen.getByText(/Önce Satıcı ID/)).toBeTruthy());
  });

  it("tests n11 from its own box and shows a rejected connection there", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init: RequestInit = {}) => {
        calls.push(`${init.method ?? "GET"} ${url}`);
        if (url.endsWith("/test")) {
          return json(
            {
              success: false,
              error: { code: "CONNECTION_FAILED", message: "Pazaryeri kimlik bilgilerini reddetti (401)." },
            },
            502,
          );
        }
        if (init.method === "POST") {
          return json(
            {
              success: true,
              account: { id: "n1", marketplace: "n11", storeName: "", status: "DISCONNECTED", config: {} },
            },
            201,
          );
        }
        return json({ success: true, accounts: [] });
      }),
    );
    const onUpdate = vi.fn();
    const creds = { ...EMPTY_CREDENTIALS, n11: { ...EMPTY_CREDENTIALS.n11, appKey: "k", appSecret: "s" } };
    render(<ApiSettingsAndSaasView credentials={creds} onUpdateCredentials={onUpdate} />);
    const [hbButton, n11Button] = screen.getAllByText("Kaydet ve Bağlantıyı Test Et");
    fireEvent.click(n11Button);
    await screen.findByText(/reddetti \(401\)/);
    expect(calls).toContain("POST /api/marketplace-accounts/n1/test");
    expect(onUpdate.mock.calls.at(-1)?.[0].n11.isConnected).toBe(false);

    fireEvent.click(hbButton);
    await screen.findByText(/Önce Merchant ID/);
  });
});

describe("clearLegacyCredentials", () => {
  it("removes the old plaintext credentials entry", () => {
    const legacy = ["pe360", "creds"].join("_");
    localStorage.setItem(legacy, '{"trendyol":{"apiKey":"x"}}');
    clearLegacyCredentials();
    expect(localStorage.getItem(legacy)).toBeNull();
  });
});
