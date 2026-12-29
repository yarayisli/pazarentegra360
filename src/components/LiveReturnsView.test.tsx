// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LiveReturnsView } from "./LiveReturnsView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const claim = {
  id: "22222222-2222-2222-2222-222222222222",
  marketplace: "trendyol",
  orderNumber: "ORD-1",
  status: "WAITING",
  rawStatus: "WaitingInAction",
  reason: "Beden uymadı",
  claimedAt: Date.UTC(2026, 11, 20),
  lines: [{ lineId: "ci-1", productName: "Tişört", quantity: 1, reason: "Beden uymadı" }],
  restocked: false,
  awaitingApproval: false,
};

describe("LiveReturnsView", () => {
  it("sends a return approval to the queue, with or without putting the items back into stock", async () => {
    const fetchMock = vi.fn((url: string) =>
      url.startsWith("/api/claims/")
        ? json({ success: true, outcome: "PENDING", action: { id: "a1", error: null } }, 202)
        : json({ success: true, claims: [claim] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<LiveReturnsView />);
    expect(await screen.findByText("Trendyol · Sipariş ORD-1")).toBeTruthy();
    expect(screen.getByText("Neden: Beden uymadı")).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Ürünleri stoğa geri ekle"));
    fireEvent.click(screen.getByText("İadeyi onaya gönder"));
    expect(await screen.findByText(/Onay Kuyruğu'na eklendi/)).toBeTruthy();
    const call = fetchMock.mock.calls.find(([u]) => String(u).includes("/approve"))!;
    expect(call[0]).toBe(`/api/claims/${claim.id}/approve`);
    expect(JSON.parse(String((call as unknown as [string, RequestInit])[1].body))).toEqual({ restock: false });
  });

  it("says when there are no returns", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json({ success: true, claims: [] })),
    );
    render(<LiveReturnsView />);
    expect(await screen.findByText("Son iki haftada iade yok.")).toBeTruthy();
  });
});
