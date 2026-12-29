// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { toCustomerQuestion, type ApiQuestion } from "../api/questions";
import { CustomerCommunicationView } from "./CustomerCommunicationView";

afterEach(cleanup);

const apiQuestion = (over: Partial<ApiQuestion> = {}): ApiQuestion => ({
  id: "q1",
  marketplace: "trendyol",
  externalId: "5001",
  text: "Bu ürün stokta var mı?",
  customerName: null,
  status: "WAITING",
  answer: null,
  askedAt: Date.UTC(2026, 11, 18, 9),
  answeredAt: null,
  pendingActionId: null,
  product: { id: "p1", name: "Kupa", sku: "K-1", barcode: "869", availableStock: 3, channelPrice: 99 },
  ...over,
});

describe("toCustomerQuestion", () => {
  it("maps server questions onto the screen type", () => {
    expect(toCustomerQuestion(apiQuestion())).toMatchObject({
      id: "q1",
      customerName: "Müşteri",
      productName: "Kupa",
      status: "WAITING",
      awaitingApproval: undefined,
    });
    expect(toCustomerQuestion(apiQuestion({ pendingActionId: "a1" })).awaitingApproval).toBe(true);
    expect(toCustomerQuestion(apiQuestion({ status: "CLOSED" })).status).toBe("REJECTED");
  });
});

describe("CustomerCommunicationView in live mode", () => {
  it("fills the server draft, says where it came from and sends the answer to approval", async () => {
    const onRequestDraft = vi.fn(async () => ({
      answer: "Merhaba, ürünümüz stokta mevcuttur.",
      source: "rules" as const,
    }));
    const onAnswerQuestion = vi.fn(async () => {});
    render(
      <CustomerCommunicationView
        questions={[toCustomerQuestion(apiQuestion())]}
        reviews={[]}
        onAnswerQuestion={onAnswerQuestion}
        onUpdateReview={() => {}}
        onRequestDraft={onRequestDraft}
      />,
    );
    expect(screen.getByText("Yanıt, siz onaylamadan müşteriye gönderilmez")).toBeInTheDocument();
    fireEvent.click(screen.getByText("Gemini AI ile Yanıt Taslağı Üret"));
    await screen.findByDisplayValue("Merhaba, ürünümüz stokta mevcuttur.");
    expect(onRequestDraft).toHaveBeenCalledWith("q1");
    expect(screen.getByText(/kural tabanlı taslak/)).toBeInTheDocument();
    fireEvent.click(screen.getByText("Yanıtı Onaya Gönder"));
    await waitFor(() => expect(onAnswerQuestion).toHaveBeenCalledWith("q1", "Merhaba, ürünümüz stokta mevcuttur."));
  });

  it("does not offer a second answer while one waits for approval", () => {
    render(
      <CustomerCommunicationView
        questions={[toCustomerQuestion(apiQuestion({ pendingActionId: "a1" }))]}
        reviews={[]}
        onAnswerQuestion={() => {}}
        onUpdateReview={() => {}}
        onRequestDraft={async () => ({ answer: "", source: "rules" })}
      />,
    );
    expect(screen.getAllByText("Onay bekliyor").length).toBeGreaterThan(0);
    expect(screen.getByText(/Onaylar ekranında onayınızı bekliyor/)).toBeInTheDocument();
    expect(screen.getByText("Yanıtı Onaya Gönder").closest("button")).toBeDisabled();
  });
});
