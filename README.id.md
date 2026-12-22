# MT5 Web untuk Linux ARM64

[English](README.md) | **Bahasa Indonesia**

## Tentang

Proyek ini menjalankan terminal MetaTrader 5 resmi di server Linux ARM64, dalam satu container Docker, lengkap dengan halaman web dan API. Kamu bisa trading, melihat grafik, menjalankan backtest, dan menjalankan Expert Advisor dari browser di komputer atau ponsel.

MT5 adalah program Windows untuk x86_64. Container menjalankannya dengan [Hangover](https://github.com/AndreRH/hangover) (Wine untuk ARM64 dengan emulator). `mt5d`, daemon yang ditulis dengan Rust, menyalakan satu terminal untuk setiap akun MT5 serta menyajikan halaman web dan API.

Order dan Expert Advisor live hanya berjalan di **akun demo**, dan hanya setelah kamu menyalakan trading. Proyek ini tidak berafiliasi dengan MetaQuotes.

## Tampilan

Akun, harga, dan hasil di gambar ini hanya contoh.

![Halaman trading dengan watchlist, grafik candle beserta indikator, form order, posisi terbuka, dan pending order](docs/images/trading-id.png)

| Strategy Tester | Expert Advisor live |
|---|---|
| ![Hasil backtest dengan angka dan kurva saldonya](docs/images/tester-id.png) | ![Tiga Expert Advisor yang berjalan, dengan input dan lognya](docs/images/experts-id.png) |

**Di ponsel**

<img src="docs/images/phone-id.png" width="600" alt="Grafik dengan form order, dan daftar posisi terbuka, di ponsel">

## Fitur

**Halaman trading**
- Harga langsung, watchlist, dan grafik candle dengan semua 21 timeframe MT5.
- 23 indikator, misalnya Moving Average, Bollinger Bands, Ichimoku, RSI, MACD, dan VWAP, dengan setelan dan warna masing-masing.
- Order market, limit, dan stop dengan SL dan TP, serta trading sekali klik setelah kamu menyetujuinya sekali.
- SL dan TP bisa digeser di grafik, dengan perkiraan hasil di samping garisnya.
- Tutup semua posisi, yang untung saja, atau yang rugi saja.
- Histori posisi yang sudah tutup, dengan hasil bersih per periode.
- Bahasa Inggris dan Indonesia, tema terang dan gelap, serta tampilan khusus ponsel.

**Expert Advisor**
- Unggah file `.mq5` atau `.ex5`. MT5 mengompilasinya, dan halaman menampilkan error per baris.
- Backtest dengan empat model harga: kurva saldo, angka laporan MT5, daftar deal, unduhan CSV, dan perbandingan dua tes.
- Sampai 5 Expert Advisor live per akun, lengkap dengan log. Semuanya bisa mengirim order bersamaan; kamu memberi izin untuk setiap EA. Satu tombol menghentikan semuanya.

**Akun dan server**
- Pengguna web dengan password masing-masing. Setiap pengguna hanya melihat akun MT5 miliknya.
- Satu terminal terpisah untuk setiap akun MT5, dengan batas per pengguna dan batas untuk seluruh server.
- Password MT5 dipakai sekali untuk masuk dan tidak disimpan.
- Setelah 10 login web yang gagal dari satu alamat dalam 10 menit, alamat itu harus menunggu.
- API REST dan WebSocket untuk semua yang bisa dilakukan di halaman web: lihat [docs/API.md](docs/API.md).

## Kebutuhan

| | Minimum, 1 akun MT5 | Disarankan, 3 akun MT5 | Setiap akun tambahan |
|---|---|---|---|
| **CPU** | 3 core | 4 core | sekitar 0,25 core |
| **RAM** | 4 GB | 8 GB | sekitar 1,1 GB |
| **Disk** | 20 GB kosong | 30 GB kosong | sekitar 1 GB, lebih besar kalau data harganya banyak |

Kolom terakhir berasal dari pengukuran akun yang tersambung tanpa Expert Advisor dan backtest. Selama berjalan, backtest butuh CPU, RAM, dan disk lebih banyak. Dua kolom lainnya adalah perkiraan dari angka itu, dengan ruang untuk proses build dan sistem.

| | Yang diperlukan |
|---|---|
| **Prosesor** | ARM 64-bit, misalnya Ampere, AWS Graviton, atau Apple Silicon. x86_64 tidak bisa dipakai |
| **Kernel** | Ukuran page 4096. Cek dengan `getconf PAGESIZE` |
| **Software** | Docker dengan plugin Compose, atau panel yang sudah menyertakannya, misalnya Easypanel atau Coolify |

`compose.yaml` membatasi container ke 3 CPU (`cpus`) dan RAM 6 GB (`mem_limit`). Docker menolak menjalankannya di server dengan CPU kurang dari nilai `cpus`. Untuk lebih dari 4 akun, naikkan `mem_limit` dan `MT5D_MAX_ACCOUNTS`.

## Setelan

| Variabel | Arti | Bawaan |
|---|---|---|
| `MT5D_TOKEN` | **Wajib.** Password web untuk pengguna `admin`, minimal 16 karakter. Buat dengan `openssl rand -hex 24` | |
| `MT5_TRADING` | `1` mengizinkan order di akun demo, dari halaman web dan dari Expert Advisor | `0` |
| `MT5D_SYMBOLS` | Simbol awal di watchlist, dipisah koma, dengan nama persis seperti di broker | kosong |
| `MT5D_MAX_ACCOUNTS_PER_USER` | Jumlah akun MT5 untuk setiap pengguna web | `1` |
| `MT5D_MAX_ACCOUNTS` | Jumlah terminal yang berjalan bersamaan, untuk semua pengguna | `3` |

Akun MT5 tidak diisi di sini. Kamu menambahkannya lewat halaman web.

## Pemasangan

Image proyek ini belum dipublikasikan, jadi semua cara di bawah membangunnya dari repo ini. Build pertama butuh waktu. Setelah itu, start pertama mengunduh installer MT5 dari MetaQuotes dan menyiapkannya selama beberapa menit. **Selama proses itu halaman web belum menjawab, dan container bisa berstatus unhealthy.** Log menampilkan `template ready` saat halaman web akan menyala.

### Docker Compose

```bash
git clone https://github.com/RiloArbabillah/mt5-web-arm64.git
cd mt5-web-arm64
cp .env.example .env    # lalu isi MT5D_TOKEN di dalamnya
docker compose up -d --build
docker compose logs -f
```

Buka http://127.0.0.1:18080. `compose.override.yaml` membuka port ini hanya untuk komputer itu sendiri.

Di server tanpa panel, biarkan port seperti itu dan pasang reverse proxy dengan HTTPS di depannya, misalnya Caddy atau nginx. Proxy harus meneruskan WebSocket dan mengirim alamat pengunjung di `X-Forwarded-For`: Caddy melakukan keduanya sendiri, nginx perlu diatur. Tanpa header itu, login gagal dari satu pengunjung ikut memblokir login semua orang.

### Docker tanpa Compose

```bash
docker build -f docker/Dockerfile -t mt5-web .
docker run -d --name mt5 --init --restart unless-stopped --stop-timeout 50 \
  --cpus 3 --memory 6g \
  -e MT5D_TOKEN='password-panjangmu' \
  -e MT5_TRADING=0 \
  -v mt5-data:/data \
  -p 127.0.0.1:18080:8080 \
  mt5-web
```

### Easypanel

1. Di project kamu, pilih **New Service**, lalu **Compose**.
2. Pilih Git sebagai sumber, lalu isi:
   - **Repository URL**: `https://github.com/RiloArbabillah/mt5-web-arm64.git`. Untuk repo privat, pakai alamat SSH `git@github.com:RiloArbabillah/mt5-web-arm64.git`, lalu tambahkan key yang ditampilkan Easypanel ke repo di GitHub sebagai deploy key read-only.
   - **Branch**: `main`
   - **Build Path**: `/`
   - **Docker Compose File**: `compose.yaml`
3. Isi setelan dari tabel di atas di bagian environment layanan, satu `NAMA=nilai` per baris. `MT5D_TOKEN` wajib diisi.
4. Tambahkan domain dengan HTTPS yang mengarah ke layanan Compose `mt5`, port `8080`, protokol HTTP.
5. Deploy, lalu ikuti log sampai muncul `template ready`.

### Coolify

Server tujuan deploy di Coolify harus ARM64.

1. Pilih **+ New**, lalu sumbernya: repo publik, atau deploy key maupun GitHub App untuk repo privat. Pilih branch `main`.
2. Atur build strategy ke **Compose** (di sebagian versi bernama **Docker Compose**), lalu isi:
   - **Base Directory**: `/`
   - **Docker Compose Location**: `/compose.yaml`
3. Di **Environment Variables**, isi `MT5D_TOKEN`. Coolify membaca variabel lain dari file Compose dan mengisi nilai bawaannya.
4. Di **Domains**, tambahkan domain untuk layanan `mt5` beserta port container, misalnya `https://mt5.example.com:8080`. Port ini hanya memberi tahu Coolify ke mana permintaan diteruskan: pengunjung membuka `https://mt5.example.com`.
5. Deploy, lalu ikuti log sampai muncul `template ready`.

Kedua panel tidak perlu membuka port: proxy-nya langsung menjangkau container.

## Langkah pertama

1. Buka halaman web dan masuk dengan nilai `MT5D_TOKEN`. Kamu sekarang masuk sebagai `admin`. Halaman mengikuti bahasa browser; ganti lewat pilihan **ID/EN**.
2. Untuk memberi akses ke orang lain, buka **Pengguna** dan tambahkan pengguna beserta password-nya. Password itu yang menentukan siapa yang masuk, jadi setiap pengguna perlu password berbeda.
3. Di **Akun MT5**, tambahkan akun dengan nomor, password MT5, dan nama broker persis seperti di MT5, misalnya `Broker-Demo`. Login pertama ke sebuah server bisa sampai 2 menit.
4. Pilih **Buka trading**.

## Yang perlu diketahui

- Semua data ada di volume `data`: MT5, akun, Expert Advisor yang diunggah, dan hasil tes. Menghapus volume berarti menghapus semuanya.
- Setelah container dimulai ulang atau diperbarui, semua pengguna masuk lagi, dan setiap akun MT5 meminta password lagi. Expert Advisor live tetap berhenti sampai kamu menjalankannya lagi.
- Posisi dan pending order tersimpan di broker, jadi tetap terbuka saat container berhenti.
- Untuk memperbarui, jalankan `git pull` dan `docker compose up -d --build`, atau deploy ulang di panel.

## Pengembangan

```bash
cargo test                                   # daemon, tanpa MT5
node --test crates/mt5d/assets-test/*.mjs    # indikator dan terjemahan
```

Teks halaman web di dalam kode berbahasa Indonesia. Versi Inggrisnya ada di `crates/mt5d/assets/en.js`; tes akan gagal kalau ada yang belum diterjemahkan.

- [docs/API.md](docs/API.md): API (bahasa Inggris).
- [docs/PROTOCOL.md](docs/PROTOCOL.md): protokol antara `mt5d` dan Expert Advisor-nya di terminal (bahasa Inggris).

## Berkontribusi

Laporan bug, perbaikan, dan terjemahan sangat diterima. [CONTRIBUTING.md](CONTRIBUTING.md) (bahasa Inggris) menjelaskan cara melaporkan masalah, menjalankan tes, dan membuat pull request.

## Penafian

- **Riset sendiri dulu (DYOR).** Isi proyek ini bukan nasihat keuangan atau ajakan trading. Hasil backtest dan hasil masa lalu tidak menjamin hasil berikutnya, dan trading bisa menghabiskan seluruh uangmu.
- **Tanpa tanggung jawab atas kerugian.** Software ini tersedia apa adanya, tanpa jaminan. Sejauh hukum mengizinkan, pembuat dan kontributor tidak bertanggung jawab atas kerugian akibat pemakaiannya, misalnya rugi trading, order yang salah atau terkirim berulang, server mati, atau data hilang.
- **Penyalahgunaan adalah tanggung jawab pemakai.** Ikuti hukum yang berlaku, aturan broker, dan aturan MetaQuotes. Pembuat tidak bertanggung jawab atas pemakaian yang melanggar hukum, penipuan, atau akses ke akun orang lain tanpa izin.
- **Periksa setiap Expert Advisor sebelum menjalankannya.** Pembuat tidak memeriksa EA yang kamu unggah.

Teks lengkapnya ada di [NOTICE](NOTICE) (bahasa Inggris). Siapa pun yang membagikan ulang proyek ini wajib menyertakannya.

## Lisensi

Kode proyek ini tersedia dengan [Apache License 2.0 ditambah Commons Clause](LICENSE). Kamu boleh memakai, mengubah, dan membagikannya secara gratis, termasuk untuk trading pribadi atau di dalam perusahaan. Kamu **tidak boleh** menjualnya, misalnya sebagai produk atau layanan hosting berbayar yang nilainya terutama berasal dari software ini. Karena itu proyek ini disebut source-available, bukan open source. Yang berlaku adalah teks di `LICENSE`.

Lisensi ini hanya mencakup kode proyek ini:

- **MetaTrader 5** adalah produk MetaQuotes. MT5 tidak ada di repo atau image ini: container mengunduhnya dari MetaQuotes saat start pertama, dan kamu perlu menyetujui serta mengikuti ketentuan lisensinya.
- **[TradingView Lightweight Charts™](https://www.tradingview.com/)** menggambar grafik. Lisensinya, Apache 2.0, ada di `crates/mt5d/assets/lightweight-charts.LICENSE.txt`.
- **Hangover dan Wine** dipasang saat image dibuat, dengan lisensi masing-masing.
