# ADR 0022: Açık platform listesi; Amazon, ikas ve idefix adaptörleri

- **Durum:** Önerildi
- **Tarih:** 2026-12-29
- **İlgili:** ADR 0013, ADR 0015, ADR 0019, ADR 0020, ADR 0021

## Bağlam

Ürün Trendyol, Hepsiburada ve n11 varsayımıyla büyüdü: platform kodları, zorunlu alanlar, senkron edilebilen ve yazılabilen platformlar, sipariş işlemleri, iade onayı, soru yanıt sınırları ve kesinti kapsamı sekiz ayrı dosyada sabit listelerdi. Proje sahibi Amazon, ikas, idefix ve benzeri bütün platformlarda olmak istiyor; satıcı hiçbir pazaryeri paneline girmek zorunda kalmamalı. Yeni bir platform eklemek çekirdeği değiştirmeden, yalnızca bir adaptör ve bir tanım dosyası eklemek olmalı.

Resmi belgeler 2026-12-29'da okundu: `docs/pazaryerleri/amazon.md`, `ikas.md`, `idefix.md`.

## Kararlar

- **Platform tanımı:** Her platform `server/integrations/<platform>/platform.ts` içinde bir `PlatformDefinition` dışa verir: kod, ad, tür (pazaryeri ya da kendi mağazası), bağlantı alanları (gizli mi, zorunlu mu), adaptör fabrikası, adaptörün yeteneklerinin listesi, stok/fiyat yazmanın doğrulanıp doğrulanmadığı, panelden yapılabilen sipariş işlemleri, kargo kodları, soru yanıt sınırı, kesinti kapsamı ve satıcının anahtarı nereden aldığı. `server/integrations/platforms.ts` bu tanımları tek listede toplar.
- **Türetilen kurallar:** Hesap alanları, bağlantı testi, senkron edilebilen ve yazılabilen platformlar, kayıt defteri (registry), sipariş işlemleri tablosu, iade onayı, soru yanıt sınırları, kesinti kapsamı ve rota doğrulamaları artık bu listeden okunur. Platform kodu `string`; veritabanı zaten `text` tutuyordu, migration gerekmez.
- **`GET /api/platforms`:** Arayüz platform listesini, alanları ve destek tablosunu sunucudan alır. Ayarlar ekranındaki yeni "Bütün platformlar" bölümü her platformu bu listeden çizer; yeni platform eklemek arayüzde kod değişikliği istemez.
- **Tutarlılık testi:** Her tanımın `capabilities` listesi adaptörün gerçek yetenekleriyle aynı olmalı; sipariş işlemleri ve iade onayı bu yeteneklerden geldiği için tablo ile kod ayrışamaz.
- **Yeni adaptörler** (resmi belgede olanlar):

  | İş                       | idefix                             | Amazon (SP-API, Türkiye)                     | ikas (kendi mağazası)              |
  | ------------------------ | ---------------------------------- | -------------------------------------------- | ---------------------------------- |
  | Ürün listesi             | Var                                | Var (listings, 20'lik sayfa)                 | Var                                |
  | Stok ve fiyat            | Var (toplu, `batchRequestId`)      | Var (listing patch, `merge`)                 | Var (stok lokasyonu, fiyat)        |
  | Siparişler               | Var                                | Var (Orders v2026-01-01, satıcı gönderimli)  | Var                                |
  | Hazırlanıyor/Faturalandı | Var (`picking`, `invoiced`)        | Yok (yalnız kargo bildirimi var)             | Yok (bu sürümde)                   |
  | Fatura linki             | Var                                | Yok                                          | Yok (bu sürümde)                   |
  | Ürün iptali              | Var (tedarik edilemedi)            | Yok (bu sürümde)                             | Yok                                |
  | İadeler ve onay          | Var                                | Yok (raporlarla)                             | Yok                                |
  | Müşteri soruları         | Var                                | Yok (API sunmuyor)                           | Yok                                |
  | Kesinti                  | Satırdaki komisyon tutarından oran | Yok (işlem kırılım türleri belgede tanımsız) | Yok (kendi mağazası, komisyon yok) |

- **Güvenlik freni değişmez (ADR 0015):** Yeni adaptörlerin bütün yazmaları `submitAction` üzerinden gider; fiyat düşürme, stok sıfırlama, iptal, fatura ve iade onayı mevcut kurallarla onay ister.
- **Test:** Her yeni platformun sahte API'si `server/integrations/testing/` altında; hiçbir test gerçek bir platforma gitmez.

## Sonuçlar

- Yeni bir platform: adaptör + `platform.ts` + sahte API + `docs/pazaryerleri/<platform>.md`. Çekirdek ve arayüz değişmez.
- Amazon için satıcının Solution Provider Portal'da özel geliştirici profili açması ve uygulamayı kendi hesabına yetkilendirmesi gerekir; alıcı adı ve adres gibi kişisel veriler kısıtlı roller ister.
- idefix test ortamı IP yetkilendirmesi istediği için adaptör yalnızca canlı adresleri kullanır; ilk canlı denemede yalnızca okuma yapılır.
- Hepsiburada'nın resmi belgesine hâlâ ulaşılamadı; ADR 0021'deki kısıtlar sürer.
