# zingo-cli forku: `network clearnet` yaması + Zakura Common

ZKöy sunucusu, testnet gönderimleri için **forklu** bir zingo-cli build'i kullanır.
Fork GitHub'da: `github.com/Bekirerdem/zingolib` (upstream `zingolabs/zingolib`).
Yerel checkout: `Desktop\Web3-projeleri\zcash-camp\zingolib` (remote `bekir`).

| Dal | İçerik |
|---|---|
| `zkoy-dev` | upstream `dev` (7 Eyl 2026, `884d8928`, Ironwood/NU6.3 + 0.30 yığını) + `network clearnet` yaması |
| `zakura-common` | `zkoy-dev` + kripto yığını Zakura Common crate'lerine kablolanmış (**sunucunun kullandığı dal**) |

Yama upstream'e gönderilmedi.

## Neden gerekli

zingo v5'te tx gönderimi varsayılan olarak Nym mixnet'inden gider ve gönderim
hedefleri (correspondent'lar) küratörlü bir indexer rehberinden seçilir. Bu
rehber **yalnız mainnet** sunucuları içerir; testnet'te sweep "0 transmit
candidates" der ve escalation mainnet listesine düşer. Sonuç: testnet
işlemi mainnet düğümlerine gider ve her seferinde
`unknown Ironwood anchor` ile reddedilir — testnet'te mixnet gönderimi
**yapısal olarak imkânsız**.

CLI'daki `network off` çare değil: oturumu tamamen çevrimdışına alır
(indexer bağlantısı da düşer). zingolib'de clearnet gönderim rotası
(`TransmitRoute::Clearnet`) zaten var ama ona geçen `MixnetMode::SwitchedOff`
durumuna CLI'dan ulaşılamıyor (yalnız test API'si `disable_mixnet()` geçiyor).

## Ne yapıyor

Yeni `network clearnet` alt komutu `lightclient.disable_mixnet().await`
çağırır: mixnet slot'u `SwitchedOff` olur, pinlenmiş indexer bağlı kalır,
gönderimler clearnet'ten pinli sunucuya (testnet.zec.rocks) gider.
Oturum-bazlıdır; sonraki açılış mixnet duruşuna döner.

```diff
@@ pub(crate) enum NetworkSubCommand {
     Off,
+    #[command(
+        about = "Switch the mixnet off for this session: sends route over clearnet through the pinned indexer"
+    )]
+    Clearnet,
@@ async fn network_command(
+        NetworkSubCommand::Clearnet => {
+            lightclient.disable_mixnet().await;
+            Ok("Mixnet Mode: switched off (send and price-fetch use clearnet through the \
+                 configured indexer). Per-session consent; the next launch returns to the \
+                 mixnet posture."
+                    .to_string())
+        }
```

## Zakura Common kablolaması (dal `zakura-common`, 7 Eyl 2026)

Zakura Common = librustzcash'in hızlandırılmış forkları, crates.io'da `zakura-*`
adlarıyla (lib hedef adları aynı, `use` yolları değişmez). Cüzdan katmanı için
`zakura-core/wallet-libraries` → `zakura-client-backend`. Yöntem `[patch]` değil,
bağımlılık adı değiştirme; Zakura'nın kendi düğümü de böyle tüketiyor.

Değişen yerler:

- Kök `Cargo.toml` `[workspace.dependencies]`: `orchard`, `sapling-crypto`,
  `zcash_primitives`, `zcash_proofs`, `zcash_keys`, `jubjub` →
  `{ version = "=1.0.0", package = "zakura-…" }`; `zcash_client_backend` →
  `{ version = "0.1.0-rc4", package = "zakura-client-backend" }` (upstream
  rc.7 hattından çatal, zingolib'in beklediği sürüm).
- `zcash_proofs`'a `features = ["local-prover"]` (Zakura'nın varsayılanında yok,
  `default_params_folder` bu özelliğe kilitli).
- Zakura yığını `rand_core 0.10`; builder sınırındaki iki çağrı
  (`zingolib/src/wallet/migration/{parts,split}.rs`) `rand::rngs::OsRng` yerine
  `rand10::rand_core::UnwrapErr(rand10::rngs::SysRng)` kullanır
  (`rand10 = { package = "rand", version = "0.10", features = ["sys_rng"] }`).
