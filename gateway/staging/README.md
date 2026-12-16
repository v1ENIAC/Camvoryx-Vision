# Camvoryx Ubuntu staging

Staging, `camvoryx-staging` adlı Compose projesinde çalışır. Gateway `127.0.0.1:18742` üzerinden dinler ve `camvoryx-staging_accounts` veri alanını kullanır. Hesaplar, cihazlar, loglar ve ölçümler staging’de saklanır.

Gateway kaynaklarını `staging` klasörüyle birlikte `/opt/camvoryx-staging` konumuna kurun. Bu dizinde aşağıdaki komutlarla gateway’i başlatın ve staging Nginx ayarlarını uygulayın.

```sh
docker volume create camvoryx-staging_accounts
docker compose -f staging/compose.yaml up -d --build --wait
python3 staging/install-nginx.py
```

Camvoryx proje satırı, üyeler panelinin mevcut proje seçicisine Nginx üzerinden eklenir. Camvoryx çalışma alanı ve API yolları staging web konteynerinin dosya sisteminden bağımsızdır. Coven konteyneri yeniden oluşturulurken bu kurulum korunur.

Tanılama paneli `/camvoryx-api/diagnostics` yolundadır. Tanılama sahibi staging’deki `izleyici` hesabıdır. Bu hesabı staging’de ayrıca oluşturun. Dışarıdan kayıt ve tanılama yolları staging’in mevcut HTTP Basic korumasını kullanır. Staging hesabı yerel `127.0.0.1:18742/camvoryx-api/register` yolundan da hazırlanabilir. E-posta göndericisi staging’de yapılandırılmamıştır ve test raporları staging kuyruğunda kalır.

Vision ve Watcher staging derlemelerinde `-PcamvoryxGateway=https://oracle-staging.projecttienediagadv.net.tr/camvoryx-api` kullanın. GitHub APK’ları üretim sunucusuna bağlanır.

Canlı üyeler paneline aynı proje satırını eklemek için `install-nginx.py`, `panel-link.js` ve `workspace.html` dosyalarını `/opt/camvoryx-gateway/navigation` dizinine kurup `python3 /opt/camvoryx-gateway/navigation/install-nginx.py --production` komutunu çalıştırın. Bu işlem canlı Camvoryx Gateway yönlendirmesini kullanır.
