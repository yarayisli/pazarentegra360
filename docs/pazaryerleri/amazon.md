# Amazon (Selling Partner API, Türkiye)

## Kaynaklar

- https://developer-docs.amazon.com/sp-api (store identifiers, SP-API endpoints, connecting to the SP-API, Orders API v2026-01-01 `searchOrders`, Listings Items v2021-08-01 `searchListingsItems` / `getListingsItem` / `patchListingsItem`, "Manage purchasable offer", "Merge a listing", Finances v2024-06-19 `listTransactions`, Orders v0 `confirmShipment`, "SP-API no longer requires AWS IAM or AWS Signature Version 4"). Doğrulama: 2026-12-29.
- Özel geliştirici başlangıcı: https://developer.amazonservices.com/tr/ (Özel geliştiriciler için çalışmaya başlama).

## Ortamlar

- Avrupa uç noktası `https://sellingpartnerapi-eu.amazon.com` (Türkiye bu bölgede). Türkiye mağaza kimliği `A33AVAJ2PDY3EV`.
- Erişim belirteci: `POST https://api.amazon.com/auth/o2/token`, `grant_type=refresh_token`, `refresh_token`, `client_id`, `client_secret`; belirteç 1 saat geçerli. İsteklerde `x-amz-access-token` başlığı; AWS imzası (SigV4) artık gerekmiyor.

## Erişim (satıcının yapacağı)

1. Profesyonel satıcı hesabı (bireysel hesaplar uygun değil), birincil kullanıcı olarak.
2. Solution Provider Portal'da geliştirici profili: "Özel geliştirici", veri koruma ve kabul edilebilir kullanım politikaları, güvenlik soruları, roller.
3. Portalda özel uygulama (taslak) oluşturup kendi hesabına yetkilendirmek; LWA istemci kimliği, gizli anahtar ve refresh token buradan gelir. Özel uygulamanın yayınlanması gerekmez.
4. Alıcı adı ve teslimat adresi kısıtlı (PII) roller ister; bu roller olmadan siparişler isimsiz gelir.

## Uç noktalar

| İş              | Yöntem ve yol                                                       | Notlar                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Siparişler      | `GET /orders/2026-01-01/orders`                                     | `marketplaceIds`, tam olarak biri: `createdAfter` ya da `lastUpdatedAfter` (ISO 8601), `fulfilledBy=MERCHANT`, `maxResultsPerPage` en fazla 100, `paginationToken`. Yanıt `orders[]`, `pagination.nextToken`. Sipariş: `orderId`, `createdTime`, `fulfillment.fulfillmentStatus` (`PENDING_AVAILABILITY`, `PENDING`, `UNSHIPPED`, `PARTIALLY_SHIPPED`, `SHIPPED`, `CANCELLED`, `UNFULFILLABLE`), `orderItems[]` (`orderItemId`, `quantityOrdered`, `product.sellerSku`, `product.price.unitPrice`), `proceeds.grandTotal`, `buyer.buyerName` (`includedData=BUYER`). v0 kullanımdan kaldırıldı. |
| Ürünler         | `GET /listings/2021-08-01/items/{sellerId}`                         | `marketplaceIds`, `includedData=summaries,offers,fulfillmentAvailability`, `pageSize` en fazla 20, `pageToken`; en fazla 1000 ürün sayfalanabilir.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Ürün türü       | `GET /listings/2021-08-01/items/{sellerId}/{sku}`                   | `summaries[].productType`; patch gövdesi bunu ister.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Stok / fiyat    | `PATCH /listings/2021-08-01/items/{sellerId}/{sku}?marketplaceIds=` | `{ productType, patches: [{ op: "merge", path: "/attributes/fulfillment_availability", value: [{ fulfillment_channel_code: "DEFAULT", quantity }] }, { op: "merge", path: "/attributes/purchasable_offer", value: [{ currency, audience: "ALL", marketplace_id, our_price: [{ schedule: [{ value_with_tax }] }] }] }] }`. Yanıt `status` `ACCEPTED` / `INVALID`, `submissionId`, `issues`.                                                                                                                                                                                                      |
| Kargo bildirimi | `POST /orders/v0/orders/{orderId}/shipmentConfirmation`             | `packageDetail` (takip no, kargo kodu, tarih, kalemler) ister; panelde takip numarası girişi olmadığı için bu sürümde yok.                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Finans          | `GET /finances/2024-06-19/transactions`                             | 180 günden uzun aralık boş döner. `breakdownType` için belgede sabit liste yok; komisyon ayrıştırması canlı veriyle doğrulanmadan kesinti denetimine alınmadı.                                                                                                                                                                                                                                                                                                                                                                                                                                  |

Müşteri soruları, iade onayı ve fatura linki için SP-API'de bu panelin kullanabileceği bir uç nokta yok.

## Durum eşlemesi

| Amazon `fulfillmentStatus`                     | Bizim     |
| ---------------------------------------------- | --------- |
| `PENDING_AVAILABILITY`, `PENDING`, `UNSHIPPED` | Created   |
| `PARTIALLY_SHIPPED`, `SHIPPED`                 | Shipped   |
| `CANCELLED`, `UNFULFILLABLE`                   | Cancelled |
