# Trendyol

## Kaynaklar

- Resmi doküman: https://developers.trendyol.com (Marketplace entegrasyonu). Son doğrulama: 2026-12-18.
- Kullanılan sayfalar: Yetkilendirme (Authorization), Ürün Filtreleme (onaylı ürünler), Sipariş Paketlerini Çekme (getShipmentPackages v2), Stok ve Fiyat Güncelleme (updatePriceAndInventory), Toplu İşlem Kontrolü (getBatchRequestResult), servis limitleri duyurusu (14 Eylül 2026'dan itibaren).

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
