# Setelah Peruri mengaktifkan akun e-Meterai (On-Cloud)

Catatan langkah yang harus dilakukan begitu Peruri mengonfirmasi akun kita aktif untuk layanan On-Cloud dan kuota staging sudah diisi.

## Kondisi saat catatan ini ditulis (diperbarui 21 Desember 2026)

- Fitur e-Meterai sudah jadi untuk ketiga mode (sesudah tanda tangan, sebelum tanda tangan, placeholder) dan ada di branch `dev`.
- **Pembubuhan sudah terbukti jalan di staging Peruri** dengan akun uji staging (dari Peruri lewat Bu Farah, 17 Desember 2026). Dua dokumen uji dibubuhi lewat klien On-Cloud: tanda tangan Peruri valid ("Emeterai Development 2024"), meterai muncul tepat di kotak yang diminta, dan kuota berkurang 1 per dokumen (saldo staging 100 → 98).
- Dugaan lama "akun belum diaktifkan untuk On-Cloud" ternyata salah. Penyebabnya ada di kode kita, dan sudah diperbaiki:
  - `uploaddoc2` butuh token **dua kali**: header `Authorization: Bearer` dan field form `token`.
  - `src` untuk pembubuhan adalah `/sharefolder/doc_<id>.pdf` (sesuai `saveAs` dari upload), bukan `/sharefolder/<id>.pdf` (ditolak dengan errorCode `81`).
  - Host stamp menjawab dengan `errorCode`/`errorMessage`, bukan `statusCode`.
  - `urlFile` dari jawaban stamp menolak token apa pun; hasil diunduh dari `getfile3/<id>` dengan header Bearer.
- Yang belum diuji: alur lengkap di aplikasi (amplop, Settings, ketiga mode, coba ulang di UI) dan status segel SignuDoc setelah dibubuhi. Itu bagian 2–3 di bawah.

## 0. Pastikan dulu apa yang diaktifkan Peruri

Tanyakan/konfirmasi ke Peruri:

- [ ] On-Cloud aktif di **staging** untuk akun uji staging kita.
- [ ] Kuota staging sudah diisi (minta minimal 10, karena uji di bawah memakai sekitar 6).
- [ ] On-Cloud aktif di **produksi** untuk akun enterprise.
- [ ] Kalau jawabannya "akun hanya On-Premise": berhenti di sini. Alurnya berbeda (perlu adapter Docker dari Peruri) dan kode yang ada belum mendukungnya.

## 1. Isi kredensial staging di lokal

Di `.env.local` (jangan di-commit):

```
EMETERAI_USER=<user staging>
EMETERAI_PASSWORD=<password staging>
EMETERAI_ENV=staging
```

Catatan:

- Nama variabel yang dibaca aplikasi adalah `EMETERAI_USER`, bukan `EMETERAI_EMAIL`. Berkas `.env.emeterai.local` yang lama memakai nama berbeda dan berisi akun **produksi**; jangan disalin begitu saja.
- Kalau `EMETERAI_USER`/`EMETERAI_PASSWORD` kosong, fitur e-Meterai mati dan tidak muncul di aplikasi.
- Penjelasan semua variabel ada di `.env.example`.

Lalu jalankan `./start.sh` (sekaligus menerapkan migrasi database e-Meterai ke database lokal).

## 2. Cek tanpa memakai kuota

- [ ] Buka **Settings → e-Meterai**, klik **Check quota**. Harus tampil "N e-Meterai left" dengan N sesuai kuota yang diisi Peruri.
- [ ] Kalau gagal login: periksa user/password dan `EMETERAI_ENV`.

## 3. Uji pembubuhan di staging

Pakai PDF pendek (1–2 halaman). Tiap amplop yang berhasil memakai 1 kuota staging.

### 3a. Mode "After everyone has signed" (default)

- [ ] Buat amplop, taruh tanda tangan dan kotak e-Meterai, pilih jenis dokumen, kirim, tanda tangani.
- [ ] Halaman amplop menampilkan "e-Meterai affixed" dengan nomor seri asli Peruri.
- [ ] Unduh PDF final dan buka di Adobe Acrobat. Periksa:
  - [ ] **Posisi meterai** sama dengan posisi kotak di editor. Kalau terbalik atas-bawah, lihat tabel di bagian 6 (sumbu Y).
  - [ ] Tanda tangan digital Peruri pada meterai valid.
  - [ ] Segel SignuDoc: catat statusnya di Acrobat (valid / "dokumen diubah setelah ditandatangani" / tidak valid). Ini belum diketahui dan menentukan apakah mode ini aman dipakai apa adanya.
- [ ] Nomor seri muncul di timeline dan di sertifikat.
- [ ] Kuota berkurang tepat 1.

