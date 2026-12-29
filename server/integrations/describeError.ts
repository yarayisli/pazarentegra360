import { AdapterConfigError } from "./common";
import { MarketplaceHttpError, MarketplaceTimeoutError } from "./http";
import { AdapterNotRegisteredError, NotSupportedError } from "./types";

/** Turkish, user-facing explanation of a marketplace failure. Never includes response bodies or secrets. */
export function describeMarketplaceError(err: unknown): string {
  if (err instanceof MarketplaceHttpError) {
    if (err.status === 401) return "Pazaryeri kimlik bilgilerini reddetti (401). API anahtarlarını kontrol edin.";
    if (err.status === 403) {
      return "Pazaryeri isteği yetkisiz buldu (403). Satıcı ID, entegrasyon yetkisi veya IP izni eksik olabilir.";
    }
    if (err.status === 404) return "Pazaryeri uç noktası bulunamadı (404). Satıcı/mağaza ID'sini kontrol edin.";
    if (err.status === 429) return "Pazaryeri istek sınırına ulaşıldı (429). Biraz sonra tekrar deneyin.";
    if (err.status >= 500) return `Pazaryeri şu an yanıt veremiyor (${err.status}). Biraz sonra tekrar deneyin.`;
    return `Pazaryeri isteği başarısız oldu (${err.status}).`;
  }
  if (err instanceof MarketplaceTimeoutError) return "Pazaryeri zamanında yanıt vermedi.";
  if (err instanceof AdapterConfigError) return err.message;
  if (err instanceof AdapterNotRegisteredError) return "Bu pazaryeri için entegrasyon henüz yok.";
  if (err instanceof NotSupportedError) return err.message;
  if (err instanceof Error && /fetch failed|ENOTFOUND|ECONNREFUSED|ECONNRESET/i.test(err.message)) {
    return "Pazaryerine bağlanılamadı (ağ hatası).";
  }
  return err instanceof Error ? err.message : "Bilinmeyen hata.";
}
