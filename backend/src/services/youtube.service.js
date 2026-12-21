/**
 * youtube.service.js
 * 
 * Service untuk mendeteksi status live YouTube secara otomatis.
 * 
 * ARSITEKTUR DETEKSI (Triple Redundancy - Selalu Berfungsi):
 * 1. HTML Scraper   - 0 quota, deteksi cepat via multi-signal HTML markers
 * 2. YouTube API v3 - liveStreamingDetails, fallback jika scraper miss
 * 3. YouTube Search - API eventType=live, backup terakhir
 * 
 * SELF-HEALING:
 * - 2-strike confirmation tersimpan di DATABASE (bukan in-memory)
 * - Bertahan meski PM2 restart, server reboot, atau deploy baru
 * - Jadwal Cancelled otomatis di-recover jika streamer terdeteksi live
 * - Cleanup aman: tidak cancel jadwal Live kecuali dikonfirmasi offline
 */

import { query } from '../config/db.js';

// ── Konstanta ──────────────────────────────────────────────────────────────
const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3';

// Toleransi waktu untuk mencocokkan jadwal: diperlebar ke 180 menit (3 jam) untuk mengakomodasi streamer telat/awal
const SCHEDULE_MATCH_WINDOW_MINUTES = 180;

// Toleransi keterlambatan sebelum alert dikirim (menit)
const LATENESS_ALERT_THRESHOLD_MINUTES = 10;

// Buffer konfirmasi 2-strike: 2 menit (agar siklus cron berikutnya langsung terkonfirmasi cepat)
const PENDING_CONFIRM_MS = 2 * 60 * 1000;

// ── DB-backed 2-Strike Confirmation Buffer ───────────────────────────────────
// Menggunakan tabel live_detection_buffer (TIDAK in-memory)
// → Bertahan meski PM2 restart / server reboot / deploy baru

const dbBuffer = {
  async get(channelId) {
    try {
      const res = await query(
        'SELECT * FROM live_detection_buffer WHERE channel_id = $1',
        [channelId]
      );
      return res.rows[0] || null;
    } catch (e) {
      return null; // tabel belum ada atau error, fallback ke pass
    }
  },
  async set(channelId, videoId, displayName) {
    try {
      await query(
        `INSERT INTO live_detection_buffer (channel_id, video_id, display_name, first_seen_at)
         VALUES ($1, $2, $3, NOW())
         ON CONFLICT (channel_id) DO UPDATE
           SET video_id = EXCLUDED.video_id,
               display_name = EXCLUDED.display_name,
               first_seen_at = CASE
                 WHEN live_detection_buffer.video_id = EXCLUDED.video_id THEN live_detection_buffer.first_seen_at
                 ELSE NOW()
               END`,
        [channelId, videoId, displayName]
      );
    } catch (e) {
      // Tabel belum ada (fresh install) - abaikan, tidak crash
    }
  },
  async delete(channelId) {
    try {
      await query('DELETE FROM live_detection_buffer WHERE channel_id = $1', [channelId]);
    } catch (e) {}
  },
  async cleanup() {
    // Hapus buffer yang lebih dari 2 jam (stream pasti sudah selesai)
    try {
      await query("DELETE FROM live_detection_buffer WHERE first_seen_at < NOW() - INTERVAL '2 hours'");
    } catch (e) {}
  }
};

const offlineBuffer = {
  async get(channelId) {
    try {
      const res = await query(
        'SELECT * FROM offline_detection_buffer WHERE channel_id = $1',
        [channelId]
      );
      return res.rows[0] || null;
    } catch (e) {
      return null;
    }
  },
  async set(channelId) {
    try {
      await query(
        `INSERT INTO offline_detection_buffer (channel_id, first_seen_at)
         VALUES ($1, NOW())
         ON CONFLICT (channel_id) DO NOTHING`,
        [channelId]
      );
    } catch (e) {}
  },
  async delete(channelId) {
    try {
      await query('DELETE FROM offline_detection_buffer WHERE channel_id = $1', [channelId]);
    } catch (e) {}
  },
  async cleanup() {
    try {
      await query("DELETE FROM offline_detection_buffer WHERE first_seen_at < NOW() - INTERVAL '2 hours'");
    } catch (e) {}
  }
};

// ── Helper: format menit ke string "X jam Y menit" ───────────────────────
const formatDuration = (minutes) => {
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h > 0 && m > 0) return `${h} jam ${m} menit`;
  if (h > 0) return `${h} jam`;
  return `${m} menit`;
};

// ── Helper: cek apakah YouTube API Key sudah dikonfigurasi ─────────────────
const getApiKey = () => {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key || key === 'your_key_here' || key.trim() === '') {
    return null;
  }
  return key.trim();
};

// isChannelScheduleActive dihapus — sistem sekarang selalu cek semua channel (pure live detection)

// ── Core: Mengambil Jumlah Penonton Aktif Youtube (Concurrent Viewers) ─────
export const getYouTubeConcurrentViewers = async (videoId, apiKey) => {
  try {
    const url = new URL(`${YOUTUBE_API_BASE}/videos`);
    url.searchParams.set('part', 'liveStreamingDetails');
    url.searchParams.set('id', videoId);
    url.searchParams.set('key', apiKey);

    const response = await fetch(url.toString(), { signal: AbortSignal.timeout(5000) });
    if (!response.ok) return 0;
    const data = await response.json();
    if (data.items && data.items.length > 0) {
      const viewers = data.items[0].liveStreamingDetails?.concurrentViewers;
      return viewers ? parseInt(viewers, 10) : 0;
    }
    return 0;
  } catch (err) {
    console.error(`[YouTube Service] Error fetching concurrent viewers for ${videoId}:`, err.message);
    return 0;
  }
};

