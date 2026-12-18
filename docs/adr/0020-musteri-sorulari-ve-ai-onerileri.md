# ADR 0020: Müşteri soruları, yapay zeka yanıt taslağı ve kural tabanlı öneriler

- **Durum:** Kabul edildi
- **Tarih:** 2026-12-18
- **İlgili:** ADR 0013, ADR 0014, ADR 0015, ADR 0016, ADR 0019

## Bağlam

MVP'de ürün, sipariş ve stok gerçek veriye bağlandı (ADR 0019), ancak müşteri soruları ekranı sahte veriyle çalışıyordu ve "AI taslağı" başarısız olunca ürün hakkında doğrulanmamış vaatler (orijinallik, garanti, kargo saati) içeren sabit bir metin yazıyordu. Satıcı, soruları tek panelden yanıtlamak ve günün işlerini gösteren basit öneriler istiyor. Müşteriye mesaj göndermek CLAUDE.md'ye göre insan onayı olmadan yapılamaz.

## Kararlar

- **Adaptörler:** Trendyol (`qna/sellers/{sellerId}/questions/filter` ve `.../answers`, REST) ve n11 (ProductService `GetProductQuestionListRequest` / `SaveProductAnswerRequest`, SOAP) için `fetchQuestions` ve `answerQuestion` eklendi. Ayrıntılar ve kaynaklar `docs/pazaryerleri/`. Hepsiburada'nın belgesi doğrulanamadığından soru desteği yok. `MarketplaceQuestion` ürün adı, ürün kimliği, müşteri adı ve `CLOSED` durumuyla genişledi; `fetchQuestions` isteğe bağlı `status` alır.
- **SOAP:** Yeni bağımlılık yerine `server/integrations/n11/soap.ts` içinde küçük bir zarf oluşturucu ve düz metin taramalı (regex geri izlemesi olmayan) okuyucu var. Ortak HTTP istemcisine ham gövde için `rawBody` seçeneği eklendi.
- **Veri modeli:** `marketplace_questions` tablosu (migration `0007_marketplace_questions`): hesap + dış kimlik tekil; durum `WAITING | ANSWERED | CLOSED`; ürünle eşleşme (pazaryeri ürün kimliği, yoksa tekil ürün adı); bekleyen onay kaydına bağlantı (`pending_action_id`). Müşteri e-postası saklanmaz.
- **Senkron:** Soru okuma `syncAccount` içinde ayrı bir adımdır (`scope: "questions"` ile tek başına da çalışır); hatası `questionsError` olarak döner ve ürün/sipariş senkronunu başarısız saymaz. n11 için hesap başına dakikada en fazla bir liste isteği (bellekte tutulur) ve `OPEN`/`CLOSED` sırayla okunur. Yanıtlanmış bir soru geç gelen bir okumayla tekrar "bekliyor"a dönmez.
- **Yanıt akışı:** `POST /api/questions/:id/answer` yanıtı pazaryerinin karakter sınırına göre doğrular ve `submitAction(ANSWER_QUESTION)` ile onay kuyruğuna koyar; güvenlik freni bu işlemi her zaman onaya bağlar. Aynı soru için bekleyen ikinci yanıt reddedilir. Onaydan sonra (`/api/pending-actions/:id/approve`) yanıt gönderilir ve soru yerelde `ANSWERED` olur. Arayüz yanıtı kuyruğa koyduktan sonra "şimdi gönderilsin mi?" diye sorar; hayır denirse Onaylar ekranında bekler. Denetim kaydına `question.answer.submit` yazılır.
- **Taslak:** `POST /api/questions/:id/draft` hiçbir şey göndermez. `GEMINI_API_KEY` varsa Gemini'ye yalnızca soru ve sistemdeki ürün bilgisi (ad, kullanılabilir stok, kanal fiyatı) verilir; talimat, verilmeyen bilgiyi uydurmamasını ister. Anahtar yoksa ya da Gemini hata verirse anahtar kelimeye dayalı, vaat içermeyen kural tabanlı taslak döner (`source: "rules"`). Tenant başına dakikada 20 istek.
- **Öneriler:** `GET /api/ai/suggestions` yalnızca tenant'ın verisinden 8 kural hesaplar: senkron hatası, 6 saattir senkron yok, 24 saattir hazırlanmayan sipariş, satışta olup stokta olmayan ürün, son 7 günün satış hızına göre bir haftadan kısa stok, bekleyen müşteri sorusu (2 günden eskiyse acil), bekleyen onaylar, kanallar arası %15'i aşan fiyat farkı. `?summary=1` ve anahtar varsa Gemini bu listeyi en fazla 3 maddelik plana çevirir, yeni rakam eklememesi istenir. Copilot da aynı önerileri bağlam olarak alır. Arayüzde Siparişler ekranının üstünde "Günün önerileri" paneli var.

## Değerlendirilen alternatifler

- **Yanıtı onaysız göndermek:** CLAUDE.md'deki "müşteriye mesaj insan onayı olmadan gönderilmez" kuralına aykırı.
- **SOAP kütüphanesi (ör. `soap`):** iki işlem için büyük bir bağımlılık ve WSDL'i çalışma zamanında indirmeyi gerektirir; elle yazılmış zarf yeterli ve test edilebilir.
- **Önerileri tamamen Gemini'ye bırakmak:** anahtar olmadan çalışmaz, rakam uydurma riski taşır ve her açılışta maliyet doğurur. Kurallar ücretsiz ve doğrulanabilir; Gemini yalnızca isteğe bağlı özet.

## Sonuçlar

- n11 soru listesi dakikada bir sınırlı olduğundan yeni sorular en fazla bir senkron turu gecikmeyle görünür. 14 günden eski ve n11 panelinden yanıtlanmış sorular "bekliyor" kalabilir; yanıtlanmaya çalışılırsa n11 hatası onay kaydında görünür.
- Hepsiburada soruları resmi belge doğrulanınca eklenecek.
