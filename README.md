# Camvoryx Vision

Android 11 ve sonrası için Camvoryx yayıncı uygulaması. Kullanıcının HTML prototipi, yerel Android arayüzünde kullanılır. Android katmanı kamera, mikrofon, hesap, izin, APK güncelleme ve paylaşım işlemlerini yürütür.

## Android derlemesi

JDK 17 veya 21 ve Android SDK 35 ile `./gradlew :app:assembleDebug` çalıştırılır. Telefon paketi için `-PcamvoryxPhoneApk` geçirildiğinde ARM64 ve ARMv7 kitaplıkları paketlenir. Varsayılan sunucu URL’si `https://projecttienediagadv.net.tr/camvoryx-api`. Başka bir HTTPS sunucusu için `-PcamvoryxGateway=…` kullanılabilir.

`tools/import-prototype.mjs`, verilen HTML prototipinden arayüz dosyalarını üretir. Paket içinde stiller, fontlar ve seçilebilir arka plan görselleri yer alır. Tailwind 3.4.17, `tools/tailwind.cjs` ve `tools/tailwind.css` ile yerel CSS’yi üretir.

## Vision yaşam döngüsü

1. **Yayını başlat** kamerayı seçer ve Ubuntu’ya WebSocket bağlantısını açar. Kamera yakalama, mikrofon ve video kodlama bekleme sırasında çalışmaz.
2. Yetkili bir Watcher’ın WebRTC bağlantısı kurulduğunda kamera açılır. Son doğrudan bağlantı ayrıldığında yakalama durdurulur.
3. Kamera seçimi normal görüş açısına yakın ön veya arka lensi tercih eder. Kamera2, desteklendiğinde 1× ve sensörün tam aktif alanını kullanır. Çıkış boyutu sensörün en-boy oranına göre seçilir. Kodlama için küçültme oranı iki eksene eşit uygulanır.
4. Pil yüzdesi ve şarj durumu Vision hazır olduğunda ve değer değiştiğinde gönderilir. Aktif izleyiciler aynı bilgiyi WebRTC veri kanalından da alabilir.

## Bağlantı sunucusu

`gateway/` hesabı, beş cihaz sınırını, çevrimiçi yayıncı durumunu ve WebRTC sinyalleşmesini sağlar. Görüntü ve ses doğrudan istemciler arasında akar. Sunucuya Docker Compose ile kurulabilir. `camvoryx.nginx.conf` mevcut HTTPS sanal sunucusunda yalnızca Camvoryx yolunu gateway’e yönlendirir. Yerel doğrulama için `cd gateway && npm ci && npm test` çalıştırılır.

- `POST /camvoryx-api/register` ve `/login` için `username`, `password`, UUID `deviceId`, `name` ve `role` gönderilir. Rollerin değerleri `vision` ve `watcher`. Sonuçta cihaz oturum belirteci döner.
- `GET /camvoryx-api/signal` WebSocket açılışında `Authorization: Bearer <token>` kullanılır. Watcher, `devices` mesajındaki aynı hesaba ait Vision cihazlarını alır.
- Watcher `{"type":"watch","deviceId":"…","quality":"sd"}` gönderir. Gateway iki tarafa `session` ve aynı `id` döndürür. Watcher video için `recvonly` transceiver açar. Ses gerekiyorsa ses için de `recvonly` kullanır. Sinyaller `offer`, `answer`, `ice` ve `end` mesajlarıyla aynı oturum kimliğine bağlanır.
- P2P veri kanalı için Watcher tekliften önce `camvoryx` adlı kanal açar. Vision, `{"type":"battery","percent":66,"charging":true}` biçiminde durum gönderir. Ölçüm yoksa `percent` değeri `null`. Son bilinen bilgi `devices` ve `session` mesajlarında da bulunur.
- Vision 0.2.0, veri kanalında `flash`, `listen` ve `talk` komutlarını Boolean `enabled` alanıyla alır. `quality` komutunun `quality` alanı `sd` veya `hd` olur. `controls` yanıtı mevcut yetenekleri, etkin durumları ve Vision’ın kullandığı kalite grubunu bildirir. Watcher iki yönlü ses için `sendrecv` müzakeresi yapar. Vision ortam mikrofonunu ancak yerel ayar izin veriyorsa ve en az bir izleyici dinliyorsa açar.
- Watcher, görüntüyü gösterirken görüntü oranını koruyarak sığdırır. Bu davranış Vision’ın ilettiği tam kadrajın izleme alanında korunmasını sağlar.

## Canlı tanılama ve yayın kontrolü

Yapılandırılmış tanılama hesabıyla panelden Vision cihazının RAM ölçümleri, logları ve yayın ayarları açılır. Vision 0.2.9 ve sonrasında bağlantı tipi, SD ve HD çözünürlükleri ve FPS değerleri aktif yayında uygulanabilir. Kamera ve mikrofon değişikliği için oturumun kapanması gerekir. Mikrofon izni ve kullanımı önce Vision’da etkinleştirilir.

**Yayını duraklat** izleyicileri ayırır ve Vision’ı Ubuntu’ya bağlı tutar. **Yayına izin ver** cihazı yeniden izlenebilir yapar. Kamera, bir izleyici bağlandığında açılır.

**Pil Tasarrufu Modu** Vision 0.2.10’dan itibaren uygulamanın Ayarlar sekmesinden veya tanılama panelinden açılıp kapatılabilir. Açıkken SD en fazla 8 FPS, HD en fazla 6 FPS kullanır. HD, seçili kademeler uygunsa 720p ile sınırlanır. Yalnızca 720p üzeri HD kademeleri seçiliyse bunların en düşüğü kullanılır. Mod açıkken kalite ayarları saklanır ve kapatıldığında normal yayın sınırları yeniden uygulanır.

## GitHub güncellemesi

Vision, `v1ENIAC/Camvoryx-Vision` deposundaki son kararlı GitHub Release’i kullanır. Sürüme imzalı Vision APK’sı ve `vision-update.json` yüklenir. Manifest `packageName`, artan `versionCode`, `versionName`, doğrudan GitHub `apkUrl` ve `sha256` alanlarını içerir. Uygulama paketi indirdikten sonra özeti, paket kimliğini, sürüm numarasını ve imzayı denetler.
