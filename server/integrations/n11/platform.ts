import { flag, secret, STORE_NAME, type PlatformDefinition } from "../platform";
import { createN11Adapter, N11_ANSWER_MAX, N11_CAPABILITIES } from "./adapter";

export const n11Platform: PlatformDefinition = {
  code: "n11",
  name: "N11",
  kind: "marketplace",
  fields: [
    secret("appKey", "App Key"),
    secret("appSecret", "App Secret"),
    STORE_NAME,
    flag("autoInvoice", "Faturayı otomatik gönder"),
    flag("testMode", "Test ortamı"),
  ],
  createAdapter: createN11Adapter,
  capabilities: N11_CAPABILITIES,
  stockPriceWritable: true,
  orderOperations: ["PICKING", "INVOICE_LINK"],
  answerLimits: { min: 1, max: N11_ANSWER_MAX },
  deductions: {
    level: "RATES_ONLY",
    note: "n11 API'si kesinti tutarı vermiyor; yalnızca sipariş satırındaki komisyon oranı karşılaştırılıyor.",
  },
  access: "n11 Mağaza Paneli > Hesabım > API Hesapları.",
  docsUrl: "https://developer.n11.com",
};
