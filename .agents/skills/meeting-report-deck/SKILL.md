---
name: meeting-report-deck
description: >-
  Generate executive PowerPoint (.pptx) meeting decks, 1-page management PDF reports,
  and WhatsApp performance summaries for PT. Prodigy Karya Media (Casper Signal Global Analyst)
  using live PostgreSQL data. Use whenever the user asks to create a monthly/weekly meeting
  presentation, evaluation slides, or a concise PDF report for management/superiors.
---

# Reporting & Meeting Deck Workflow (Casper Signal Global Analyst)

Use this skill whenever the user asks to prepare a **PowerPoint (`.pptx`) meeting deck**, a **1-page executive PDF report** for management/superiors, or a **team performance summary**.

## 1. Audience Separation Rules (CRITICAL)

Always distinguish the target audience before assembling slides or sections:

- **Meeting Tim / Presentasi Umum (`.pptx`)**:
  - **INCLUDE:** KPI perbandingan MoM (FTD, Registrasi, Chat, Konversi, Efisiensi FTD/Jam, Upload Konten), Apresiasi Pemenang Event/Top Streamer, Grafik Tren Mingguan (W1–W4), Performa Individu Streamer (tanpa highlight merah kasus internal), dan Rencana Aksi bulan berikutnya.
  - **EXCLUDE:** Data Payroll/Gaji, Arus Kas Operasional, dan detail kasus pelanggaran/SP individu (hanya simpan untuk internal manajemen kecuali diminta secara eksplisit).
- **Laporan Internal Atasan (PDF 1 Halaman)**:
  - **STRICT 1 PAGE A4** — langsung ke inti (*to-the-point*): KPI ringkas, poin temuan berbasis fakta/timestamp, tabel bukti utama, tindakan korektif, dan rekomendasi.
  - Tetap 100% objektif & tidak memasukkan tuduhan yang tidak terbukti.

## 2. Pull Live Metrics from PostgreSQL (Read-Only)

Run a single Node script from `backend/` importing `./src/config/db.js` (never modify or delete DB rows):

- **Monthly MoM Comparison (`daily_reports`)**: `active_streamers`, `total_reports`, `SUM(COALESCE(reported_live_duration, live_duration))`, `SUM(tiktok_upload + youtube_upload + instagram_upload + facebook_upload)`, `SUM(chat_count)`, `SUM(registration_count)`, `SUM(ftd_count)` for target month vs previous month.
- **Per-Streamer Breakdown (`streamers` JOIN `daily_reports`)**: Ordered by `ftds DESC, regs DESC, live_hours DESC`.
- **Weekly Trend (W1: 1–7, W2: 8–14, W3: 15–21, W4: 22–end)**: `live_hours`, `uploads`, `regs`, `ftds` to spot momentum drops.
- **Finance/Audit (ONLY if user explicitly asks for internal management deck)**: `payroll_periods` (paired `15th` of M + `1st` of M+1) and `cash_transactions` (`tipe`, `kategori`, `nominal`).

## 3. Visual Design & Build Standards

### A. PowerPoint Deck (`.pptx` via `python-pptx` + `matplotlib`)
- **Canvas:** 16:9 Widescreen (`13.333 × 7.5 in`), font `Segoe UI`.
- **Branding:**
  - Logo: `frontend/public/logo-pt-prodigy.jpg`
  - Header/Dark slides: Deep Navy `#0F172A`, Card surface `#1E293B`, Gold accent `#F59E0B`
  - Light content slides: `#F8FAFC` background, `#FFFFFF` cards with `#E2E8F0` borders, Emerald `#059669` for positive growth, Crimson `#B91C1C` for alerts.
- **Charts:** Generate high-DPI (`220 dpi`) `matplotlib` PNGs in the scratch folder (`W1–W4` grouped bar + upload line chart; horizontal bar chart for streamer FTD contribution).
- **Output:** Save `.pptx` in the workspace root (e.g., `Laporan_Evaluasi_<Bulan>_<Tahun>.pptx`).

### B. 1-Page Executive PDF (HTML → Edge Headless)
- Write clean A4 HTML/CSS into the scratch folder (`@page { size: A4 portrait; margin: 11mm 14mm 10mm 14mm; }`) with the PT. Prodigy logo.
- Render via Microsoft Edge headless with a dedicated temp `--user-data-dir`:
  ```powershell
  Start-Process -FilePath "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe" -ArgumentList @(
    "--headless=new", "--disable-gpu", "--no-pdf-header-footer",
    "--user-data-dir=`"<scratch>\edge_pdf_profile`"",
    "--print-to-pdf=`"<output.pdf>`"",
    "`"file:///<scratch>/<input.html>`""
  ) -Wait -NoNewWindow
  ```

## 4. Mandatory Visual Verification

Before replying to the user:
1. For **`.pptx`**: Export to a temporary PDF in scratch via PowerPoint COM (`$pres.SaveAs($outPdf, 32)`) and visually inspect every slide with `read_file` to ensure zero text clipping, overlap, or misaligned charts.
2. For **`.pdf`**: Visually inspect with `read_file` to confirm it fits cleanly on **strictly 1 page** (no trailing footer spilling onto page 2).
3. Provide clickable `file:///` links to the generated file(s) and a concise bullet summary of each slide/section.
