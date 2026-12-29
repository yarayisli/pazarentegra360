import { apiFetch } from "./client";

// Platform list from the server (ADR 0022): connection fields and what each platform supports.

export interface PlatformField {
  key: string;
  label: string;
  type: "text" | "boolean";
  secret?: boolean;
  required?: boolean;
  help?: string;
}

export interface PlatformInfo {
  code: string;
  name: string;
  kind: "marketplace" | "store";
  fields: PlatformField[];
  connectable: boolean;
  supports: {
    products: boolean;
    orders: boolean;
    stockPriceWrite: boolean;
    questions: boolean;
    answers: boolean;
    claims: boolean;
    claimApproval: boolean;
    settlements: boolean;
  };
  orderOperations: { type: string; label: string }[];
  deductions: { level: "FULL" | "RATES_ONLY" | "NONE"; note: string };
  access: string;
  docsUrl: string | null;
}

export const listPlatforms = async () => (await apiFetch<{ platforms: PlatformInfo[] }>("/api/platforms")).platforms;

/** What a platform does from the panel, as short Turkish labels. */
export function supportLabels(p: PlatformInfo): string[] {
  const out: string[] = [];
  if (p.supports.products) out.push(p.supports.stockPriceWrite ? "Ürün, stok ve fiyat" : "Ürünler (okuma)");
  if (p.supports.orders) out.push("Siparişler");
  out.push(...p.orderOperations.map((o) => o.label));
  if (p.supports.claims) out.push(p.supports.claimApproval ? "İade onayı" : "İadeler (okuma)");
  if (p.supports.answers) out.push("Müşteri soruları");
  if (p.deductions.level !== "NONE")
    out.push(p.deductions.level === "FULL" ? "Kesinti denetimi" : "Komisyon oranı denetimi");
  return out;
}
