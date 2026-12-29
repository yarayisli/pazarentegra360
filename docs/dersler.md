# Dersler

İncelemede reddedilen veya sonradan hata çıkaran her hata tipi buraya bir madde olarak eklenir. Geliştirici her işe başlamadan bu dosyayı okur.

Format: `- **Kısa başlık** (#PR): Yanlış olan. Doğrusu.`

Aynı ders zaten varsa yenisini ekleme; mevcut maddeye PR numarasını ekle.

## Test

- **Testler ortak durumu paylaşmasın** (#33): Modül düzeyindeki bellek içi depolar testler arasında sızar. Uygulamayı bir fabrika fonksiyonuyla (`createApp()`) kur ve her testte yeni örnek oluştur.

## Güvenlik

- **Parola KDF parametreleri OWASP alt sınırında olmalı** (#39): scrypt N=2^14,p=1 ile kullanıldı. Parola hash parametrelerini OWASP Password Storage Cheat Sheet'teki minimumdan (scrypt: N=2^17,r=8,p=1 veya eşdeğeri N=2^14,r=8,p=5) seç ve testle kilitle.

- **İstek gövdesinden gelen anahtarlarla nesneye yazma** (#40): `out[k] = v` ile kullanıcı anahtarları kopyalandı (CodeQL remote property injection). İzinli alanları beyaz listeyle oku; yetkilendirme yapan her yeni rotaya `express-rate-limit` ekle.

## Arayüz

- **Sunucu yanıtının sonucunu oku** (#72): 200 dönen bir işlemin sonucu gövdedeki durum alanında (ör. `FAILED`) olabilir; başarı toast'unu HTTP koduna göre değil, dönen kaydın durumuna göre göster.

## Pazaryeri entegrasyonu

- **Varyantlar aynı stok kodunu paylaşabilir** (#85): Ürün eşleştirmesi barkod bulunamayınca stok koduna düştü; aynı modelin bedenleri tek ürüne yazıldı. Barkodu olan kalemi yalnızca barkodla eşleştir; stok koduna yalnızca barkodu olmayan kanalda (Hepsiburada) bak.
- **Kanala stok gönderimi yeniden denenebilir olmalı** (#85): Gönderim yalnızca bu çalışmada gelen yeni siparişlerden hesaplandı; hata olunca bir daha denenmedi. Ana stoğu değişen ürünü işaretle (`stock_push_due`), işareti ancak tüm kanallar aldıktan sonra kaldır.
- **Onay bekleyen stok eski değeri geri yazmasın** (#85): Sıfır stok onayı beklerken stok yenilendi, sonra eski onay 0'ı gönderebiliyordu. Aynı kayıt için daha yeni bir değer gelince eski bekleyeni kapat (EXPIRED); sıfır güncellemelerini diğerlerinden ayrı gönder.
- **İptal stoğu geri vermeli** (#85): İptal edilen siparişin düştüğü stok geri eklenmedi. Siparişin stok düşüp düşmediğini sakla (`stock_applied`) ve yalnızca düştüyse geri ver.
- **Stok azaltımı tek SQL ifadesiyle** (#85): Oku-yaz ayrı yapılınca eş zamanlı iki senkron bir satışı kaybetti. `GREATEST(0, total_stock - n)` ile tek ifadede yaz.
- **Kimlik bilgisi değişince hesap baştan test edilir** (#85): Satıcı ID'si değişen hesap bağlı kaldı ve başka mağazanın siparişleri yeni satış sayıldı. Kimlik alanı değişince durumu DISCONNECTED yap, senkron geçmişini sıfırla.

## Diğer

- **Yeni bağımlılık = ADR** (#37): CI/CodeQL'i geçmek için bile olsa yeni npm paketi ADR'siz eklendi. Paket eklemeden önce docs/adr/ altına kısa bir ADR yaz ve aynı PR'a koy.
- **Davranış değişikliğini açıklamada belirt** (#37): "Davranış değişmedi" denen bir refactor PR'ına sonradan 429 rate limit eklendi. Sonradan eklenen commit davranışı değiştiriyorsa PR açıklamasını güncelle.
