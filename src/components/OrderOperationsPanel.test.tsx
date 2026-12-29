// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OrderOperationsPanel, resetOrderOperationsCache } from "./OrderOperationsPanel";
import type { ShipmentPackage } from "../types";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetOrderOperationsCache();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const info = {
  success: true,
  operations: {
    trendyol: ["PICKING", "INVOICED", "CARGO_PROVIDER", "INVOICE_LINK", "CANCEL_LINES"],
    n11: ["PICKING", "INVOICE_LINK"],
    hepsiburada: [],
  },
  cargoProviders: { trendyol: [{ code: "ARASMP", name: "Aras Kargo" }] },
  cancelReasons: [{ code: "OUT_OF_STOCK", label: "Stok tükendi" }],
};

const pkg = (overrides: Partial<ShipmentPackage> = {}) =>
  ({
    id: 1001,
    liveId: "11111111-1111-1111-1111-111111111111",
    orderNumber: "ORD-1",
    marketplace: "trendyol",
    packageStatus: "Created",
    cargoProviderName: "Trendyol Express",
    lines: [{ id: "l1", lineId: 1, marketplaceLineId: "10011", productName: "Tişört", quantity: 2 }],
    ...overrides,
  }) as ShipmentPackage;

function mockFetch(outcome: "EXECUTED" | "PENDING" = "EXECUTED") {
  const fetchMock = vi.fn((url: string, init?: RequestInit) =>
    url === "/api/order-operations"
      ? json(info)
      : json({ success: true, outcome, action: { id: "a1", error: null, body: init?.body } }, 202),
  );
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("OrderOperationsPanel", () => {
  it("notifies Picking for a new Trendyol order and refreshes after the marketplace accepts it", async () => {
    const fetchMock = mockFetch("EXECUTED");
    const onChanged = vi.fn();
    render(<OrderOperationsPanel pkg={pkg()} onChanged={onChanged} />);
    fireEvent.click(await screen.findByText("Hazırlanıyor olarak bildir"));
    expect(await screen.findByText("Pazaryerine gönderildi.")).toBeTruthy();
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe("/api/orders/11111111-1111-1111-1111-111111111111/operations");
    expect(JSON.parse(String(init?.body))).toEqual({ type: "PICKING" });
    expect(onChanged).toHaveBeenCalled();
    expect(screen.getByText("Kargo firmasını değiştir")).toBeTruthy();
  });

  it("sends an invoice link to the approval queue first", async () => {
    const fetchMock = mockFetch("PENDING");
    const onChanged = vi.fn();
    render(<OrderOperationsPanel pkg={pkg({ marketplace: "n11" })} onChanged={onChanged} />);
    fireEvent.change(await screen.findByPlaceholderText("https://.../fatura.pdf"), {
      target: { value: "https://f.example/1.pdf" },
    });
    fireEvent.click(screen.getByText("Faturayı onaya gönder"));
    expect(await screen.findByText(/Onay Kuyruğu'na eklendi/)).toBeTruthy();
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      type: "INVOICE_LINK",
      url: "https://f.example/1.pdf",
    });
    expect(onChanged).not.toHaveBeenCalled();
    // n11 has no cargo change or cancel service.
    expect(screen.queryByText("Kargo firmasını değiştir")).toBeNull();
    expect(screen.queryByText("İptali onaya gönder")).toBeNull();
  });

  it("queues a cancel for the chosen lines and says Hepsiburada needs its own panel", async () => {
    const fetchMock = mockFetch("PENDING");
    render(<OrderOperationsPanel pkg={pkg()} onChanged={() => {}} />);
    fireEvent.click(await screen.findByLabelText("Tişört × 2"));
    fireEvent.click(screen.getByText("İptali onaya gönder"));
    await screen.findByText(/Onay Kuyruğu'na eklendi/);
    expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
      type: "CANCEL_LINES",
      lineIds: ["10011"],
      reason: "OUT_OF_STOCK",
    });
    cleanup();
    render(<OrderOperationsPanel pkg={pkg({ marketplace: "hepsiburada" })} onChanged={() => {}} />);
    expect(await screen.findByText(/Hepsiburada panelinden/)).toBeTruthy();
  });
});
