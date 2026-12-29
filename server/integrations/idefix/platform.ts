import { secret, STORE_NAME, text, type PlatformDefinition } from "../platform";
import { createIdefixAdapter, IDEFIX_ANSWER_MAX, IDEFIX_CAPABILITIES } from "./adapter";

export const idefixPlatform: PlatformDefinition = {
  code: "idefix",
  name: "idefix",
  kind: "marketplace",
  fields: [
    text("vendorId", "Satıcı ID (vendorId)", { required: true }),
    secret("apiKey", "API Key"),
    secret("apiSecret", "API Secret Key"),
    STORE_NAME,
  ],
  createAdapter: createIdefixAdapter,
  capabilities: IDEFIX_CAPABILITIES,
  stockPriceWritable: true,
  orderOperations: ["PICKING", "INVOICED", "INVOICE_LINK", "CANCEL_LINES"],
  answerLimits: { min: 1, max: IDEFIX_ANSWER_MAX },
  deductions: {
    level: "RATES_ONLY",
    note: "idefix'in hakediş servisi yok; komisyon sipariş satırındaki komisyon tutarından oran olarak karşılaştırılıyor.",
  },
  access:
    "idefix satıcı paneli > Hesap Bilgilerim > Entegrasyon Bilgileri > Yeni API Oluştur; anahtarlar e-postanıza gelir.",
  docsUrl: "https://developer.idefix.com",
};