export const checkYouTubeLiveViaScrape = async (identifier) => {
  if (!identifier) return { isLive: false, videoId: null, title: null };
  const raw = identifier.trim();
  const cleanId = raw;
  const urlsToTry = [];

  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    const trimmed = raw.replace(/\/+$/, '');
    if (trimmed.includes('/watch?v=')) {
      urlsToTry.push(trimmed);
    } else if (trimmed.endsWith('/live')) {
      urlsToTry.push(trimmed);
    } else {
      urlsToTry.push(`${trimmed}/live`);
    }

    const handleMatch = trimmed.match(/youtube\.com\/(@[a-zA-Z0-9_.-]+)/i);
    if (handleMatch) {
      urlsToTry.push(`https://www.youtube.com/${handleMatch[1]}/live`);
    }
    const chMatch = trimmed.match(/youtube\.com\/channel\/(UC[a-zA-Z0-9_-]+)/i);
    if (chMatch) {
      urlsToTry.push(`https://www.youtube.com/channel/${chMatch[1]}/live`);
    }
  } else if (raw.length === 11 && !raw.startsWith('UC') && !raw.startsWith('@') && !raw.includes('/')) {
    urlsToTry.push(`https://www.youtube.com/watch?v=${raw}`);
  } else if (raw.startsWith('@')) {
    urlsToTry.push(`https://www.youtube.com/${raw}/live`);
  } else if (raw.startsWith('UC')) {
    urlsToTry.push(`https://www.youtube.com/channel/${raw}/live`);
  } else {
    urlsToTry.push(`https://www.youtube.com/@${raw}/live`);
    urlsToTry.push(`https://www.youtube.com/channel/${raw}/live`);
  }

  for (const url of urlsToTry) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(9000),
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept-Language': 'en-US,en;q=0.9',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
        }
      });
      if (!response.ok) continue;

      const html = await response.text();

      // ── STEP 1: Verify Watch/Video Page ──────────────────────────────────────
      // Jika channel SEDANG LIVE, YouTube /live akan merender watch page.
      // Jika channel OFFLINE, YouTube /live tetap di channel page (bukan watch page).
      const canonicalMatch = html.match(/<link rel="canonical" href="([^"]+)">/);
      const ogUrlMatch = html.match(/<meta property="og:url" content="([^"]+)">/);
      const targetUrl = canonicalMatch?.[1] || ogUrlMatch?.[1] || '';

      const isWatchPage = targetUrl.includes('/watch?v=') || isDirectVideoId;
      if (!isWatchPage) {
        // Channel page -> Channel 100% Offline (bukan sedang live stream)
        continue;
      }

      // ── STEP 2: Extract ytInitialPlayerResponse (Data Resmi Player YouTube) ──
      const playerMatch = html.match(/var ytInitialPlayerResponse\s*=\s*(\{.+?\});(?:var|<\/script>)/s) ||
                          html.match(/ytInitialPlayerResponse\s*=\s*(\{.+?\});/s);
      
      let playerResponse = null;
      if (playerMatch) {
        try {
          playerResponse = JSON.parse(playerMatch[1]);
        } catch (e) {}
      }

      if (playerResponse && playerResponse.videoDetails) {
        const vd = playerResponse.videoDetails;
        const videoId = vd.videoId;
        const channelId = vd.channelId;
        const title = (vd.title || '').replace(/ - YouTube$/, '').trim();
        const isLive = vd.isLive === true || vd.isLiveContent === true;
        const isUpcoming = playerResponse.playabilityStatus?.liveStreamability?.liveStreamabilityRenderer?.displayStatus === 'LIVE_STREAMABILITY_DISPLAY_STATUS_UPCOMING' ||
                           vd.isUpcoming === true;

        if (isUpcoming) {
          console.log(`[YouTube Scraper] ${url} → Waiting Room / Upcoming (${title}). Skip.`);
          continue;
        }

        if (!isLive) {
          console.log(`[YouTube Scraper] ${url} → Video ${videoId} bukan live aktif. Skip.`);
          continue;
        }

        // Channel ownership verification: jika check channel UC..., pastikan video milik channel ini!
        if (cleanId.startsWith('UC') && channelId && channelId !== cleanId) {
          console.log(`[YouTube Scraper] ⛔ Channel mismatch! Expected: ${cleanId}, Got: ${channelId} (${vd.author || title}). Tolak video rekomendasi asing.`);
          continue;
        }

        console.log(`[YouTube Scraper] ${url} → ✅ LIVE DIKONFIRMASI: videoId: ${videoId} | title: "${title}" | channel: ${channelId}`);
        return { isLive: true, videoId, title };
      }

      // ── STEP 3: Fallback Regex Validation (Jika playerResponse tidak ter-parse) ──
      const videoIdMatch = targetUrl.match(/watch\?v=([a-zA-Z0-9_-]{11})/) ||
                           html.match(/og:url" content="https:\/\/www\.youtube\.com\/watch\?v=([a-zA-Z0-9_-]{11})"/);
      const videoId = videoIdMatch ? videoIdMatch[1] : null;
      if (!videoId) continue;

      const isLiveMarker = /"isLive"\s*:\s*true/.test(html) || /"isLiveNow"\s*:\s*true/.test(html) || html.includes('"style":"LIVE"');
      const isWaitingRoom = /"isUpcoming"\s*:\s*true/.test(html) || html.includes('upcomingEventData');

      if (!isLiveMarker || isWaitingRoom) continue;

      // Cek channelId di HTML
      if (cleanId.startsWith('UC')) {
        const channelMatch = html.match(/"channelId"\s*:\s*"(UC[a-zA-Z0-9_-]{20,})"/);
        if (channelMatch && channelMatch[1] !== cleanId) {
          console.log(`[YouTube Scraper] ⛔ Channel mismatch (HTML fallback)! Expected: ${cleanId}, Got: ${channelMatch[1]}. Skip.`);
          continue;
        }
      }

      const titleMatch = html.match(/<meta property="og:title" content="([^"]+)"/) ||
                         html.match(/<title>(.*?)<\/title>/);
      let title = titleMatch ? (titleMatch[1] || titleMatch[2]).replace(/ - YouTube$/, '').trim() : null;

      console.log(`[YouTube Scraper] ${url} → ✅ LIVE DIKONFIRMASI (fallback): videoId: ${videoId} | title: ${title}`);
      return { isLive: true, videoId, title };
    } catch (err) {
      console.warn(`[YouTube Scraper] Failed to scrape ${url}: ${err.message}`);
    }
  }

  return { isLive: false, videoId: null, title: null };
};

/**
 * Verifikasi apakah video ID YouTube tertentu saat ini benar-benar live (menggunakan API key jika tersedia).
 */
export const checkVideoLiveStatus = async (videoId) => {
  const apiKey = getApiKey();

  // 1. Scrape check
  const scraped = await checkYouTubeLiveViaScrape(videoId);
  if (scraped.isLive) {
    return true;
  }

  // 2. API fallback (jika scrape meleset)
  if (apiKey) {
    try {
      const vUrl = new URL(`${YOUTUBE_API_BASE}/videos`);
      vUrl.searchParams.set('part', 'snippet,liveStreamingDetails');
      vUrl.searchParams.set('id', videoId);
      vUrl.searchParams.set('key', apiKey);
      const vRes = await fetch(vUrl.toString(), { signal: AbortSignal.timeout(6000) });
      if (vRes.ok) {
        const vData = await vRes.json();
        const item = vData.items?.[0];
        if (item) {
          const liveDetails = item.liveStreamingDetails;
          // Live stream aktif jika ada liveStreamingDetails, actualStartTime ada, dan actualEndTime belum tercatat
          if (liveDetails && liveDetails.actualStartTime && !liveDetails.actualEndTime) {
            console.log(`[YouTube Service API] Video ${videoId} terkonfirmasi LIVE via API.`);
            return true;
          }
        }
      }
    } catch (err) {
      console.warn(`[YouTube Service API checkVideoLiveStatus]: ${err.message}`);
    }
  }

  return false;
};


// ── Core: Cek satu channel apakah sedang live ─────────────────────────────
/**
 * @param {string} channelId - YouTube Channel ID (UCxxxxx)
 * @param {string} apiKey - Optional
 * @returns {{ isLive: boolean, videoId: string|null, title: string|null, actualStartTime: Date|null, viewerCount: number }}
 */
