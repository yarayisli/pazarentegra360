// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PlatformConnectionsPanel } from "./PlatformConnectionsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const idefix = {
  code: "idefix",
  name: "idefix",
  kind: "marketplace",
  fields: [
    { key: "vendorId", label: "Satıcı ID (vendorId)", type: "text", required: true },
    { key: "apiKey", label: "API Key", type: "text", secret: true, required: true },
  ],
  connectable: true,
  supports: {
    products: true,
    orders: true,
    stockPriceWrite: true,
    questions: true,
    answers: true,
    claims: true,
    claimApproval: true,
    settlements: false,
  },
  orderOperations: [{ type: "PICKING", label: "Hazırlanıyor bildirimi" }],
  deductions: { level: "RATES_ONLY", note: "Komisyon oranı karşılaştırılıyor." },
  access: "idefix satıcı paneli > Entegrasyon Bilgileri.",
  docsUrl: "https://developer.idefix.com",
};

describe("PlatformConnectionsPanel", () => {
  it("draws a platform from the server list and connects it with its own fields", async () => {
    const calls: { url: string; method: string; body?: string }[] = [];
    let connected = false;
    vi.stubGlobal("fetch", (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? "GET", body: init.body as string | undefined });
      if (url === "/api/platforms") return json({ success: true, platforms: [idefix] });
      if (url === "/api/marketplace-accounts" && (init.method ?? "GET") === "GET") {
        return json({
          success: true,
          accounts: connected
            ? [{ id: "a1", marketplace: "idefix", storeName: "idefix", status: "CONNECTED", config: {} }]
            : [],
        });
      }
      if (url === "/api/marketplace-accounts") {
        return json(
          {
            success: true,
            account: { id: "a1", marketplace: "idefix", storeName: "idefix", status: "DISCONNECTED", config: {} },
          },
          201,
        );
      }
      if (url === "/api/marketplace-accounts/a1/test") {
        connected = true;
        return json({
          success: true,
          status: "CONNECTED",
          message: "idefix bağlantısı başarılı: API isteği yanıt verdi.",
        });
      }
      return json({ success: false, error: { code: "NOT_FOUND", message: "yok" } }, 404);
    });
    render(<PlatformConnectionsPanel />);
    expect(await screen.findByText(/Ürün, stok ve fiyat · Siparişler · Hazırlanıyor bildirimi/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Bağla" }));
    expect(screen.getByText("idefix satıcı paneli > Entegrasyon Bilgileri.")).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Satıcı ID/), { target: { value: "4242" } });
    const key = screen.getByLabelText(/API Key/) as HTMLInputElement;
    expect(key.type).toBe("password");
    fireEvent.change(key, { target: { value: "k" } });
    fireEvent.click(screen.getByRole("button", { name: /Kaydet ve bağlantıyı dene/ }));
    expect(await screen.findByRole("status")).toHaveProperty(
      "textContent",
      "idefix bağlantısı başarılı: API isteği yanıt verdi.",
    );
    const post = calls.find((c) => c.url === "/api/marketplace-accounts" && c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({ marketplace: "idefix", config: { vendorId: "4242", apiKey: "k" } });
    await waitFor(() => expect(screen.getByText("Bağlı")).toBeTruthy());
  });

  it("shows the server's error when the list cannot be read", async () => {
    vi.stubGlobal("fetch", () => json({ success: false, error: { code: "INTERNAL", message: "Sunucu hatası." } }, 500));
    render(<PlatformConnectionsPanel />);
    expect(await screen.findByText(/hata|Sunucu/i)).toBeTruthy();
  });
});
