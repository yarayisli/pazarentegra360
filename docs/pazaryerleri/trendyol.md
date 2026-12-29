# Trendyol

## Kaynaklar

- Resmi doküman: https://developers.trendyol.com (Marketplace entegrasyonu). Son doğrulama: 2026-12-18.
- Kullanılan sayfalar: Yetkilendirme (Authorization), Ürün Filtreleme (onaylı ürünler), Sipariş Paketlerini Çekme (getShipmentPackages v2), Stok ve Fiyat Güncelleme (updatePriceAndInventory), Toplu İşlem Kontrolü (getBatchRequestResult), servis limitleri duyurusu (14 Eylül 2026'dan itibaren), Müşteri Soruları servisleri (soruları filtreleme, tek soru, soru yanıtlama).

## Ortamlar

| Ortam | Taban URL                                      |
| ----- | ---------------------------------------------- |
| Prod  | `https://apigw.trendyol.com/integration/`      |
| Stage | `https://stageapigw.trendyol.com/integration/` |

Stage için IP'nin Trendyol tarafından izin listesine alınması gerekir. Hesapta `testMode: true` stage adresini seçer.

## Kimlik doğrulama

- Basic Auth. Kimlik bilgileri satıcı panelinde **Hesap Bilgilerim → Entegrasyon Bilgileri** sayfasından alınır (yalnızca ana/yönetici kullanıcı görebilir): Satıcı ID (supplierId), API Key, API Secret.
- `Authorization: Basic base64(apiKey:apiSecret)` olarak gönderiyoruz. Doküman üç bilgiyi listeliyor; kullanıcı adı/parola eşlemesi metinde açıkça yazmıyor (yaygın kullanım bu yönde). İlk canlı testte doğrulanmalı.
- **Zorunlu başlık:** `User-Agent: {supplierId} - SelfIntegration`. Yoksa 403 döner.
- Hatalı kimlik: 401 `ClientApiAuthenticationException`.

## Rate limit

- Sipariş servisleri: dakikada 1000 istek.
- 14 Eylül 2026'dan itibaren satıcı kademesine göre: Ürün okuma 1000–2000/dk, ürün yazma 200–600/dk, stok & fiyat yazma 350–2000/dk. Aynı barkod için fiyat güncellemesi dakikada 30.
- Adaptör en düşük kademenin çok altında kalır: saniyede 5 istek (token bucket, ADR 0014). 429'da GET istekleri `Retry-After`'a uyarak yeniden denenir; yazmalar denenmez.

## Uç noktalar

| İş                 | Yöntem ve yol                                                             | Notlar                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Onaylı ürünler     | `GET product/sellers/{sellerId}/products/approved?page&size`              | `size` en fazla 100, `page*size` en fazla 10.000 (ötesi `nextPageToken`, MVP'de yok). Yanıt: `totalPages`, `content[].contentId/title/variants[]`; varyantta `variantId`, `barcode`, `stockCode`, `price.salePrice/listPrice`, `stock.quantity`.                                                                                                                                                                                                               |
| Sipariş paketleri  | `GET order/sellers/{sellerId}/v2/orders`                                  | v1 15 Ekim 2026'da kaldırıldı. `startDate`/`endDate` ms, en fazla 2 haftalık aralık, yalnızca son 1 ay. `page` 0'dan, `size` en fazla 200. `orderByField=PackageLastModifiedDate`. Alanlar: `shipmentPackageId`, `orderNumber`, `shipmentPackageStatus`, `packageTotalPrice`, `packageGrossAmount`, `currencyCode`, `orderDate`, `customerFirstName/LastName`, kargo alanları, `lines[]` (`barcode`, `stockCode`, `productName`, `quantity`, `lineUnitPrice`). |
| Stok & fiyat       | `POST inventory/sellers/{sellerId}/products/price-and-inventory`          | Gövde `{ items: [{ barcode, quantity, salePrice, listPrice }] }`, istek başına en fazla 1000 kalem, stok en fazla 20.000. Yanıt `batchRequestId`. Aynı istek 15 dk içinde tekrarlanırsa reddedilir. Kısmi güncelleme olabilir.                                                                                                                                                                                                                                 |
| Toplu işlem sonucu | `GET product/sellers/{sellerId}/products/batch-requests/{batchRequestId}` | Kalem bazında `status` (`SUCCESS`/`FAILED`) ve `failureReasons`. Stok/fiyat için toplu seviye durum yok. MVP'de çağrılmıyor; `batchRequestId` işlem sonucunda referans olarak saklanır.                                                                                                                                                                                                                                                                        |

## Müşteri soruları (ADR 0020)

Kaynak: developers.trendyol.com, müşteri soruları (Q&A) servis sayfaları. Doğrulama: 2026-12-18.

| İş             | Yöntem ve yol                                        | Notlar                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| -------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Soruları çekme | `GET qna/sellers/{sellerId}/questions/filter`        | `supplierId` zorunlu (satıcı ID). `page` 0'dan, `size` varsayılan 20, en fazla 50. `startDate`/`endDate` ms, en fazla 2 haftalık aralık; tarih verilmezse son 1 hafta. `status`: `WAITING_FOR_ANSWER`, `WAITING_FOR_APPROVE`, `ANSWERED`, `REPORTED`, `REJECTED`, `UNANSWERED` (süresi dolmuş). Yanıt `content[]`: `id`, `text`, `status`, `creationDate`, `productName`, `userName`, `showUserName`, `answer.text`, `webUrl` vb.; `totalPages`. |
| Tek soru       | `GET qna/sellers/{sellerId}/questions/{id}`          | Ayrıca `productMainId` döner. Adaptör şu an kullanmıyor.                                                                                                                                                                                                                                                                                                                                                                                         |
| Soru yanıtlama | `POST qna/sellers/{sellerId}/questions/{id}/answers` | Gövde `{ "text": "..." }`, metin 10–2000 karakter. Yanıt `{ answerId }`. Yalnızca `WAITING_FOR_ANSWER` durumundaki soru yanıtlanabilir. Yasaklı kelime içeren yanıt reddedilir.                                                                                                                                                                                                                                                                  |

- Soru 3 iş günü içinde yanıtlanmazsa `UNANSWERED` olur ve artık yanıtlanamaz. Öneri paneli 2 günden eski bekleyen soruları acil gösterir.
- Durum eşlemesi: `WAITING_FOR_ANSWER` → `WAITING`; `WAITING_FOR_APPROVE` (yanıt Trendyol moderasyonunda) ve `ANSWERED` → `ANSWERED`; diğerleri → `CLOSED`.
- Müşteri adı yalnızca `showUserName: true` ise saklanır.
- Yanıt göndermek müşteriye mesaj sayılır: her zaman onay kuyruğundan geçer (ADR 0015).

## Durum eşlemesi

| Trendyol                    | PackageStatus |
| --------------------------- | ------------- |
| Created, Awaiting, Verified | Created       |
| Picking, UnPacked           | Picking       |
| Invoiced                    | Invoiced      |
| Shipped, AtCollectionPoint  | Shipped       |
| Delivered                   | Delivered     |
| UnDelivered                 | UnDelivered   |
| Returned                    | Returned      |
| Cancelled, UnSupplied       | Cancelled     |

Bilinmeyen durum `Created` sayılır.

## İş kuralları

- `listPrice` her zaman `salePrice`'tan küçük olmamalı; adaptör `listPrice = max(listPrice ?? price, price)` gönderir.
- Fiyatlar 2 ondalığa yuvarlanır.
- Uluslararası mağaza (v3.0 dokümanı) `storeFrontCode` başlığı ister; Türkiye mağazası için kullanılmıyor.

## Bilinen tuhaflıklar

- `User-Agent` eksikse kimlik doğru olsa bile 403 döner.
- Stage ortamı IP izni olmadan çalışmaz.