export const checkChannelLiveStatus = async (channelId, apiKey = null) => {
  // 1. Utamakan HTML Scraping (0 Quota cost, 100% bebas dari error 429 Quota Exceeded!)
  const scraped = await checkYouTubeLiveViaScrape(channelId);
  if (scraped.isLive) {
    let viewerCount = 0;
    let actualStartTime = new Date(); // default ke sekarang jika tidak bisa fetch

    if (apiKey && scraped.videoId) {
      try {
        // Ambil actual start time dan concurrent viewers dari YouTube API
        const vUrl = new URL(`${YOUTUBE_API_BASE}/videos`);
        vUrl.searchParams.set('part', 'liveStreamingDetails');
        vUrl.searchParams.set('id', scraped.videoId);
        vUrl.searchParams.set('key', apiKey);
        const vRes = await fetch(vUrl.toString(), { signal: AbortSignal.timeout(6000) });
        if (vRes.ok) {
          const vData = await vRes.json();
          const details = vData.items?.[0]?.liveStreamingDetails;
          if (details) {
            viewerCount = details.concurrentViewers ? parseInt(details.concurrentViewers, 10) : 0;
            // actualStartTime dari YouTube = waktu stream BENAR-BENAR mulai broadcast
            if (details.actualStartTime) {
              actualStartTime = new Date(details.actualStartTime);
            }
          }
        }
      } catch (e) {
        viewerCount = await getYouTubeConcurrentViewers(scraped.videoId, apiKey).catch(() => 0);
      }
    }
    return {
      isLive: true,
      videoId: scraped.videoId,
      title: scraped.title,
      actualStartTime,
      viewerCount
    };
  }

  // 2. Fallback ke API search jika scraping return false dan apiKey tersedia
  if (apiKey) {
    try {
      const url = new URL(`${YOUTUBE_API_BASE}/search`);
      url.searchParams.set('part', 'snippet');
      url.searchParams.set('channelId', channelId);
      url.searchParams.set('eventType', 'live');
      url.searchParams.set('type', 'video');
      url.searchParams.set('key', apiKey);

      const response = await fetch(url.toString(), { signal: AbortSignal.timeout(10000) });
      if (response.ok) {
        const data = await response.json();
        if (data.items && data.items.length > 0) {
          const liveItem = data.items[0];
          const videoId = liveItem.id?.videoId || null;
          const publishedAt = liveItem.snippet?.publishedAt ? new Date(liveItem.snippet.publishedAt) : new Date();
          const viewerCount = videoId ? await getYouTubeConcurrentViewers(videoId, apiKey).catch(() => 0) : 0;
          return {
            isLive: true,
            videoId,
            title: liveItem.snippet?.title || null,
            actualStartTime: publishedAt,
            viewerCount
          };
        }
      }
    } catch (err) {
      console.warn(`[YouTube Service API Fallback]: ${err.message}`);
    }
  }

  return { isLive: false, videoId: null, title: null, actualStartTime: null, viewerCount: 0 };
};

// ── Core: Cocokkan live channel dengan jadwal terdaftar ───────────────────
/**
 * Cari jadwal yang paling cocok dengan waktu sekarang untuk streamer_id tertentu.
 * Window matching: start_time ±SCHEDULE_MATCH_WINDOW_MINUTES menit dari sekarang.
 */
const findMatchingSchedule = async (streamerId, videoId = null) => {
  const now = new Date();

  // 1. Prioritaskan jadwal yang statusnya memang sedang 'Live' saat ini
  const liveRes = await query(
    `SELECT * FROM schedule
     WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
       AND status = 'Live'
     LIMIT 1`,
    [streamerId]
  );
  if (liveRes.rows.length > 0) {
    return liveRes.rows[0];
  }

  // 1b. Jika videoId diberikan, cek apakah ada jadwal yang prematur berstatus 'Completed' padahal video ini MASIH LIVE
  // Window diperlebar ke 6 jam agar sesi panjang yang sempat 'ditutup' sistem bisa diaktifkan kembali
  if (videoId) {
    const liveLink = `https://www.youtube.com/watch?v=${videoId}`;
    const completedRes = await query(
      `SELECT * FROM schedule
       WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
         AND status = 'Completed'
         AND live_link = $2
         AND actual_end_time >= NOW() - INTERVAL '6 hours'
       ORDER BY actual_start_time DESC
       LIMIT 1`,
      [streamerId, liveLink]
    );
    if (completedRes.rows.length > 0) {
      const sch = completedRes.rows[0];
      await query(
        `UPDATE schedule SET status = 'Live', actual_end_time = NULL WHERE id = $1`,
        [sch.id]
      );
      sch.status = 'Live';
      sch.actual_end_time = null;
      console.log(`[YouTube Service] 🔄 Mengaktifkan kembali jadwal #${sch.id} yang terputus (Video ${videoId} masih LIVE).`);
      return sch;
    }
  }

  // 2. Jika tidak ada yang sedang Live, cari yang 'Scheduled' dalam window toleransi atau pada hari yang sama
  const windowStart = new Date(now.getTime() - SCHEDULE_MATCH_WINDOW_MINUTES * 60 * 1000);
  const windowEnd = new Date(now.getTime() + SCHEDULE_MATCH_WINDOW_MINUTES * 60 * 1000);

  const result = await query(
    `SELECT * FROM schedule
     WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
       AND status = 'Scheduled'
       AND (
         start_time BETWEEN $2 AND $3
         OR DATE(start_time AT TIME ZONE 'Asia/Jakarta') = DATE(NOW() AT TIME ZONE 'Asia/Jakarta')
       )
     ORDER BY ABS(EXTRACT(EPOCH FROM (start_time - $4))) ASC
     LIMIT 1`,
    [streamerId, windowStart.toISOString(), windowEnd.toISOString(), now.toISOString()]
  );

  if (result.rows.length > 0) return result.rows[0];

  // 3. FALLBACK: Jika tidak ada 'Scheduled', cari jadwal 'Cancelled' hari ini yang
  //    sebenarnya sudah waktunya live tapi di-cancel sistem terlalu cepat.
  //    Ini terjadi saat cleanupStaleSchedules() berjalan sebelum streamer sempat live.
  //    Window lebih lebar: 3 jam ke belakang sampai 30 menit ke depan
  const cancelledWindowStart = new Date(now.getTime() - 3 * 60 * 60 * 1000);
  const cancelledWindowEnd   = new Date(now.getTime() + 30 * 60 * 1000);

  const cancelledRes = await query(
    `SELECT * FROM schedule
     WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
       AND status = 'Cancelled'
       AND platform = 'YouTube'
       AND start_time BETWEEN $2 AND $3
     ORDER BY ABS(EXTRACT(EPOCH FROM (start_time - $4))) ASC
     LIMIT 1`,
    [streamerId, cancelledWindowStart.toISOString(), cancelledWindowEnd.toISOString(), now.toISOString()]
  );

  if (cancelledRes.rows.length > 0) {
    const sch = cancelledRes.rows[0];
    // Pulihkan jadwal Cancelled ke Scheduled agar bisa diproses sebagai Live
    await query(
      `UPDATE schedule SET status = 'Scheduled' WHERE id = $1`,
      [sch.id]
    );
    sch.status = 'Scheduled';
    console.log(`[YouTube Service] 🔄 Recover jadwal #${sch.id} dari Cancelled → Scheduled (streamer ternyata live). Start: ${sch.start_time}`);
    return sch;
  }

  return undefined;
};

