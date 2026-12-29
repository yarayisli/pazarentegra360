# ikas

ikas bir pazaryeri değil, satıcının kendi e-ticaret sitesidir: komisyon kesintisi, müşteri sorusu ve iade onayı akışı yoktur.

## Kaynaklar

- https://ikas.dev (Getting Started, Authentication, Admin API: Orders, Products, Stock Locations; type definitions: Variant, ProductPrice, ProductStockLocation, OrderLineVariant, PaginationInput, OrderStatusEnum, OrderPackageStatusEnum). Doğrulama: 2026-12-29.
- ikas yeni kullanıcılara v2 API'yi öneriyor (https://builders.ikas.com/docs/app-development), ancak o sayfa uç nokta ya da şema vermiyor; adaptör belgelenmiş v1'i kullanır.

## Kimlik doğrulama

- Mağaza sahibi panelde **Uygulamalar > Uygulamalarım > Diğer > Özel Uygulama Oluştur** ile uygulama açar, izinleri seçer ve Client ID / Client Secret alır. Özel uygulama için ikas Partners hesabı gerekmez.
- Belirteç: `POST https://<magaza>.myikas.com/api/admin/oauth/token`, `grant_type=client_credentials`, `client_id`, `client_secret`; `expires_in` 14400 (4 saat).
- GraphQL: `POST https://api.myikas.com/api/v1/admin/graphql`, `Authorization: Bearer <token>`.
- Gerekli izinler: `read_products`, `write_products`, `read_orders`, `read_inventories`, `write_inventories`.

## Uç noktalar

| İş                | Sorgu                                                                                                                             | Notlar                                                                                                                                                                                                                                                                                                                                           |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Ürünler           | `listProduct(pagination: { page, limit })`                                                                                        | `limit` en fazla 200. Yanıt `data`, `hasNext`. Varyant: `id`, `sku`, `barcodeList`, `prices { sellPrice discountPrice priceListId }`, `stocks { stockCount stockLocationId }`. Her varyant bizde bir ürün.                                                                                                                                       |
| Stok lokasyonları | `listStockLocation`                                                                                                               | Stok yazarken ayarda lokasyon yoksa ilk lokasyon kullanılır.                                                                                                                                                                                                                                                                                     |
| Stok              | `saveProductStockLocations(input: { productStockLocationInputs: [{ productId, variantId, stockCount, stockLocationId }] })`       | Kayıt yoksa oluşturur, varsa günceller.                                                                                                                                                                                                                                                                                                          |
| Fiyat             | `saveVariantPrices(input: { priceListId?, variantPriceInputs: [{ productId, variantId, price: { sellPrice, discountPrice } }] })` | Belgedeki örnek `priceListId` veriyor; ayarda fiyat listesi yoksa alan gönderilmez.                                                                                                                                                                                                                                                              |
| Siparişler        | `listOrder(pagination)`                                                                                                           | Sipariş: `id`, `orderNumber`, `orderedAt` (ms), `currencyCode`, `totalFinalPrice`, `status`, `orderPackageStatus`, `customer { firstName lastName }`, `orderLineItems { id quantity price finalPrice variant { id sku barcodeList name } }`. Tarih filtresinin alanları belgede yok; adaptör en fazla 10 sayfa okuyup tarihe göre kendisi süzer. |
| Paket statüsü     | `updateOrderPackageStatus`                                                                                                        | Paket kimliği ve takip bilgisi ister; bu sürümde panelde yok.                                                                                                                                                                                                                                                                                    |
| Fatura            | `addOrderInvoice`                                                                                                                 | Girdi alanları belgede tanımlı değil; bu sürümde yok.                                                                                                                                                                                                                                                                                            |

## Durum eşlemesi (`orderPackageStatus`, yoksa `status`)

| ikas                                                                                             | Bizim       |
| ------------------------------------------------------------------------------------------------ | ----------- |
| `UNFULFILLED`, `CREATED`                                                                         | Created     |
| `READY_FOR_SHIPMENT`, `PARTIALLY_READY_FOR_SHIPMENT`, `READY_FOR_PICK_UP`, `PARTIALLY_FULFILLED` | Picking     |
| `FULFILLED`                                                                                      | Shipped     |
| `DELIVERED`, `PARTIALLY_DELIVERED`                                                               | Delivered   |
| `UNABLE_TO_DELIVER`                                                                              | UnDelivered |
| `CANCELLED`, `PARTIALLY_CANCELLED`                                                               | Cancelled   |
| `REFUNDED`, `PARTIALLY_REFUNDED`, `REFUND_REQUEST_ACCEPTED`                                      | Returned    |
