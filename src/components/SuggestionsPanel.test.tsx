// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SuggestionsPanel } from "./SuggestionsPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status }));

const suggestion = {
  kind: "WAITING_QUESTIONS",
  severity: "high",
  title: "2 müşteri sorusu yanıt bekliyor",
  detail: "En eski soru 2 günden eski.",
  items: [],
  target: "questions",
};

describe("SuggestionsPanel", () => {
  it("shows the server's suggestions and opens the screen where the seller acts", async () => {
    const fetchMock = vi.fn((_url: string) =>
      json({ success: true, suggestions: [suggestion], summary: null, source: "rules" }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const onOpen = vi.fn();
    render(<SuggestionsPanel onOpen={onOpen} />);
    await screen.findByText("2 müşteri sorusu yanıt bekliyor");
    fireEvent.click(screen.getByText("Sorulara git"));
    expect(onOpen).toHaveBeenCalledWith("questions");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/ai/suggestions");
  });

  it("asks for the AI summary only on request, and says when there is nothing to do", async () => {
    const fetchMock = vi.fn((url: string) =>
      json({
        success: true,
        suggestions: [],
        summary: url.includes("summary=1") ? "1. Bugün acil iş yok." : null,
        source: url.includes("summary=1") ? "gemini" : "rules",
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<SuggestionsPanel onOpen={() => {}} />);
    await screen.findByText("Şu an acil bir iş görünmüyor.");
    fireEvent.click(screen.getByText("Yapay zeka özeti"));
    await screen.findByText("1. Bugün acil iş yok.");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/ai/suggestions?summary=1");
  });

  it("shows the error message when suggestions cannot be loaded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => json({ success: false, error: { code: "X", message: "Sunucu hatası" } }, 500)),
    );
    render(<SuggestionsPanel onOpen={() => {}} />);
    await screen.findByText("Sunucu hatası");
  });
});