// ── Core: Catat aktivitas live ke DB (actual_start_time, lateness) & kirim tele ──
const handleChannelLive = async (account, liveInfo, sendNotification) => {
  const { streamer_id } = account;
  // Pass videoId agar findMatchingSchedule bisa recover jadwal Completed yang masih live
  let schedule = await findMatchingSchedule(streamer_id, liveInfo.videoId || null);

  // Jika tidak ada jadwal terdaftar, buat sesi jadwal live otomatis (Opsi 2)
  if (!schedule) {
    const now = new Date();
    const startTime = liveInfo.actualStartTime || now;
    const endTime = new Date(startTime.getTime() + 2 * 60 * 60 * 1000);
    const liveLink = liveInfo.liveLink || (account.platform === 'YouTube' ? `https://www.youtube.com/watch?v=${liveInfo.videoId}` : (liveInfo.videoId ? `https://www.tiktok.com/@${account.username}/video/${liveInfo.videoId}` : null));

    console.log(`[Live Detection]: Terdeteksi live aktif tanpa jadwal untuk streamer ID ${streamer_id}. Membuat sesi otomatis...`);
    const insertRes = await query(
      `INSERT INTO schedule (streamer_id, platform, start_time, end_time, actual_start_time, status, live_link, lateness_minutes)
       VALUES ($1, $2, $3, $4, $5, 'Live', $6, 0)
       RETURNING *`,
      [
        streamer_id,
        account.platform || 'YouTube',
        startTime.toISOString(),
        endTime.toISOString(),
        startTime.toISOString(),
        liveLink
      ]
    );
    schedule = insertRes.rows[0];

    // Catat data penonton awal (live_viewer_history)
    const initialViewers = liveInfo.viewerCount || 0;
    await query(
      `INSERT INTO live_viewer_history (schedule_id, streamer_id, platform, viewer_count)
       VALUES ($1, $2, $3, $4)`,
      [schedule.id, streamer_id, account.platform || 'YouTube', initialViewers]
    );
    return;
  }

  // Jika sudah status Live di DB, kita hanya log history penonton secara periodik
  if (schedule.status === 'Live') {
    const targetStreamerId = schedule.substitute_streamer_id || streamer_id;
    const currentViewers = liveInfo.viewerCount || 0;
    
    const liveLink = liveInfo.liveLink || (account.platform === 'YouTube' ? `https://www.youtube.com/watch?v=${liveInfo.videoId}` : null);
    if (liveLink && schedule.live_link !== liveLink) {
      await query(
        `UPDATE schedule SET live_link = $1 WHERE id = $2`,
        [liveLink, schedule.id]
      );
      schedule.live_link = liveLink;
    }
    
    await query(
      `INSERT INTO live_viewer_history (schedule_id, streamer_id, platform, viewer_count)
       VALUES ($1, $2, $3, $4)`,
      [schedule.id, targetStreamerId, account.platform || 'YouTube', currentViewers]
    );
    return;
  }

  // Jika masih Scheduled, ubah status ke Live
  const now = new Date();
  const scheduledStart = new Date(schedule.start_time);
  const diffMs = now.getTime() - scheduledStart.getTime();
  const latenessMinutes = Math.max(0, Math.floor(diffMs / 60000));
  const liveLink = liveInfo.liveLink || (account.platform === 'YouTube' ? `https://www.youtube.com/watch?v=${liveInfo.videoId}` : null);

  await query(
    `UPDATE schedule
     SET actual_start_time = $1,
         lateness_minutes = $2,
         status = 'Live',
         live_link = $3
     WHERE id = $4`,
    [now.toISOString(), latenessMinutes, liveLink, schedule.id]
  );

  // Tentukan streamer target (pengganti atau asli)
  const targetStreamerId = schedule.substitute_streamer_id || streamer_id;
  const isSubstituting = !!schedule.substitute_streamer_id;

  // Catat data penonton awal (live_viewer_history)
  const initialViewers = liveInfo.viewerCount || 0;
  await query(
    `INSERT INTO live_viewer_history (schedule_id, streamer_id, platform, viewer_count)
     VALUES ($1, $2, $3, $4)`,
    [schedule.id, targetStreamerId, account.platform || 'YouTube', initialViewers]
  );

  // Ambil nama streamer target & telegram_chat_id untuk notifikasi
  const streamerRes = await query('SELECT nama, telegram_username, telegram_chat_id FROM streamers WHERE id = $1', [targetStreamerId]);
  const streamer = streamerRes.rows[0];
  if (!streamer) return;

  // Jika menggantikan, ambil nama streamer asli
  let originalName = '';
  if (isSubstituting) {
    const origRes = await query('SELECT nama FROM streamers WHERE id = $1', [streamer_id]);
    originalName = origRes.rows[0]?.nama || '';
  }

  const mention = streamer.telegram_username
    ? `@${streamer.telegram_username.trim()}`
    : `*${streamer.nama}*`;

  const targetChatId = streamer.telegram_chat_id || null;
  const substituteText = isSubstituting ? ` *(menggantikan ${originalName})*` : '';

  if (latenessMinutes > LATENESS_ALERT_THRESHOLD_MINUTES) {
    // Kirim alert keterlambatan
    const msg =
      `⏰ *LIVE TERLAMBAT — ${streamer.nama}*${substituteText}\n\n` +
      `${mention} terdeteksi mulai live *${formatDuration(latenessMinutes)} terlambat*\n` +
      `• Jadwal: *${scheduledStart.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' })} WIB*\n` +
      `• Platform: ${account.platform || 'YouTube'}\n` +
      `• Aktual: *${now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' })} WIB*\n\n` +
      `_Keterlambatan ini dicatat dalam sistem._`;

    if (targetChatId) {
      await sendNotification(msg, targetChatId);
    } else {
      console.log(`[YouTube Service Alert Skipped]: Streamer ${streamer.nama} has no telegram_chat_id (cannot send lateness japri)`);
    }

    // Log ke tabel notifications untuk target streamer
    await query(
      `INSERT INTO notifications (streamer_id, message, status, type)
       VALUES ($1, $2, 'Sent', 'Alert')`,
      [targetStreamerId, msg]
    );

    console.log(`[YouTube/TikTok Service] ⚠️  ${streamer.nama}${substituteText} terlambat ${latenessMinutes} menit`);
  } else {
    // Live tepat waktu atau dalam toleransi → notif positif
    const msg =
      `🔴 *LIVE DIMULAI — ${streamer.nama}*${substituteText}\n\n` +
      `${mention} sudah mulai live!\n` +
      `• Platform: ${account.platform || 'YouTube'}\n` +
      `• Jam: *${now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' })} WIB*${latenessMinutes > 0 ? ` _(terlambat ${latenessMinutes} mnt)_` : ' ✅ ontime'}`;

    if (targetChatId) {
      await sendNotification(msg, targetChatId);
    } else {
      console.log(`[YouTube Service Notification Skipped]: Streamer ${streamer.nama} has no telegram_chat_id (cannot send live status japri)`);
    }

    console.log(`[YouTube/TikTok Service] 🔴 ${streamer.nama}${substituteText} mulai live${latenessMinutes > 0 ? ` (terlambat ${latenessMinutes} mnt)` : ' (ontime)'}`);
  }
};

