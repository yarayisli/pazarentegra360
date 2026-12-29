# idefix

## Kaynaklar

- Resmi geliştirici belgesi: https://developer.idefix.com (Authorization, Canlı - Test Ortam Bilgileri, Ürün Entegrasyonu, Sipariş Entegrasyonu, Ürün Soruları Entegrasyonu). Doğrulama: 2026-12-29.

## Ortamlar

- Canlı ürün (PIM): `https://merchantapi.idefix.com/pim/`
- Canlı sipariş (OMS): `https://merchantapi.idefix.com/oms/`
- Test ortamı (`ide-pimapi.idefiks.net`, `ide-omsapi.idefiks.net`) IP yetkilendirmesi ve idefix'in açtığı test hesapları ister; yolları da canlıdan farklı. Adaptör yalnızca canlı adresleri kullanır. Canlıda IP yetkilendirmesi yok.

## Kimlik doğrulama

- Satıcı panelinde **Hesap Bilgilerim > Entegrasyon Bilgileri > Yeni API Oluştur**; API KEY ve API SECRET KEY satıcının e-postasına gelir.
- Başlık `X-API-KEY: base64(ApiKey:ApiSecret)`. Hatalıysa 401 `VENDOR_TOKEN_NOT_EXIST`.
- Yollarda satıcının `vendorId`'si geçer. Canlı ve test anahtarları farklıdır.

## Rate limit

Belgede sayısal limit yok.

## Uç noktalar

| İş                | Yöntem ve yol                                                                 | Notlar                                                                                                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ürünlerim         | `GET pim/pool/{vendorId}/list`                                                | `page`, `limit`, `barcode`, `state`. Yanıt `products[]`: `barcode`, `title`, `vendorStockCode`, `price`, `comparePrice`, `inventoryQuantity`, `status`.                                                                                                                                                                                                                                                   |
| Stok ve fiyat     | `POST pim/catalog/{vendorId}/inventory-upload`                                | `{ items: [{ barcode, price, comparePrice, inventoryQuantity, ... }] }`; `comparePrice` gönderilmeyecekse 0. Yanıtta `batchRequestId`.                                                                                                                                                                                                                                                                    |
| Sevkiyatlar       | `GET oms/{vendorId}/list`                                                     | `state`, `startDate`/`endDate`/`lastUpdatedAt` "YYYY/MM/DD HH:mm:ss", `page` (1'den), `limit`. Yanıt `items[]`: `id` (sevkiyat), `orderNumber`, `createdAt`, `status`, `customerContactName`, `totalPrice`, `items[]` (`id`, `barcode`, `merchantSku`, `productName`, `price`, `discountedTotalPrice`, `commissionAmount`, `earningAmount`, `itemStatus`). Satırda adet alanı yok; her satır bir üründür. |
| Statü             | `POST oms/{vendorId}/{shipmentId}/update-shipment-status`                     | `{ status: "picking" }` ya da `{ status: "invoiced", invoiceNumber }`.                                                                                                                                                                                                                                                                                                                                    |
| Fatura linki      | `POST oms/{vendorId}/{shipmentId}/invoice-link`                               | `{ invoiceLink }`; e-Arşiv / e-Fatura linki.                                                                                                                                                                                                                                                                                                                                                              |
| Tedarik edilemedi | `POST oms/{vendorId}/{shipmentId}/unsupplied`                                 | `{ items: [{ id, reasonId }] }`. Nedenler (`GET oms/{vendorId}/reasons/noship`): 500 stok tükendi, 501 kusurlu ürün, 502 hatalı fiyat, 504 entegrasyon hatası. Kalan ürünler aynı sipariş numarasıyla yeni sevkiyata geçer.                                                                                                                                                                               |
| Kargo değişikliği | `POST oms/{vendorId}/{shipmentId}/change-cargo-provider/{vendorCargoProfile}` | Profil satıcı kargo profili listesinden gelir. Bu sürümde panelde yok.                                                                                                                                                                                                                                                                                                                                    |
| İadeler           | `GET oms/{vendorId}/claim-list`                                               | `startDate`, `endDate`, `lastUpdatedAt`, `orderNumber`. Satır `state`: `ready`, `in_cargo`, `waiting_vendor_approve`, `approved`, `decline`, `vendor_decline_request`.                                                                                                                                                                                                                                    |
| İade onayı        | `POST oms/{vendorId}/{claimId}/claim-approve`                                 | `{ claimLineIds: [...] }`; ürün depoya ulaşmış olmalı.                                                                                                                                                                                                                                                                                                                                                    |
| Sorular           | `GET pim/vendor/{vendorId}/question/filter`                                   | `page`, `limit` (en fazla 50), `startDate`/`endDate` ms. Yanıt satırları: `id`, `product`, `question`, `productQuestionAnswer[]`, `createdAt`, `customerName`, `showMyName`, `barcode`.                                                                                                                                                                                                                   |
| Soru yanıtı       | `POST pim/vendor/{vendorId}/question/{questionId}/answer`                     | `{ answer_body }`; uzunluk sınırı belgede yok.                                                                                                                                                                                                                                                                                                                                                            |

Hakediş / cari hesap servisi belgede yok; komisyon sipariş satırındaki `commissionAmount` ile geliyor.

## Durum eşlemesi

| idefix                                                        | Bizim       |
| ------------------------------------------------------------- | ----------- |
| `created`, `shipment_ready`                                   | Created     |
| `shipment_picking`                                            | Picking     |
| `shipment_invoiced`                                           | Invoiced    |
| `shipment_in_cargo`                                           | Shipped     |
| `shipment_delivered`, `shipment_approved`                     | Delivered   |
| `shipment_undeliver`                                          | UnDelivered |
| `shipment_cancelled`, `shipment_unsupplied`, `shipment_split` | Cancelled   |
