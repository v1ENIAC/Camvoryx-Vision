# Camvoryx hata raporları

Gateway yalnızca yapılandırılan Camvoryx hesabından otomatik rapor kabul eder. SMTP kullanılamadığında raporlar SQLite kuyruğunda tutulur.

Gateway dizininde Docker Compose’u çalıştıran yöneticiye ait, yalnızca onun okuyabildiği bir `reports.env` dosyası oluşturun.

```dotenv
CAMVORYX_REPORT_ACCOUNT=
CAMVORYX_REPORT_TO=
CAMVORYX_SMTP_HOST=
CAMVORYX_SMTP_PORT=465
CAMVORYX_SMTP_FROM=
CAMVORYX_SMTP_USER=
CAMVORYX_SMTP_PASSWORD=
```

SMTP bağlantısı 465 üzerinde TLS, 587 üzerinde STARTTLS kullanır. SMTP kullanıcısından farklı bir gönderen adresi seçerseniz servis sağlayıcının o adres için gönderim izni gerekir. Kimlik bilgilerini sunucuda tutun. Yapılandırmayı güncelledikten sonra `docker compose up -d --force-recreate gateway` ile yalnızca Camvoryx Gateway’i yeniden oluşturun.

E-postanın konusu uygulama rolüne göre `Camvoyrx-Vision` veya `Camvoyrx-Watcher` olur. Her e-postada bir metin logu bulunur. Rapor, posta sunucusu kabul verdikten sonra kuyruktan kaldırılır.