// ── Core: Handle channel yang offline (sebelumnya Live) ──────────────────
const handleChannelOffline = async (account, sendNotification = async () => {}) => {
  const { streamer_id, platform } = account;
  const platformName = platform || 'YouTube';

  // Cari jadwal yang sedang berstatus Live (bisa streamer asli atau pengganti) khusus untuk platform ini
  const result = await query(
    `SELECT * FROM schedule
     WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
       AND LOWER(platform) = LOWER($2)
       AND status = 'Live'
       AND actual_start_time IS NOT NULL
       AND actual_end_time IS NULL
     ORDER BY actual_start_time DESC
     LIMIT 1`,
    [streamer_id, platformName]
  );

  const schedule = result.rows[0];
  if (!schedule) return; // Tidak ada sesi live aktif untuk platform ini

  const now = new Date();
  const startTime = new Date(schedule.actual_start_time);
  const durationMs = now.getTime() - startTime.getTime();
  const durationHours = parseFloat((durationMs / 3600000).toFixed(2));

  // Hitung durasi baru yang belum pernah dicatat (mencegah double-counting jika di-recover)
  const previousReported = parseFloat(schedule.live_duration || 0);
  const netDurationHours = Math.max(0, parseFloat((durationHours - previousReported).toFixed(2)));

  // Update schedule → Completed & simpan live_duration terbaru
  await query(
    `UPDATE schedule
     SET actual_end_time = $1,
         live_duration = $2,
         status = 'Completed'
     WHERE id = $3`,
    [now.toISOString(), durationHours, schedule.id]
  );

  // Catat net duration di daily_reports milik target streamer (asli atau pengganti)
  // Menggunakan tanggal mulai live (actual_start_time) agar live malam/dini hari (misal 23:00 - 03:00) tercatat di tanggal hari live dimulai
  const targetReportStreamerId = schedule.substitute_streamer_id || schedule.streamer_id;
  const dateStr = new Date(schedule.actual_start_time || now).toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' }); // YYYY-MM-DD
  
  if (netDurationHours > 0) {
    await query(
      `INSERT INTO daily_reports (streamer_id, tanggal, kategori, live_duration, tiktok_upload, youtube_upload, instagram_upload, facebook_upload, chat_count, registration_count, ftd_count)
       VALUES ($1, $2, 'Streaming', $3, 0, 0, 0, 0, 0, 0, 0)
       ON CONFLICT (streamer_id, tanggal) 
       DO UPDATE SET live_duration = CASE 
         WHEN daily_reports.raw_message IS NOT NULL AND daily_reports.raw_message <> '' THEN daily_reports.live_duration
         ELSE COALESCE(daily_reports.live_duration, 0) + EXCLUDED.live_duration
       END`,
      [targetReportStreamerId, dateStr, netDurationHours]
    );
  }

  const streamerRes = await query('SELECT nama FROM streamers WHERE id = $1', [targetReportStreamerId]);
  const streamer = streamerRes.rows[0];
  const nama = streamer?.nama || `Streamer #${targetReportStreamerId}`;
  const formattedDur = formatDuration(durationMs / 60000);

  console.log(`[YouTube Service] ✅ ${nama} selesai live ${platformName} — durasi: ${formattedDur}`);
};

// Streamer keyword aliases for title attribution
// ⚠️  HANYA masukkan kata yang UNIK dan TIDAK mungkin muncul di judul stream random
// Jangan masukkan kata umum bahasa Indonesia/Inggris seperti: ratu, rival, got, bila, dara, chen, ajo, candle, bray
const STREAMER_KEYWORD_ALIASES = [
  // Brayy: hanya nickname unik "brayy" (double-y) yang unik
  { keywords: ['brayy', 'kaisarbrayy'], canonicalName: 'brayy' },
  // Rival Suhanda: "suhanda" unik, "rivalsuhanda" unik, "bgfibo" unik
  { keywords: ['suhanda', 'rivalsuhanda', 'bgfibo', 'tukanggrafik'], canonicalName: 'rival suhanda' },
  // Ajo: "ajocandle" unik (gabungan nama)
  { keywords: ['ajocandle'], canonicalName: 'ajo' },
  // Tizza/Teizza: "teizza" unik
  { keywords: ['teizza', 'tizza'], canonicalName: 'tizza' },
  // Ratu: "ratu valencia" (dua kata spesifik)
  { keywords: ['ratu valencia'], canonicalName: 'ratu' },
  // Aline: "alliine" unik (triple i), "alinecsp", "alline"
  { keywords: ['alliine', 'alinecsp', 'alline_csp'], canonicalName: 'aline' },
  // Keylaa: "keylaa" (double-a) unik, "keylaatrade"
  { keywords: ['keylaa', 'keylaatrade', 'keylasginals'], canonicalName: 'keylaa' },
  // Laflanca: "laflanca" unik, "qamil", "alvano"
  { keywords: ['laflanca', 'qamil', 'alvano'], canonicalName: 'laflanca' },
  // Syabila: "syabila" unik (nama spesifik)
  { keywords: ['syabila'], canonicalName: 'syabila' },
  // Bagas: "bagasdemn" unik, "bangbas"
  { keywords: ['bagasdemn', 'bangbas', 'bgbas'], canonicalName: 'bagas' },
  // Katrineely: "katrineely" unik, "katrinee", "snrholic", "snrdiary"
  { keywords: ['katrineely', 'katrinee', 'snrholic', 'snrdiary'], canonicalName: 'katrineely' },
  // BG Chenn: "bgchenn" unik, "masterteknikal", "anandarioo"
  { keywords: ['bgchenn', 'masterteknikal', 'anandarioo', 'chenn'], canonicalName: 'bg chenn' },
];

// Helper: whole-word match (tidak boleh substring acak)
const matchesWholeWord = (text, word) => {
  // Escape regex special chars di word
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // Whole word: dikelilingi non-alphanumeric atau awal/akhir string
  const re = new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i');
  return re.test(text);
};

// Helper to match streamer by live title
const findStreamerByLiveTitle = (title, streamers) => {
  if (!title) return null;
  const normalizedTitle = title.toLowerCase();
  
  // 1. Prioritas tertinggi: cek alias keyword dengan whole-word matching
  for (const aliasGroup of STREAMER_KEYWORD_ALIASES) {
    for (const kw of aliasGroup.keywords) {
      // Hanya match jika keyword minimal 4 karakter (hindari kata umum pendek)
      if (kw.length >= 4 && matchesWholeWord(normalizedTitle, kw)) {
        const matched = streamers.find(s =>
          s.nama.toLowerCase().includes(aliasGroup.canonicalName) ||
          aliasGroup.canonicalName.includes(s.nama.toLowerCase())
        );
        if (matched) {
          console.log(`[TitleMatch] Keyword "${kw}" cocok → streamer: ${matched.nama}`);
          return matched;
        }
      }
    }
  }

  // 2. Match nama lengkap streamer (whole-word)
  const sortedStreamers = [...streamers].sort((a, b) => b.nama.length - a.nama.length);
  for (const streamer of sortedStreamers) {
    const normalizedName = streamer.nama.toLowerCase();
    if (matchesWholeWord(normalizedTitle, normalizedName)) {
      console.log(`[TitleMatch] Nama penuh "${normalizedName}" cocok (whole-word) → ${streamer.nama}`);
      return streamer;
    }
  }

  // 3. Match per-part nama (whole-word, minimal 5 karakter agar tidak false positive)
  for (const streamer of sortedStreamers) {
    const parts = streamer.nama.toLowerCase().split(/\s+/).filter(p => p.length >= 5);
    for (const part of parts) {
      if (matchesWholeWord(normalizedTitle, part)) {
        console.log(`[TitleMatch] Part "${part}" cocok (whole-word) → ${streamer.nama}`);
        return streamer;
      }
    }
  }

  // Tidak ada yang cocok → kembalikan null, jangan tebak-tebak
  return null;
};

// ── MAIN EXPORT: checkYouTubeLiveStatus ──────────────────────────────────
/**
 * Dipanggil oleh cron job tiap 1 jam.
 * Mengecek semua channel YouTube yang terdaftar di streamer_accounts.
 * 
 * @param {Function} sendNotification - Fungsi untuk kirim pesan ke Telegram grup
 */
