# PazarEntegra 360

[![CI](https://github.com/yarayisli/pazarentegra360/actions/workflows/ci.yml/badge.svg)](https://github.com/yarayisli/pazarentegra360/actions/workflows/ci.yml)

Trendyol, Hepsiburada, N11 ve ikas satıcıları için e-ticaret işletim sistemi: sipariş yönetimi, katalog ve stok/fiyat eşitleme, iade, hakediş denetimi, müşteri soruları ve AI asistanı.

> **Durum:** MVP. Trendyol, n11 ve Hepsiburada hesapları API anahtarlarıyla bağlanır; ürünler ve siparişler tek panele çekilir, bir kanaldaki satış ana stoğu düşürüp diğer kanallara gönderilir. Ürün ve sipariş dışındaki ekranlar hâlâ demo verisiyle çalışır (`?demo=1` tüm ekranları demo verisiyle açar). Hepsiburada uç noktaları resmi dokümandan doğrulanamadı, bkz. [docs/pazaryerleri/hepsiburada.md](docs/pazaryerleri/hepsiburada.md). Yol haritası için [milestone'lara](https://github.com/yarayisli/pazarentegra360/milestones) bakın.

## Kurulum

Gereksinim: Node.js 22+

```bash
git clone https://github.com/yarayisli/pazarentegra360.git
cd pazarentegra360
npm install
cp .env.example .env    # isteğe bağlı, aşağıya bakın
npm run dev
```

Uygulama http://localhost:3000 adresinde açılır. API ve arayüz aynı porttan sunulur. Giriş için PostgreSQL gerekir: `docker compose up -d && npm run db:migrate`, ardından arayüzde "Kayıt ol" ile hesap oluşturun (her kayıt kendi tenant'ını açar).

### Pazaryeri bağlama

1. `CREDENTIALS_ENCRYPTION_KEY` ayarlı olsun (aşağıdaki tablo), sunucuyu ve isteğe bağlı olarak worker'ı (`npm run worker`) başlatın.
2. Arayüzde **Ayarlar → Pazaryeri API Anahtarları** bölümüne bilgileri girin ve bağlantıyı test edin. Test, pazaryerine tek bir salt okunur ürün isteği atar; hiçbir şey yazmaz.
   - **Trendyol:** Satıcı ID, API Key, API Secret (satıcı paneli → Hesap Bilgilerim → Entegrasyon Bilgileri).
   - **Hepsiburada:** Merchant ID ve servis anahtarı (satıcı paneli → Bilgilerim → Entegrasyon → Entegratör Bilgileri); varsa entegratör adı.
   - **n11:** App Key ve App Secret (n11 satıcı paneli, API hesabı).
3. Üst bardaki senkron butonu (veya `POST /api/sync`) ürünleri ve son 7 günün siparişlerini çeker. İlk senkron stoğu değiştirmez; sonraki senkronlarda yeni siparişler ana stoğu düşürür ve stok bütün bağlı kanallara gönderilir. Worker çalışıyorsa bu işlem 15 dakikada bir kendiliğinden yapılır.
4. Stoğu 0'a çekmek ve büyük fiyat düşüşleri **Onay Kuyruğu**'nda onay bekler (ADR 0015). Panelden stoğu 0'a çekme reddedilirse ana stok eski değerine döner ve diğer kanallardaki aynı bekleyen istekler kapanır.

### Ortam değişkenleri

| Değişken                     | Zorunlu | Açıklama                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GEMINI_API_KEY`             | Hayır   | AI asistanı ve müşteri cevabı önerisi için. Yoksa AI uç noktaları "yapılandırılmadı" bilgisi döner (uydurma yanıt yok).                                                                                                                                                                                           |
| `GEMINI_MODEL`               | Hayır   | Gemini model adı (varsayılan `gemini-2.5-flash`).                                                                                                                                                                                                                                                                 |
| `DATABASE_URL`               | Hayır*  | PostgreSQL bağlantısı. Varsayılan `docker-compose.yml`'deki yerel veritabanıdır. *DB komutları için gerekir.                                                                                                                                                                                                      |
| `APP_URL`                    | Hayır   | Uygulamanın yayınlandığı adres.                                                                                                                                                                                                                                                                                   |
| `LOG_LEVEL`                  | Hayır   | `pino` log seviyesi (`info` varsayılan). Loglar JSON; her satırda `requestId`.                                                                                                                                                                                                                                    |
| `CREDENTIALS_ENCRYPTION_KEY` | Evet**  | Pazaryeri kimlik bilgilerini şifrelemek için 32 baytlık anahtar (base64 veya 64 hex). **Üretimde (`NODE_ENV=production`) yoksa/geçersizse sunucu başlamaz; geliştirmede ayarlanmazsa `/api/marketplace-accounts` 503 döner. Üretim: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |

## Komutlar

| Komut                                     | Açıklama                                                                                  |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- |
| `npm run dev`                             | Geliştirme sunucusu (API + Vite)                                                          |
| `npm run lint`                            | TypeScript tip kontrolü + ESLint                                                          |
| `npm run format`                          | Prettier ile biçimlendirir (`format:check` yalnızca denetler)                             |
| `npm test`                                | Testleri çalıştırır                                                                       |
| `npm run test:watch`                      | Testleri izleme modunda çalıştırır                                                        |
| `npm run test:coverage`                   | Kapsam raporu                                                                             |
| `npm run build`                           | Arayüzü ve sunucuyu `dist/` altına paketler                                               |
| `npm start`                               | Paketlenmiş uygulamayı çalıştırır                                                         |
| `npm run worker`                          | Arka plan iş kuyruğu worker'ı (pg-boss; cron ve işler burada çalışır, PostgreSQL gerekir) |
| `docker compose up -d`                    | Yerel PostgreSQL 16'yı başlatır                                                           |
| `docker compose --profile app up --build` | Üretim benzeri: db + migrate + app + worker (bkz. docs/dağıtım.md)                        |
| `npm run db:generate`                     | Şema değişikliğinden migration üretir (`server/db/migrations/`)                           |
| `npm run db:migrate`                      | Migration'ları uygular                                                                    |
| `npm run db:seed`                         | Demo tenant'ı `mockData.ts` verisiyle doldurur                                            |

## Mimari

```
server/index.ts     Giriş noktası (Vite middleware / statik dosya + listen)
server/app.ts       createApp(): Express uygulaması, router'ların bağlanması
server/config.ts    Çalışma zamanı yapılandırması
server/routes/      HTTP rotaları (health, auth, orders, webhooks, ai, integrations, marketplaceAccounts, catalog, jobs, pendingActions, audit)
server/middleware/  requireAuth (#8), requestContext (requestId + log), validate (zod), errorHandler (#6)
server/services/    İş mantığı (event store, mutabakat, AI, katalog senkronu)
server/integrations/ Pazaryeri adaptörleri (trendyol, hepsiburada, n11; ikas henüz yok), testing/ altında sahte API'ler
server/db/          Drizzle şeması, migration'lar, seed (#7)
server/jobs/        pg-boss iş kuyruğu: iş tanımları, kayıt defteri, worker (#11)
src/                React arayüzü
  components/       Ekranlar
  data/mockData.ts  Demo verisi
  types.ts          Ortak tipler
```

Katalog API'si (ADR 0019): `GET /api/products`, `GET /api/orders`, `PUT /api/products/:id/stock`, `PUT /api/products/:id/price`, `POST /api/marketplace-accounts/:id/sync`, `POST /api/sync`.

Müşteri soruları ve öneriler (ADR 0020): `GET /api/questions?status=WAITING`, `POST /api/questions/:id/draft` (AI taslağı; `GEMINI_API_KEY` yoksa kural tabanlı), `POST /api/questions/:id/answer` (yanıtı onay kuyruğuna koyar; müşteriye ancak `POST /api/pending-actions/:id/approve` ile gider), `GET /api/ai/suggestions` (`?summary=1` ile Gemini özeti). Sorular Trendyol ve n11 için okunur; n11 soru listesi dakikada bir okunabilir. Hepsiburada soruları henüz desteklenmiyor.

Sipariş işlemleri, iadeler ve kesinti denetimi (ADR 0021): `GET /api/order-operations` (pazaryeri başına desteklenen işlemler ve kargo kodları), `POST /api/orders/:id/operations` (`PICKING`, `INVOICED`, `CARGO_PROVIDER`, `INVOICE_LINK`, `CANCEL_LINES`; fatura linki ve iptal önce onay kuyruğuna düşer), `GET /api/claims`, `POST /api/claims/:id/approve` (`{ restock }`; her zaman onay ister), `GET /api/deductions/audit`, `GET`/`PUT /api/deductions/expectations`. Trendyol'da bütün işlemler, n11'de Hazırlanıyor bildirimi, fatura linki ve iade onayı var; Hepsiburada'da henüz hiçbiri yok. Kesinti denetimi salt okunurdur.

Platformlar (ADR 0022): `GET /api/platforms` bağlanabilen her platformu, bağlantı alanlarını ve neyi desteklediğini verir; Ayarlar > Pazaryeri API Anahtarları ekranındaki "Bütün platformlar" bölümü bu listeden çizilir. Şu an Trendyol, Hepsiburada, n11, Amazon (SP-API, Türkiye), idefix ve ikas var. Yeni platform eklemek için `server/integrations/<platform>/` altına `adapter.ts` ve `platform.ts` yazıp `platforms.ts` listesine eklemek yeterli; ayrıntılar `docs/pazaryerleri/<platform>.md` dosyalarında.

Mimari kararlar [`docs/adr/`](docs/adr/) altında, pazaryeri bilgileri [`docs/pazaryerleri/`](docs/pazaryerleri/) altındadır.

Üretim dağıtımı (Dockerfile, API + worker + migration, env değişkenleri): [`docs/dağıtım.md`](docs/dağıtım.md).

Hedef mimari: tek kod tabanında API ve worker süreçleri, PostgreSQL, her pazaryeri için ortak arayüzü uygulayan adaptörler. Ayrıntılar [CLAUDE.md](CLAUDE.md) dosyasında.

## Katkı

Geliştirme GitHub issue'ları üzerinden yürür; `agent-ready` etiketli görevler otomatik ajanlar tarafından alınır. Kurallar, iş akışı ve "done" tanımı [CLAUDE.md](CLAUDE.md) dosyasındadır. Her PR'da CI yeşil olmalıdır: tip kontrolü, testler ve kapsam eşiği, build, sızan secret taraması (gitleaks) ve CodeQL güvenlik taraması.
