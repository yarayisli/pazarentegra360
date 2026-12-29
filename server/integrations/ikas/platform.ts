import { flag, secret, STORE_NAME, text, type PlatformDefinition } from "../platform";
import { createIkasAdapter, IKAS_CAPABILITIES } from "./adapter";

export const ikasPlatform: PlatformDefinition = {
  code: "ikas",
  name: "ikas",
  kind: "store",
  fields: [
    text("storeDomain", "Mağaza adresi (magazam.myikas.com)", { required: true }),
    secret("apiClientId", "Client ID"),
    secret("apiClientSecret", "Client Secret"),
    text("stockLocationId", "Stok lokasyonu ID", { help: "Boş bırakılırsa ilk stok lokasyonu kullanılır." }),
    text("priceListId", "Fiyat listesi ID", { help: "Boş bırakılırsa varsayılan fiyatlar güncellenir." }),
    STORE_NAME,
    flag("syncInventory", "Stoğu eşitle"),
    flag("syncOrders", "Siparişleri al"),
  ],
  createAdapter: createIkasAdapter,
  capabilities: IKAS_CAPABILITIES,
  stockPriceWritable: true,
  orderOperations: [],
  deductions: { level: "NONE", note: "ikas sizin kendi mağazanız; pazaryeri komisyonu yok." },
  access: "ikas paneli > Uygulamalar > Uygulamalarım > Özel Uygulama Oluştur; izinleri seçip Client ID ve Secret alın.",
  docsUrl: "https://ikas.dev",
};