export const checkYouTubeLiveStatus = async (sendNotification = async () => {}) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    console.log('[YouTube Service] YOUTUBE_API_KEY tidak set, menggunakan Smart HTML Scraper (0 Quota).');
  }

  // Bersihkan buffer confirmation yang sudah expired (> 2 jam) di awal setiap cycle
  await dbBuffer.cleanup();

  // Ambil semua akun YouTube (baik yang punya channel_id maupun link / username)
  const accountsRes = await query(
    `SELECT sa.id, sa.streamer_id, sa.channel_id, sa.username, sa.link, s.nama
     FROM streamer_accounts sa
     JOIN streamers s ON sa.streamer_id = s.id
     WHERE sa.platform = 'YouTube'
       AND ((sa.channel_id IS NOT NULL AND sa.channel_id <> '') OR (sa.link IS NOT NULL AND sa.link <> '') OR (sa.username IS NOT NULL AND sa.username <> ''))`
  );

  const accounts = accountsRes.rows;
  if (accounts.length === 0) {
    console.log('[YouTube Service] Tidak ada channel YouTube terdaftar.');
  } else {
    console.log(`[YouTube Service] Checking ${accounts.length} YouTube channel(s)...`);

      const getTargetId = (a) => a.channel_id || a.link || a.username;
      const uniqueChannels = [...new Map(accounts.map(a => [getTargetId(a), a])).values()];

      for (const account of uniqueChannels) {
        try {
          const targetIdentifier = getTargetId(account);
          const liveInfo = await checkChannelLiveStatus(targetIdentifier, apiKey);

          if (liveInfo.isLive) {
            // Channel sedang live → cari semua streamer yang pakai channel ini
            const channelAccounts = accounts.filter(a => getTargetId(a) === targetIdentifier);

            // Cocokkan judul live stream dengan nama streamer yang terdaftar
            const streamersRes = await query('SELECT id, nama FROM streamers');
            const matchedStreamer = findStreamerByLiveTitle(liveInfo.title, streamersRes.rows);

            // Tentukan target account dan substitute jika ada
            let defaultAcc = null;
            let substituteStreamerId = null;
            let bestSchedule = null;

            if (matchedStreamer) {
              const matchedAcc = channelAccounts.find(a => a.streamer_id === matchedStreamer.id);
              if (matchedAcc) {
                // Jika streamer yang terdeteksi dari judul adalah pemilik resmi channel ini, set sebagai defaultAcc langsung
                defaultAcc = matchedAcc;
                console.log(`[YouTube Service] Pengecekan judul live: "${liveInfo.title}" cocok dengan pemilik resmi channel: "${matchedStreamer.nama}".`);
                bestSchedule = await findMatchingSchedule(defaultAcc.streamer_id, liveInfo.videoId);
              } else {
                // Jika tidak terdaftar sebagai pemilik channel ini, terapkan substitusi (tamu/streamer lain)
                substituteStreamerId = matchedStreamer.id;
                defaultAcc = channelAccounts[0]; // fallback ke pemilik utama
                console.log(`[YouTube Service] Pengecekan judul live: "${liveInfo.title}" cocok dengan streamer pengganti: "${matchedStreamer.nama}". Menerapkan substitusi.`);
                bestSchedule = await findMatchingSchedule(defaultAcc.streamer_id, liveInfo.videoId);
              }
            } else {
              // Jika tidak ada nama yang cocok di judul, cari jadwal terdekat di antara SEMUA pemilik resmi channel ini
              let bestScheduleDiff = Infinity;
              for (const acc of channelAccounts) {
                const schedule = await findMatchingSchedule(acc.streamer_id, liveInfo.videoId);
                if (schedule) {
                  const diff = Math.abs(new Date(schedule.start_time) - new Date());
                  if (diff < bestScheduleDiff) {
                    bestScheduleDiff = diff;
                    bestSchedule = schedule;
                    defaultAcc = acc;
                  }
                }
              }
              // Jika tidak ada jadwal yang cocok sama sekali untuk semua pemilik, fallback ke pemilik pertama
              if (!defaultAcc) {
                defaultAcc = channelAccounts[0];
              }
            }

            if (bestSchedule) {
              // Jika jadwal sudah Live, perbarui substitute jika berubah
              if (bestSchedule.status === 'Live') {
                if (substituteStreamerId && bestSchedule.substitute_streamer_id !== substituteStreamerId) {
                  await query(
                    `UPDATE schedule SET substitute_streamer_id = $1 WHERE id = $2`,
                    [substituteStreamerId, bestSchedule.id]
                  );
                  bestSchedule.substitute_streamer_id = substituteStreamerId;
                }
              } else {
                // Masih Scheduled -> Ubah status ke Live dengan substitute jika ada
                const actualStart = liveInfo.actualStartTime || new Date();
                const scheduledStart = new Date(bestSchedule.start_time);
                const diffMs = actualStart.getTime() - scheduledStart.getTime();
                const latenessMinutes = Math.max(0, Math.floor(diffMs / 60000));

                const liveLink = `https://www.youtube.com/watch?v=${liveInfo.videoId}`;

                // ── Guard: Cross-channel videoId dedup (Scheduled→Live) ──────────────
                // Satu video tidak mungkin live di dua channel berbeda sekaligus.
                const crossCheck = await query(
                  `SELECT sc.id, s.nama FROM schedule sc
                   JOIN streamers s ON sc.streamer_id = s.id
                   WHERE sc.live_link = $1
                     AND sc.status = 'Live'
                     AND sc.streamer_id != $2
                   LIMIT 1`,
                  [liveLink, defaultAcc.streamer_id]
                );
                if (crossCheck.rows.length > 0) {
                  const other = crossCheck.rows[0];
                  console.log(`[YouTube Service] ⛔ Cross-channel dedup (Scheduled→Live): video ${liveInfo.videoId} sudah Live milik ${other.nama}. Skip update jadwal #${bestSchedule.id}.`);
                } else {
                  await query(
                    `UPDATE schedule
                     SET actual_start_time = $1,
                         lateness_minutes = $2,
                         status = 'Live',
                         substitute_streamer_id = $3,
                         live_link = $4
                     WHERE id = $5`,
                    [actualStart.toISOString(), latenessMinutes, substituteStreamerId, liveLink, bestSchedule.id]
                  );
                }
              }
 
              // Panggil handleChannelLive dengan defaultAcc (akan membaca update status/substitute terbaru)
              await handleChannelLive(defaultAcc, liveInfo, sendNotification);
            } else {
              // Live di luar jadwal → pertimbangkan auto-create schedule instan
              if (defaultAcc) {
                const targetStreamerId = substituteStreamerId || defaultAcc.streamer_id;
                const liveLink = `https://www.youtube.com/watch?v=${liveInfo.videoId}`;
                const displayName = matchedStreamer ? matchedStreamer.nama : defaultAcc.nama;

                // ── Guard 1: Deduplication — skip jika sudah ada sesi Live aktif ──────────
                const existingLive = await query(
                  `SELECT id FROM schedule
                   WHERE streamer_id = $1
                     AND platform = 'YouTube'
                     AND status = 'Live'
                   LIMIT 1`,
                  [targetStreamerId]
                );
                if (existingLive.rows.length > 0) {
                  console.log(`[YouTube Service] Dedup: ${displayName} sudah punya sesi Live aktif. Skip auto-create.`);
                  continue;
                }

                // ── Guard 2: Cek video yang sama baru saja selesai (< 5 menit) ───────────
                const recentCompletion = await query(
                  `SELECT id FROM schedule
                   WHERE streamer_id = $1
                     AND status = 'Completed'
                     AND live_link = $2
                     AND actual_end_time >= NOW() - INTERVAL '5 minutes'
                   LIMIT 1`,
                  [targetStreamerId, liveLink]
                );
                if (recentCompletion.rows.length > 0) {
                  console.log(`[YouTube Service] ${displayName} baru saja selesai stream (< 5 mnt). Menolak auto-create schedule ganda.`);
                  continue;
                }

                // ── Guard 3: Cross-channel videoId dedup ─────────────────────────────────
                // Satu video YouTube TIDAK MUNGKIN live di dua channel berbeda sekaligus.
                // Jika videoId ini sudah dipakai oleh streamer LAIN sebagai Live,
                // berarti ini adalah video rekomendasi palsu yang lolos channel check.
                // Tolak segera — jangan create schedule baru.
                const crossChannelLive = await query(
                  `SELECT sc.id, s.nama FROM schedule sc
                   JOIN streamers s ON sc.streamer_id = s.id
                   WHERE sc.live_link = $1
                     AND sc.status = 'Live'
                     AND sc.streamer_id != $2
                   LIMIT 1`,
                  [liveLink, targetStreamerId]
                );
                if (crossChannelLive.rows.length > 0) {
                  const other = crossChannelLive.rows[0];
                  console.log(`[YouTube Service] ⛔ Cross-channel dedup: video ${liveInfo.videoId} sudah Live milik ${other.nama} (schedule #${other.id}). Mustahil live di 2 channel — tolak sebagai video rekomendasi palsu.`);
                  await dbBuffer.delete(targetIdentifier); // hapus buffer agar tidak persist
                  continue;
                }

                // ── Guard 3: 2-Strike Confirmation (DB-Backed, Persistent) ───────────────────
                // Buffer tersimpan di database → bertahan meski PM2 restart / server reboot
                // BYPASS: jika stream sudah berjalan > 2 menit (confirmed stable live dari API/scraper)
                const now = new Date();

                // Bypass 2-strike jika stream sudah > 2 menit berjalan
                const actualStartTime = liveInfo.actualStartTime || null;
                const streamRunningMs = actualStartTime ? (now.getTime() - new Date(actualStartTime).getTime()) : 0;
                const isAlreadyRunningLong = streamRunningMs > 2 * 60 * 1000; // > 2 menit

                if (isAlreadyRunningLong) {
                  console.log(`[YouTube Service] ✅ ${displayName} bypass 2-strike (stream sudah berjalan ${Math.floor(streamRunningMs/60000)} menit). Langsung create schedule...`);
                  // Langsung lanjut ke create schedule, skip guard 3
                } else {
                  // Cek buffer dari database (persistent, survive restart)
                  const pending = await dbBuffer.get(targetIdentifier);

                  if (!pending || pending.video_id !== liveInfo.videoId) {
                    // Deteksi pertama kali → simpan ke DB buffer, tunggu siklus berikutnya
                    await dbBuffer.set(targetIdentifier, liveInfo.videoId, displayName);
                    console.log(`[YouTube Service] 🟡 ${displayName} terdeteksi live PERTAMA (video: ${liveInfo.videoId}). Tunggu konfirmasi siklus ke-2 (~2 menit)...`);
                    continue;
                  }

                  const elapsedMs = now.getTime() - new Date(pending.first_seen_at).getTime();
                  if (elapsedMs < PENDING_CONFIRM_MS) {
                    console.log(`[YouTube Service] 🟡 ${displayName} masih dalam buffer konfirmasi DB (${Math.floor(elapsedMs/60000)} mnt < 2 mnt). Menunggu...`);
                    continue;
                  }
                }

                // ── Confirmed! Buat schedule instan ──────────────────────────────────────────
                await dbBuffer.delete(targetIdentifier); // Hapus dari buffer setelah dikonfirmasi
                console.log(`[YouTube Service] 🔴 ${displayName} DIKONFIRMASI live YouTube di luar jadwal. Membuat schedule instan...`);
                
                const startTime = liveInfo.actualStartTime || new Date(now.getTime() - 15 * 60 * 1000);
                const endTime = new Date(startTime.getTime() + 2 * 60 * 60 * 1000);
 
                const insertRes = await query(
                  `INSERT INTO schedule (streamer_id, platform, start_time, end_time, status, actual_start_time, substitute_streamer_id, live_link)
                   VALUES ($1, 'YouTube', $2, $3, 'Live', $4, $5, $6)
                   RETURNING id`,
                  [defaultAcc.streamer_id, startTime.toISOString(), endTime.toISOString(), startTime.toISOString(), substituteStreamerId, liveLink]
                );

                const newScheduleId = insertRes.rows[0].id;
                await query(
                  `INSERT INTO live_viewer_history (schedule_id, streamer_id, platform, viewer_count)
                   VALUES ($1, $2, 'YouTube', $3)`,
                  [newScheduleId, targetStreamerId, liveInfo.viewerCount || 0]
                );

                const chatRes = await query('SELECT telegram_username, telegram_chat_id FROM streamers WHERE id = $1', [targetStreamerId]);
                const targetChatId = chatRes.rows[0]?.telegram_chat_id;
                const teleUser = chatRes.rows[0]?.telegram_username;
                const mention = teleUser ? `@${teleUser.trim()}` : `*${displayName}*`;
                
                const substituteText = substituteStreamerId ? ` *(menggantikan ${defaultAcc.nama})*` : '';
                const msg = `🔴 *LIVE YOUTUBE DIMULAI — ${displayName}*${substituteText} (Di Luar Jadwal)\n\n${mention} mulai live di luar jadwal resmi.\n• Jam: *${now.toLocaleTimeString('id-ID', { timeZone: 'Asia/Jakarta', hour: '2-digit', minute: '2-digit' })} WIB*\n_Sesi ekstra ini tetap dicatat di laporan jam live._`;
                
                if (targetChatId) {
                  await sendNotification(msg, targetChatId);
                }
              }
            }
            // Hapus offline buffer karena channel aktif live
            await offlineBuffer.delete(targetIdentifier);
          } else {
            // Channel offline → periksa apakah ada schedule aktif yang perlu ditutup
            const channelAccounts = accounts.filter(a => getTargetId(a) === targetIdentifier);
            const streamerIds = channelAccounts.map(a => a.streamer_id);

            const activeLiveRes = await query(
              `SELECT id, streamer_id FROM schedule
               WHERE (streamer_id = ANY($1) OR substitute_streamer_id = ANY($1))
                 AND LOWER(platform) = 'youtube'
                 AND status = 'Live'
                 AND actual_start_time IS NOT NULL
                 AND actual_end_time IS NULL`,
              [streamerIds]
            );

            if (activeLiveRes.rows.length > 0) {
              // Ada sesi Live aktif yang terdeteksi offline -> gunakan grace period 4 menit
              const pendingOffline = await offlineBuffer.get(targetIdentifier);
              const now = new Date();

              if (!pendingOffline) {
                // Deteksi offline pertama kali -> simpan ke offline buffer, jangan langsung tutup
                await offlineBuffer.set(targetIdentifier);
                console.log(`[YouTube Service] 🟡 Channel ${targetIdentifier} terdeteksi offline PERTAMA. Buffer toleransi 4 menit sebelum sesi ditutup.`);
              } else {
                const elapsedMs = now.getTime() - new Date(pendingOffline.first_seen_at).getTime();
                if (elapsedMs >= 4 * 60 * 1000) {
                  // Dikonfirmasi benar-benar offline selama 4 menit -> tutup sesi
                  await offlineBuffer.delete(targetIdentifier);
                  await dbBuffer.delete(targetIdentifier);
                  console.log(`[YouTube Service] 🏁 Channel ${targetIdentifier} dikonfirmasi offline (> 4 mnt). Menutup sesi live...`);
                  for (const acc of channelAccounts) {
                    await handleChannelOffline(acc, sendNotification);
                  }
                } else {
                  console.log(`[YouTube Service] 🟡 Channel ${targetIdentifier} dalam masa tenggang offline (${Math.floor(elapsedMs / 60000)}/4 mnt). Menjaga status Live.`);
                }
              }
            } else {
              // Tidak ada sesi live aktif -> bersihkan buffer
              await offlineBuffer.delete(targetIdentifier);
              await dbBuffer.delete(targetIdentifier);
            }
          }

          // Jeda kecil antar request agar tidak rate-limit
          await new Promise(r => setTimeout(r, 500));
        } catch (err) {
          console.error(`[YouTube Service] Error processing channel ${account.channel_id}:`, err.message);
        }
      }
      console.log('[YouTube Service] Live status check complete.');
    }
};

