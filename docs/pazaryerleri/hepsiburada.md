# Hepsiburada

> **Doğrulanmadı.** Resmi geliştirici portalı (https://developers.hepsiburada.com) bu iş sırasında okunamadı (sayfa yalnızca tarayıcıda çalışıyor, otomatik erişime kapalı). Aşağıdaki host, yol ve alan adları ikincil kaynaklardan alındı. İlk canlı **yazmadan** önce satıcı portalındaki dokümanla karşılaştırılmalı; adaptör (`server/integrations/hepsiburada/adapter.ts`) bilinen varyasyonları tolere edecek şekilde yazıldı.

## Kaynaklar

- Resmi portal: https://developers.hepsiburada.com (Listing API, OMS API). Erişilemedi, 2026-12-18.
- İkincil kaynaklar: açık kaynak Hepsiburada entegrasyon kütüphaneleri ve entegratör blog yazıları (adres/yol yapısı için).

## Ortamlar

| Servis  | Prod                                        | Test (SIT)                                      |
| ------- | ------------------------------------------- | ----------------------------------------------- |
| Listing | `https://listing-external.hepsiburada.com/` | `https://listing-external-sit.hepsiburada.com/` |
| OMS     | `https://oms-external.hepsiburada.com/`     | `https://oms-external-sit.hepsiburada.com/`     |

Hesapta `testMode: true` SIT adreslerini seçer.

## Kimlik doğrulama

- Basic Auth: `merchantId:servisAnahtarı`. Bilgiler satıcı panelinde **Bilgilerim → Entegrasyon → Entegratör Bilgileri** altında.
- `User-Agent` olarak entegratör adı gönderilir (hesapta `integratorName`; boşsa `PazarEntegra360`).

## Rate limit

- Yayınlanmış değer okunamadı. Adaptör saniyede 3 istekle sınırlı.

## Uç noktalar (doğrulanmadı)

| İş            | Yöntem ve yol                                           | Notlar                                                                                                                                   |
| ------------- | ------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Listeler      | `GET listings/merchantid/{merchantId}?offset&limit`     | Yolda küçük harf `merchantid`. Yanıt `listings[]`: `hepsiburadaSku`, `merchantSku`, `availableStock`, `price`; `totalCount`. Barkod yok. |
| Stok yükleme  | `POST listings/merchantid/{merchantId}/stock-uploads`   | Gövde `[{ hepsiburadaSku?, merchantSku, availableStock }]`, yanıt `{ id }`.                                                              |
| Fiyat yükleme | `POST listings/merchantid/{merchantId}/price-uploads`   | Gövde `[{ hepsiburadaSku?, merchantSku, price }]`, yanıt `{ id }`.                                                                       |
| Siparişler    | `GET orders/merchantid/{merchantId}?offset&limit` (OMS) | Satır (kalem) bazlı döner; adaptör sipariş numarasına göre gruplar. Durum ve tarih filtresi istemci tarafında.                           |

## Sipariş işlemleri, iadeler ve hakediş (ADR 0021)

2026-12-29'da yeniden arandı: resmi belge yine doğrulanamadı, bulunan kaynaklar üçüncü taraf entegratör sayfaları. Bu yüzden Hepsiburada için sipariş statüsü, kargo, fatura, iptal, iade ve hakediş işlemleri adaptörde `NotSupportedError` atar ve panelde "Hepsiburada panelinden yapın" notu gösterilir. Resmi belge (developers.hepsiburada.com) erişilebilir olunca ayrı bir işte eklenmeli.

## Durum eşlemesi

| Hepsiburada                                                         | PackageStatus |
| ------------------------------------------------------------------- | ------------- |
| Open, Unpacked                                                      | Created       |
| Packaged, ReadyToShip                                               | Picking       |
| Invoiced                                                            | Invoiced      |
| InTransit, Shipped                                                  | Shipped       |
| Delivered                                                           | Delivered     |
| Undelivered                                                         | UnDelivered   |
| CancelledByMerchant, CancelledByCustomer, CancelledBySap, Cancelled | Cancelled     |
| Returned                                                            | Returned      |

## İş kuralları

- Listelerde barkod olmadığından ürünler satıcı stok koduyla (merchantSku) eşleşir. Diğer kanallarla aynı stok kodunu kullanmak eşleşme için önemlidir.
- Stok ve fiyat ayrı yüklemelerdir; işlem referansı `stock:{id}` / `price:{id}` olarak saklanır.

## Bilinen tuhaflıklar

- Listing host'u yolda yalnızca küçük harf `merchantid` kabul ediyor (ikincil kaynak).