- `zcash_pool_migration` (Ironwood göç motoru) crates.io'dan değil
  `zcash-camp/vendor/zcash_pool_migration` (rc.7 kaynağı, bağımlılıkları
  `zakura-*`'a çevrilmiş) path bağımlılığı olarak gelir; aksi hâlde crates.io
  `orchard`/`zcash_primitives` kopyası grafiğe girer ve tipler çakışır.
  Kural: `cargo metadata` çıktısında kripto crate'lerinin yalnız `zakura-*`
  sürümü görünmeli.

Ölçüm (7 Eyl, testnet, aynı cüzdan, 10k zat self-send, kanıt dahil):

| Binary | `quicksend` süresi | Senkron (aynı cüzdan) |
|---|---|---|
| `zkoy-dev` (upstream dev HEAD) | 3,5 s | 3 dk 10 s |
| `zakura-common` | **1,0 s** | 2 dk |

## NU7 yükseltmesi (5 Eki 2026, `bae97206a`)

NU7 testnet'te 4.465.026'da devreye girdi (dal ID `0x77190AD9`). Zakura 1.0.0
NU7'yi bayrak arkasında tutuyordu; **Zakura 2.2.0** testnet yüksekliğini taşıyor.
Upstream zingolib'e rebase yapılmadı (1316 commit; `clearnet` → `nakednet`
yeniden adlandırması ve sürekli senkron `zingo.ts` oturumunu bozardı), yalnız
yığın yükseltildi:

- `orchard`, `sapling-crypto`, `zcash_primitives`, `zcash_proofs`, `zcash_keys`,
  `jubjub` → `=2.2.0`; `zcash_client_backend` → `=0.1.0-rc7`.
- 2.x'te `zcash_protocol`, `zcash_address`, `zcash_transparent` de Zakura'dan
  gelir (`zakura-protocol`, `zakura-address`, `zakura-transparent`, `=2.2.0`).
  Kural aynı: grafikte `zcash_protocol` 0.10 kopyası kalmamalı.
- `config.rs` regtest eşlemesine `NetworkUpgrade::Nu7 => None` kolu.
- rc7'nin yeni `WalletWrite::notify_transaction_enhancement_not_found`'ı
  `unimplemented!()` (zcb'nin zenginleştirme döngüsünü kullanmıyoruz).
- Vendor `zcash_pool_migration` aynı yığına (`=2.2.0`, `pczt` rc4, rc7).

Kanıt: VPS'te yeni ikiliyle 0 zat memo self-send, blok 4.468.031, v6 tx, ücret
10.000 zat. Eski ikili `/home/zkoy/zingo-cli.pre-nu7`, eski cüzdan
`/home/zkoy/.zingo-testnet.pre-nu7`.

## NU8 geri taşıması (11 Ara 2026)

NU8 testnet'te 4.726.000'de devreye girdi (ZIP 280, dal ID `0x42E13092`). v5 ve
v6 işlem biçimleri geçerli kalıyor ama yeni dal ID'sini taşımak zorunda; NU7
bilen ikilinin işlemleri reddedilir.

Zakura Common'da NU8 yalnız 7.0.0-alpha hattında var (2.2.0'dan beş ana sürüm
ötede, hâlâ alfa). Oraya geçmek yerine NU8 2.2.0'a geri taşındı: ağ
yükseltmelerini adıyla sayan iki paket `zkoy-vendor/` altına alındı ve kök
`Cargo.toml`'da `[patch.crates-io]` ile yerlerine kondu.

- `zkoy-vendor/zakura-protocol` (`consensus.rs`, `local_consensus.rs`):
  `NetworkUpgrade::Nu8`, `BranchId::Nu8`, testnet yüksekliği, ana ağda `None`.
- `zkoy-vendor/zakura-primitives` (`transaction/mod.rs`, `builder.rs`): NU8'de
  önerilen biçim v6, v5 ve v6 geçerli, Ironwood kullanılabilir.
- `zingolib/src/config.rs`: regtest eşlemesine `Nu8 => None`.