// ── CORE: DETEKSI LIVE TIKTOK SECARA OTOMATIS (24/7) ───────────────────────

/**
 * Cek status live satu akun TikTok via SIGI_STATE parser resmi
 */
export const checkTikTokUserLive = async (username) => {
  if (!username) return { isLive: false, roomId: null, title: null, viewerCount: 0 };
  const cleanUser = username.replace(/^@/, '').trim();
  const url = `https://www.tiktok.com/@${cleanUser}/live`;

  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(9000),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        'Accept-Language': 'en-US,en;q=0.9',
      }
    });
    if (!res.ok) return { isLive: false, roomId: null, title: null, viewerCount: 0 };

    const html = await res.text();
    const sigiMatch = html.match(/<script id="SIGI_STATE" type="application\/json">([\s\S]+?)<\/script>/);
    if (sigiMatch) {
      const sigi = JSON.parse(sigiMatch[1]);
      const liveRoomStatus = sigi.LiveRoom?.liveRoomStatus;
      const roomStatus = sigi.LiveRoom?.liveRoomUserInfo?.liveRoom?.status;

      // liveRoomStatus === 2 menandakan streamer sedang aktif Live di TikTok saat ini
      const isLive = liveRoomStatus === 2 || (liveRoomStatus === 1 && roomStatus === 2);
      const roomId = sigi.LiveRoom?.liveRoomUserInfo?.user?.roomId || null;
      const title = sigi.LiveRoom?.liveRoomUserInfo?.liveRoom?.title || null;
      const viewerCount = sigi.LiveRoom?.liveRoomUserInfo?.liveRoom?.liveRoomStats?.userCount || 0;

      return {
        isLive,
        roomId,
        title,
        viewerCount,
        liveLink: `https://www.tiktok.com/@${cleanUser}/live`
      };
    }

    // Fallback: __UNIVERSAL_DATA_FOR_REHYDRATION__ jika SIGI_STATE tidak tersedia
    const univMatch = html.match(/<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application\/json">([\s\S]+?)<\/script>/);
    if (univMatch) {
      const univ = JSON.parse(univMatch[1]);
      const liveDetail = univ?.__DEFAULT_SCOPE__?.['webapp.live-detail'] || {};
      const liveRoom = liveDetail?.liveRoom || {};
      const status = liveRoom?.status;
      const isLive = status === 2;
      return {
        isLive,
        roomId: liveRoom?.roomId || null,
        title: liveRoom?.title || null,
        viewerCount: liveRoom?.liveRoomStats?.userCount || 0,
        liveLink: `https://www.tiktok.com/@${cleanUser}/live`
      };
    }

    return { isLive: false, roomId: null, title: null, viewerCount: 0 };
  } catch (err) {
    console.warn(`[TikTok Live Check Error] @${cleanUser}: ${err.message}`);
    return { isLive: false, roomId: null, title: null, viewerCount: 0 };
  }
};

