import { flag, secret, STORE_NAME, text, type PlatformDefinition } from "../platform";
import { createHepsiburadaAdapter, HB_CAPABILITIES } from "./adapter";

export const hepsiburadaPlatform: PlatformDefinition = {
  code: "hepsiburada",
  name: "Hepsiburada",
  kind: "marketplace",
  fields: [
    text("merchantId", "Merchant ID", { required: true }),
    secret("serviceKey", "Servis anahtarı"),
    text("integratorName", "Entegratör adı (User-Agent)"),
    STORE_NAME,
    flag("autoInvoice", "Faturayı otomatik gönder"),
    flag("testMode", "Test (SIT) ortamı"),
  ],
  createAdapter: createHepsiburadaAdapter,
  capabilities: HB_CAPABILITIES,
  // The official docs could not be verified (ADR 0019), so stock and price stay read-only.
  stockPriceWritable: false,
  orderOperations: [],
  deductions: { level: "NONE", note: "Hepsiburada'nın hakediş servisi doğrulanamadı; kesinti verisi okunmuyor." },
  access: "Hepsiburada Merchant Portal > entegrasyon bilgileri (resmi belge doğrulanamadı).",
};