**Zincir ayrışması anahtarı.** Testnet o blokta üçe ayrıldı (Zebra 8.0.0-rc.1
sürüm notu): asıl NU8 zinciri, NU8 bilmeyen düğümlerin kolu, bir de 4.727.361'de
ayrılan 8.0.0-rc.0 kolu. Açık hafif sunucular bir süre NU8 öncesi kolda kaldı (o
kolda 4.726.000'in üstünde de NU7 kuralı geçerli). Aynı ikili iki kola da
yazabilsin diye: `ZKOY_TESTNET_NU8=off` verilirse NU8 yok sayılır, verilmezse
asıl zincir izlenir.

Sunucu bunu kendisi seçer (`src/zcash/lightd.ts`, `src/zcash/zingo.ts`):

- `ZKOY_LWD` virgülle ayrılmış bir sunucu listesidir. Dakikada bir hepsi
  yoklanır. Bir sunucu ancak şu üçü tutarsa kullanılır: cevap veriyor, kendi
  ucundaki bloğu verebiliyor, NU8 diyorsa 4.726.000 ve 4.727.361. blokları asıl
  zincirinkiler. (11 Ara'da `testnet.zec.rocks` düğümünü NU8'e geçirdi ama
  lightwalletd'si yeni zincirin tek bloğunu ayrıştıramıyordu; yalnız dal ID'sine
  bakan bir denetim onu sağlam sanardı.)
- Çalışan bir NU8 sunucusu varsa o seçilir; yoksa listedeki ilk çalışan. Geçiş
  tek yönlüdür: NU8'e geçmiş cüzdan terk edilen kola geri dönmez, zincirini bekler.
- Seçilen sunucunun dalı cüzdanınkinden farklıysa kasa cüzdanı sıfırlanır
  (`rescan`) ve doğum yüksekliğinden baştan okunur (eski kolun blokları 100
  blokluk geri sarma sınırını aşar). Okuma uzun sürer ve açık sunucular uzun
  akışları keser; kaldığı yerden sürdürülür, yeniden başlatma ilerlemeyi silmez.
  O bitene kadar mühürler kuyrukta bekler, oyun etkilenmez.
- Aynı dalda kalıp zinciri değişen bir sunucuya karşı son güvence: zincir
  uyuşmazlığı gösteren hatayla üst üste üç gönderim düşerse cüzdan yine baştan
  okunur (saatte en çok bir kez).

**Baştan okumada kaybolan işlemler (13 Ara 2026, çatal `6d12a180d`).** `rescan`
cüzdanın eski işlemlerini "önce buraya bak" listesi olarak saklar. Zincir
değişince terk edilen kolda kazılmış olanlar yeni zincirde yoktur; sunucu
`GetTransaction`'a hep "bulunamadı" der ve okuma her seferinde orada biterdi
(canlıda ve yerelde aynı gün görüldü). `pepper-sync` artık önceki taramadan
devralınan bir hedef bulunamazsa onu bırakıp sürdürür; o taramanın kendi
okuduğu bloklardan çıkan bir işlem bulunamazsa hata yine hatadır
(`scan.rs`, `scan/transactions.rs`, `sync/spend.rs`).

Bu düzeltmeyle NU8 kuralıyla gönderim gerçek ağda doğrulandı: yerel deneme
cüzdanından `90953aa0…5606f8` (blok 4.741.195) ve `73ab060e…d34eed` (blok
4.741.196), ikisi de v6, dal ID `0x42E13092`.

Durum `ZKOY_WALLETS_ROOT/chain-branch.json` içinde durur; dışarıdan `/stats`
üzerinde `branch`, `lightServer`, `walletRebuilding` alanlarıyla görünür.

Terk edilen kola yazılmış oyunlar `bun tools/reseal.ts <KOD>` ile yeniden
mühürlenir (memo'lar aynı, `gameroot` değişmez, txid'ler yenilenir).

## Yeniden derleme

```powershell
$env:PROTOC = "C:\Users\l3eki\Desktop\Web3-projeleri\zcash-camp\tools\protoc\bin\protoc.exe"   # yoksa lightwallet-protocol build-script düşer
cd C:\Users\l3eki\Desktop\Web3-projeleri\zcash-camp\zingolib
git checkout zakura-common
cargo build --release -p zingo-cli     # incremental ~2-3 dk, temiz ~15 dk
```

Sunucu binary'yi `target/release/zingo-cli.exe`'den alır; `ZINGO_BIN` ortam
değişkeniyle başka bir sürüme (ör. `zingo-cli-devhead.exe`) döndürülür.

## Senkron işareti (dev HEAD)

Yeni sürüm senkron bitişini yalnız `tracing` ile bildirir: sunucu zingo-cli'yi
`RUST_LOG=info` ile açar ve stderr'de `SYNC_SPAN=close` (ya da
`Sync successfully shutdown`) görünce gönderir. Bu olmadan oturum
`ZKOY_SYNC_WAIT_MS` (120 s) boyunca boşuna bekler.

## Sunucunun kullanım şekli

Gönderim, ops cüzdanında piped interaktif oturumla yapılır
(`src/zcash/zingo.ts`):

```
network clearnet
quicksend '[{"address":"utest1...","amount":10000,"memo":"{\"v\":1,...}"}]'
quit
```

Doğrulanmış örnek (17 Ağu): txid
`0215f72bd1c930250000d8d966e5fc5d857e60c513703ada9436c1e6fecb065c`,
clearnet üzerinden testnet.zec.rocks, memo mempool'dan okundu.

## Sunum notu (dürüstlük)

Mixnet katmanı testnet rehber eksiği yüzünden devre dışı; mainnet'te aynı kod
mixnet'ten gider. "İki katmanlı gizlilik" anlatısı mainnet için doğru,
testnet demosunda IP katmanı clearnet — saklamıyoruz, söylüyoruz.
