# ADR 0019: Gerçek Trendyol / n11 / Hepsiburada adaptörleri ve katalog senkronu (MVP)

- **Durum:** Kabul edildi
- **Tarih:** 2026-12-18
- **İlgili:** ADR 0013, ADR 0014, ADR 0015

## Bağlam

Adaptör sözleşmesi (ADR 0013), ortak HTTP istemcisi (ADR 0014) ve güvenlik freni (ADR 0015) hazırdı, ancak hiçbir pazaryerine gerçek bağlantı yoktu: ekranlar demo verisiyle çalışıyor, "bağlantı testi" yalnızca alanların dolu olup olmadığına bakıyordu. MVP için satıcının API anahtarlarıyla mağazasını bağlaması, ürün ve siparişlerin tek panele gelmesi ve stoğun kanallar arasında eşitlenmesi gerekiyor.

## Kararlar

- **Üç gerçek adaptör:** `server/integrations/{trendyol,n11,hepsiburada}/adapter.ts`. Yetenekler: `fetchProducts`, `fetchOrders`, `updateStockPrice`. Diğer metotlar `NotSupportedError` atar. Uç noktalar ve kurallar `docs/pazaryerleri/<pazaryeri>.md` içinde kaynaklarıyla yazılıdır. Hepsiburada resmi dokümanına erişilemediği için o adaptör **doğrulanmamış** olarak işaretlidir; ilk canlı yazmadan önce satıcı portalından kontrol edilmelidir.
- **Kayıt defteri ve çözücü:** `createMarketplaceRegistry(deps)` üç adaptörü kaydeder; `createAccountAdapterResolver(db, registry)` kayıtlı hesabın şifresi çözülmüş kimlik bilgileriyle adaptörü kurar. `AdapterResolver` artık `Promise` de döndürebilir. `createApp` varsayılan olarak bu çözücüyü kullanır; testler `marketplaceDeps.fetch` ile sahte HTTP verir (`createTestApp` varsayılanı ağa çıkmayan `offlineFetch`).
- **Bağlantı testi gerçek istek:** `/api/marketplace-accounts/:id/test` tek sayfalık, salt okunur bir ürün isteği yapar. Başarısızlıkta hesap `ERROR` olur, yanıt `502 CONNECTION_FAILED` ve Türkçe açıklama (`describeMarketplaceError`) döner; yanıt gövdesi ve sırlar mesaja girmez.
- **Katalog senkronu (`server/services/catalogSync.ts`):**
  - Ürünler barkoda, yoksa satıcı stok koduna (merchantSku) göre eşleşir; yeni ürün kanal stoğuyla oluşturulur (ana stok). Her kanal için `product_channel_listings` satırı güncellenir.
  - Siparişler her senkronda son 7 günden okunur (Trendyol en fazla 2 hafta, n11 15 gün aralık kabul eder). Yeni sipariş `orders` + `order_lines` + `order_events` olarak yazılır; durum değişiklikleri olay olarak eklenir.
  - **İlk senkron "taban çizgisi"dir:** içe aktarılan siparişler stoğu düşürmez (kanal stoğu zaten bunları yansıtır). Sonraki senkronlarda yeni (iptal/iade olmayan) sipariş ana stoğu düşürür ve değişen ürünlerin stoğu bütün bağlı kanallara gönderilir.
  - Pazaryerine her yazma `submitAction` üzerinden geçer: stoğu 0'a çekmek ve eşiği aşan fiyat düşüşü onay kuyruğunda bekler. Yazma başarılı olunca (onaydan sonra da) ilgili kanal kaydı güncellenir, böylece sonraki karşılaştırma doğru olur.
- **Şema:** `marketplace_accounts` → `last_product_sync_at`, `last_order_sync_at`, `last_sync_error`; `product_channel_listings` → `external_id`, `merchant_sku`, `list_price` (migration `0005_catalog_sync`). n11 ve Hepsiburada güncellemeleri stok koduyla yapıldığı için kanal bazında saklanır.
- **API:** `GET /api/products`, `GET /api/orders`, `PUT /api/products/:id/stock`, `PUT /api/products/:id/price`, `POST /api/marketplace-accounts/:id/sync`, `POST /api/sync`. Hepsi `requireAuth` arkasında, tenant yalnızca `tenantIdOf(req)` ile, rate limit'li ve denetim kaydına yazılır.
- **Zamanlanmış iş:** worker'da `sync-marketplaces` (her 15 dakikada bir) tüm tenant'ların bağlı hesaplarını senkronlar; bir hesabın hatası diğerlerini durdurmaz.
- **Arayüz:** demo modu (`?demo=1` / `VITE_DEMO_MODE`) dışında ürün ve sipariş ekranları API'den beslenir; senkron butonu ve stok düzenleme API'ye gider. Hepsiburada ve n11 kutularına kendi bağlantı testi butonu eklendi.

## Değerlendirilen alternatifler

- **Her senkronda yalnızca son senkrondan bu yana siparişleri okumak:** daha az istek, ama eski paketlerin durum değişikliklerini kaçırır. Stok düşüşü "veritabanında yeni mi" kontrolüne bağlı olduğundan tam pencereyi tekrar okumak güvenli; MVP'de sadelik seçildi.
- **İlk senkronda da stok düşmek:** kanal stoğu siparişleri zaten düşmüş olduğundan çift düşüşe yol açar.
- **Webhook ile anlık sipariş:** Trendyol webhook destekliyor, ancak herkese açık bir adres ve imza doğrulaması gerektirir; sonraki adım olarak bırakıldı.

## Sonuçlar

- Panelden stoğu 0'a çekme isteği reddedilirse ana stok eski değerine döner (proje sahibinin kararı, 2026-12-29); aynı düzenlemenin diğer kanallardaki bekleyen istekleri kapanır. Siparişlerle 0'a düşen stok için geri alma yoktur, çünkü o ürünler satılmıştır.

- Yeni bağımlılık yok.
- Bilinen sınırlar: Trendyol'da 10.000'den fazla ürün için `nextPageToken` henüz kullanılmıyor; iptal/iade stoğu geri eklemiyor; sipariş durumu panelden pazaryerine gönderilmiyor; stok 0'a çekme onay beklerken kanal satmaya devam edebilir. Bunlar ayrı işler olarak takip edilmelidir.
- Testler `server/integrations/testing/fakeMarketplaces.ts` içindeki bellek içi sahte API'leri kullanır; gerçek pazaryerine hiçbir test istek atmaz.