/**
 * Mengecek semua akun TikTok streamer yang terdaftar di streamer_accounts
 */
export const checkTikTokLiveStatus = async (sendNotification = async () => {}) => {
  try {
    const accountsRes = await query(`
      SELECT sa.id, sa.streamer_id, sa.username, sa.link, s.nama
      FROM streamer_accounts sa
      JOIN streamers s ON sa.streamer_id = s.id
      WHERE sa.platform = 'TikTok'
        AND COALESCE(s.status, 'active') = 'active'
      ORDER BY s.nama ASC
    `);

    const accounts = accountsRes.rows;
    if (accounts.length === 0) return;

    console.log(`[TikTok Service] Checking ${accounts.length} TikTok account(s) for live status...`);

    for (const acc of accounts) {
      try {
        const liveInfo = await checkTikTokUserLive(acc.username);

        const bufferKey = `tt_${acc.username}`;
        if (liveInfo.isLive) {
          await offlineBuffer.delete(bufferKey);
          console.log(`[TikTok Service] 🔴 ${acc.nama} (@${acc.username}) TERDETEKSI LIVE TIKTOK!`);
          await handleChannelLive(acc, liveInfo, sendNotification);
        } else {
          // Periksa apakah ada jadwal aktif berstatus Live untuk akun ini
          const activeLiveRes = await query(
            `SELECT id FROM schedule
             WHERE (streamer_id = $1 OR substitute_streamer_id = $1)
               AND LOWER(platform) = 'tiktok'
               AND status = 'Live'
               AND actual_start_time IS NOT NULL
               AND actual_end_time IS NULL`,
            [acc.streamer_id]
          );

          if (activeLiveRes.rows.length > 0) {
            const pendingOffline = await offlineBuffer.get(bufferKey);
            const now = new Date();

            if (!pendingOffline) {
              await offlineBuffer.set(bufferKey);
              console.log(`[TikTok Service] 🟡 Akun @${acc.username} terdeteksi offline PERTAMA. Buffer toleransi 4 menit.`);
            } else {
              const elapsedMs = now.getTime() - new Date(pendingOffline.first_seen_at).getTime();
              if (elapsedMs >= 4 * 60 * 1000) {
                await offlineBuffer.delete(bufferKey);
                console.log(`[TikTok Service] 🏁 Akun @${acc.username} dikonfirmasi offline (> 4 mnt). Menutup sesi live...`);
                await handleChannelOffline(acc, sendNotification);
              } else {
                console.log(`[TikTok Service] 🟡 Akun @${acc.username} dalam masa tenggang offline (${Math.floor(elapsedMs / 60000)}/4 mnt).`);
              }
            }
          } else {
            await offlineBuffer.delete(bufferKey);
          }
        }

        await new Promise(r => setTimeout(r, 400));
      } catch (err) {
        console.error(`[TikTok Service] Error processing account @${acc.username}:`, err.message);
      }
    }

    console.log('[TikTok Service] Live status check complete.');
  } catch (err) {
    console.error('[TikTok Service] Error in checkTikTokLiveStatus:', err.message);
  }
};
