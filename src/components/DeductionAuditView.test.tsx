// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeductionAuditView } from "./DeductionAuditView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const audit = {
  success: true,
  orders: [
    {
      orderNumber: "ORD-1",
      marketplace: "trendyol",
      orderDate: Date.UTC(2026, 11, 20),
      sale: 1000,
      commission: 150,
      commissionRates: [15],
      expectedCommission: 120,
      cargo: 60,
      returnCargo: 0,
      expectedCargo: 45,
      sellerRevenue: 850,
      estimated: false,
      flags: [
        {
          code: "COMMISSION_ABOVE_EXPECTED",
          level: "alert",
          message: "Kesilen komisyon 150,00 TL, beklenen 120,00 TL.",
          amount: 30,
        },
      ],
    },
  ],
  deductions: [
    {
      id: "P1",
      marketplace: "trendyol",
      type: "Platform Hizmet Bedeli",
      description: null,
      amount: -30,
      date: null,
      flag: {
        code: "UNEXPLAINED_DEDUCTION",
        level: "alert",
        message: "Siparişe bağlanmayan kesinti: Platform Hizmet Bedeli.",
      },
    },
  ],
  summary: { ordersChecked: 1, flaggedOrders: 1, commission: 150, cargo: 60, unexplained: 30 },
  coverage: {
    trendyol: { level: "FULL", note: "Komisyon ve kargo kesintileri okunuyor." },
    hepsiburada: { level: "NONE", note: "Hepsiburada kesinti verisi okunmuyor." },
  },
  expectations: [{ marketplace: "trendyol", commissionRate: 12, cargoFee: 45, tolerance: 1 }],
};

describe("DeductionAuditView", () => {
  it("shows flagged orders and unexplained deductions, and saves the agreed rates", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) =>
      init?.method === "PUT" ? json({ success: true, expectations: [] }) : json(audit),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<DeductionAuditView />);
    expect(await screen.findByText("Kesilen komisyon 150,00 TL, beklenen 120,00 TL.")).toBeTruthy();
    expect(screen.getByText("Siparişe bağlanmayan kesinti: Platform Hizmet Bedeli.")).toBeTruthy();
    expect(screen.getByText(/Hepsiburada kesinti verisi okunmuyor/)).toBeTruthy();

    const [rate] = screen.getAllByLabelText("Komisyon oranı (%)");
    expect((rate as HTMLInputElement).value).toBe("12");
    fireEvent.change(rate, { target: { value: "13,5" } });
    fireEvent.click(screen.getAllByText("Kaydet")[0]);
    expect(await screen.findByText("Trendyol beklentileri kaydedildi.")).toBeTruthy();
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === "PUT")!;
    expect(JSON.parse(String(put[1]?.body))).toEqual({
      marketplace: "trendyol",
      commissionRate: 13.5,
      cargoFee: 45,
      tolerance: 1,
    });
  });
});
