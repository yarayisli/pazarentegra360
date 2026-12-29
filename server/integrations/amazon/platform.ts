import { secret, STORE_NAME, text, type PlatformDefinition } from "../platform";
import { AMAZON_CAPABILITIES, AMAZON_TR_MARKETPLACE, createAmazonAdapter } from "./adapter";

export const amazonPlatform: PlatformDefinition = {
  code: "amazon",
  name: "Amazon",
  kind: "marketplace",
  fields: [
    text("sellerId", "Satıcı (Merchant) ID", { required: true }),
    secret("clientId", "LWA Client ID"),
    secret("clientSecret", "LWA Client Secret"),
    secret("refreshToken", "Refresh token"),
    text("marketplaceId", "Mağaza kimliği", { help: `Boş bırakılırsa Amazon Türkiye (${AMAZON_TR_MARKETPLACE}).` }),
    STORE_NAME,
  ],
  createAdapter: createAmazonAdapter,
  capabilities: AMAZON_CAPABILITIES,
  stockPriceWritable: true,
  orderOperations: [],
  deductions: {
    level: "NONE",
    note: "Amazon finans kayıtlarının kırılım türleri belgede tanımlı değil; canlı veriyle doğrulanınca eklenecek.",
  },
  access:
    "Profesyonel satıcı hesabıyla Amazon Solution Provider Portal'da özel geliştirici profili açıp uygulamayı kendi hesabınıza yetkilendirin; LWA bilgileri ve refresh token oradan gelir.",
  docsUrl: "https://developer-docs.amazon.com/sp-api",
};
