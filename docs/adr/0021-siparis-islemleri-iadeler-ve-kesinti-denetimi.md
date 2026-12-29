# ADR 0021: Sipariş işlemleri (kargo, fatura, durum, iptal), iadeler ve kesinti denetimi

- **Durum:** Önerildi
- **Tarih:** 2026-12-29
- **İlgili:** ADR 0013, ADR 0015, ADR 0016, ADR 0019, ADR 0020

## Bağlam

MVP siparişleri yalnızca okuyordu. Satıcının pazaryeri paneline girmeden siparişi hazırlamaya almak, faturayı göndermek, kargo firmasını değiştirmek, tedarik edemediği ürünü iptal etmek ve iadeyi onaylamak istiyor. Ayrıca pazaryerlerinin komisyon ve kargo kesintilerini kendisinden habersiz yapmasını istemiyor: kesintiler sipariş bazında görünmeli ve beklediği oranlarla karşılaştırılmalı.

Doğrulanan resmi belgeler (2026-12-29) ve kapsam `docs/pazaryerleri/trendyol.md`, `n11.md` ve `hepsiburada.md` dosyalarında. Hepsiburada'nın resmi belgesi hâlâ doğrulanamadığı için bu ADR'deki hiçbir yazma işlemi Hepsiburada'da açılmaz.

## Kararlar

- **Adaptör sözleşmesi:** `MarketplaceAdapter` dört yeni metotla genişler: `changeCargoProvider`, `sendInvoiceLink`, `cancelOrderLines`, `approveClaim`. `updateOrderStatus`, `fetchClaims` ve `fetchSettlements` gerçek uygulamalarla doldurulur. Desteklemeyen adaptör `NotSupportedError` atar ve sözleşme testi bunu doğrular. Sipariş satırları pazaryerinin satır kimliğini (`lineId`) ve varsa komisyon oranını taşır.
- **Destek tablosu:**

  | İşlem                                | Trendyol                                            | n11                                                                     | Hepsiburada |
  | ------------------------------------ | --------------------------------------------------- | ----------------------------------------------------------------------- | ----------- |
  | Hazırlanıyor bildirimi               | Var (`Picking`)                                     | Var (`Picking`)                                                         | Yok         |
  | Faturalandı bildirimi                | Var (`Invoiced`, fatura no)                         | Yok                                                                     | Yok         |
  | Fatura linki                         | Var                                                 | Var (SOAP)                                                              | Yok         |
  | Kargo firması değiştirme             | Var (Trendyol anlaşmalı kodlar)                     | Yok                                                                     | Yok         |
  | Ürün iptali (tedarik edilemedi)      | Var                                                 | Yok (n11 yalnız iptale izin vermiyor, paket bölme ile birlikte istiyor) | Yok         |
  | İade listesi ve onayı                | Var                                                 | Var (SOAP)                                                              | Yok         |
  | Hakediş / komisyon / kargo kesintisi | Var (cari hesap ekstresi, kargo faturası kalemleri) | Yalnızca sipariş satırındaki oranlar                                    | Yok         |

- **Güvenlik freni (ADR 0015):** Her yazma `submitAction` ile gider. Hazırlanıyor/Faturalandı bildirimi ve kargo firması değişikliği izinli (`ALLOW`); fatura linki (müşteriye ulaşan belge), ürün iptali ve iade onayı (para iadesi) her zaman onay ister (`REQUIRE_APPROVAL`). Kullanıcı ilk tıklamada işlemi kuyruğa koyar, ikinci adımda onaylar.
- **Stok:** İptal edilen paket bir sonraki senkronda `Cancelled` görünür ve mevcut kural (ADR 0019) stoğu geri ekler; kısmi iptalde Trendyol yeni bir paket açar ve kalan satırlar yeniden stoktan düşer. İade onayında satıcı "stoğa ekle" seçerse onaylanan adetler ana stoğa eklenir ve stok bir sonraki senkronda kanallara gider. Stok bir iade için yalnızca bir kez eklenir (`restocked_at`).
- **Veri modeli (migration `0008`):** `orders.account_id`, `orders.invoice_link`, `order_lines.commission_rate`; yeni tablolar `marketplace_claims`, `settlement_entries` ve `deduction_expectations`. Müşteri e-postası ve telefonu saklanmaz.
- **Senkron:** İadeler ve hakediş kayıtları `syncAccount` içinde ayrı adımlardır (`scope: "claims"`, `scope: "settlements"`); hataları ürün/sipariş senkronunu bozmaz. Hakediş son 30 günü, belgedeki 15 günlük üst sınıra göre parçalı okur. Hepsi salt okunurdur.
- **Kesinti denetimi:** `GET /api/deductions/audit` her sipariş için satış tutarını, kesilen komisyonu, kargo kesintisini ve satıcının beklentisine (`deduction_expectations`: pazaryeri başına komisyon oranı, anlaşmalı kargo bedeli, tolerans) göre beklenen tutarları gösterir. Bayraklar: beklenenden yüksek komisyon, anlaşmalı bedelden yüksek kargo, siparişe bağlanmayan kesinti faturası, iade kargo bedeli. n11 için tutar değil, sipariş satırındaki komisyon oranı karşılaştırılır.

## Değerlendirilen alternatifler

- **Hepsiburada'yı ikincil kaynaklardan yazmak:** Yanlış uç nokta canlı siparişi bozabilir; CLAUDE.md uç noktaların resmi belgeden doğrulanmasını istiyor.
- **Fatura dosyası yükleme (Trendyol `seller-invoice-file`):** Çok parçalı form gövdesi ortak HTTP istemcisinde yok; ilk sürümde link yeterli. Sonraki iş.
- **Kesintileri yalnızca öneri motorunda göstermek:** Satıcı sipariş bazında kanıt istiyor; ayrı ekran ve API daha net.

## Sonuçlar

- Satıcı Trendyol'da siparişin büyük kısmını panelden yürütebilir. n11'de kargo değişikliği, ürün iptali ve kesinti tutarları için hâlâ n11 paneli gerekir; Hepsiburada'da bütün sipariş işlemleri için Hepsiburada paneli gerekir.
- Trendyol kargo faturası kalemleri siparişe ancak fatura kesildikten sonra bağlanır; yeni siparişin kargo kesintisi birkaç gün gecikmeli görünür.