### 3b. Mode "Before anyone signs"

- [ ] Ganti mode di Settings, kirim amplop baru.
- [ ] Kalau pengiriman ditolak dengan pesan "gave back a document that signatures cannot be added to": PDF hasil Peruri tidak bisa ditambahi tanda tangan di atasnya. Mode ini tidak bisa dipakai sampai kodenya disesuaikan; pakai mode "After".
- [ ] Kalau terkirim: penanda tangan melihat dokumen yang sudah bermeterai.
- [ ] Setelah ditandatangani, buka PDF final di Acrobat: tanda tangan Peruri **dan** segel SignuDoc harus sama-sama valid.

### 3c. Mode placeholder

- [ ] Penanda tangan melihat kotak "e-Meterai goes here", lalu meterai asli terbubuh setelah tanda tangan terakhir. Hasilnya diperiksa seperti 3a.

### 3d. Gagal dan coba ulang

- [ ] Habiskan kuota staging (atau uji saat kuota 0), tanda tangani amplop mode "After". Harus muncul "The e-Meterai is not on this document yet" dan email dokumen final ditahan.
- [ ] Setelah kuota diisi lagi, klik **Try again**. Meterai terbubuh dan email terkirim.
- [ ] Periksa kuota hanya berkurang 1 untuk amplop itu.
- [ ] Coba juga **Finish without e-Meterai** pada satu amplop lain.

### 3e. Batas ukuran

- [ ] Kirim PDF mendekati 10 MB. Kalau Peruri menolak di bawah itu, sesuaikan batasnya (bagian 6).

## 4. Kalau ada yang tidak sesuai

Catat untuk tiap masalah: mode yang dipakai, pesan galat yang tampil di halaman amplop, dan kode status Peruri kalau ada. Dengan itu perbaikannya bisa langsung diarahkan ke tempat di tabel bagian 6.

## 5. Naik ke produksi

Hanya setelah bagian 3 beres di staging.

- [ ] Di Vercel, isi variabel lingkungan produksi: `EMETERAI_USER`, `EMETERAI_PASSWORD` (akun enterprise produksi), `EMETERAI_ENV=production`.
- [ ] Merge `dev` ke `main`. Push ke `main` langsung men-deploy ke produksi; migrasi database jalan otomatis saat build.
- [ ] Di produksi, buka **Settings → e-Meterai**, klik **Check quota**, dan pilih mode yang dipakai.
- [ ] Uji dengan **satu** dokumen nyata. Ini memakai kuota asli (Rp10.000 per meterai) dan tidak bisa dikembalikan.
- [ ] Periksa PDF final di Acrobat seperti 3a.

Hal yang perlu diingat di produksi:

- Di mode "Before anyone signs", meterai tetap terpakai walaupun amplop kemudian ditolak atau dibatalkan.
- Amplop Part 11 selalu dibubuhi sesudah tanda tangan, apa pun mode yang dipilih.
- Kalau pengirim menghapus kotak e-Meterai setelah pembubuhan gagal, nomor seri yang sudah dibuat ikut hilang (kuotanya sudah terpakai).

## 6. Hal yang belum terbukti dan tempat memperbaikinya

| Yang belum terbukti                                                           | Gejala kalau salah                       | Tempat di kode                                                   |
| ----------------------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------------- |
| PDF hasil Peruri bisa ditambahi tanda tangan (mode "Before")                  | Pengiriman ditolak: "cannot be added to" | `src/lib/emeterai-affix.ts` (`assertCanBeAddedTo`)               |
| Segel SignuDoc tetap valid setelah dibubuhi Peruri (mode "After"/placeholder) | Acrobat menandai segel tidak valid       | `src/lib/emeterai-affix.ts` (`affixEmeteraiToCompletedEnvelope`) |
| Batas ukuran 10 MB                                                            | Upload ditolak untuk PDF besar           | `src/lib/emeterai-affix.ts` (`EMETERAI_MAX_PDF_BYTES`)           |

Sudah terbukti di staging (21 Desember 2026), jadi tidak perlu diperiksa lagi: arah sumbu Y (asal kiri-bawah, y ke atas, sama dengan PDF), path `/sharefolder/...` untuk `src`/`dest`/`spesimenPath`, dan coba ulang dengan nomor seri yang sama (tidak memakai kuota kedua).

## 7. Catatan untuk pengembangan

- Uji otomatis (`npm test`, `npm run test:db`, `npm run test:e2e`) tidak pernah menghubungi Peruri: semuanya diarahkan ke tiruan lokal di `src/lib/services/emeterai/test-support.ts`.
- Jangan menjalankan pembuatan nomor seri atau pembubuhan terhadap produksi untuk coba-coba; setiap nomor seri memakai kuota berbayar.
