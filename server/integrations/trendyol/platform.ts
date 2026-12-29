import { flag, secret, STORE_NAME, text, type PlatformDefinition } from "../platform";
import {
  createTrendyolAdapter,
  TRENDYOL_ANSWER_MAX,
  TRENDYOL_ANSWER_MIN,
  TRENDYOL_CAPABILITIES,
  TRENDYOL_CARGO_PROVIDERS,
} from "./adapter";

export const trendyolPlatform: PlatformDefinition = {
  code: "trendyol",
  name: "Trendyol",
  kind: "marketplace",
  fields: [
    text("supplierId", "Satıcı ID", { required: true }),
    secret("apiKey", "API Key"),
    secret("apiSecret", "API Secret"),
    STORE_NAME,
    flag("autoPicking", "Siparişleri otomatik hazırlamaya al"),
    flag("autoInvoice", "Faturayı otomatik gönder"),
    flag("testMode", "Test (stage) ortamı"),
    flag("webhookActive", "Webhook açık"),
  ],
  createAdapter: createTrendyolAdapter,
  capabilities: TRENDYOL_CAPABILITIES,
  stockPriceWritable: true,
  orderOperations: ["PICKING", "INVOICED", "CARGO_PROVIDER", "INVOICE_LINK", "CANCEL_LINES"],
  cargoProviders: TRENDYOL_CARGO_PROVIDERS,
  answerLimits: { min: TRENDYOL_ANSWER_MIN, max: TRENDYOL_ANSWER_MAX },
  deductions: {
    level: "FULL",
    note: "Komisyon ve kargo kesintileri Trendyol cari hesap ekstresinden sipariş bazında okunuyor.",
  },
  access: "Trendyol satıcı paneli > Hesap Bilgilerim > Entegrasyon Bilgileri.",
  docsUrl: "https://developers.trendyol.com",
};
