import { query } from '../config/db.js';

// ============================================================
// MONTH MAP (Indonesian + English)
// ============================================================
const MONTH_MAP = {
  januari: '01', jan: '01',
  februari: '02', pebruari: '02', feb: '02',
  maret: '03', mar: '03',
  april: '04', apr: '04',
  mei: '05', may: '05',
  juni: '06', jun: '06', june: '06', juny: '06',
  juli: '07', jul: '07', july: '07',
  agustus: '08', agt: '08', aug: '08', august: '08',
  september: '09', sep: '09', sept: '09',
  oktober: '10', okt: '10', oct: '10', october: '10',
  november: '11', nopember: '11', nov: '11',
  desember: '12', des: '12', dec: '12', december: '12',
};


// ============================================================
// UTILITY FUNCTIONS
// ============================================================

/** Extract first integer from a string (handles "3,5" → 3, "1(udah)" → 1) */
const toInt = (str) => {
  if (!str || typeof str !== 'string') return 0;
  const val = str.trim();
  if (val === '-' || val === '') return 0;
  // "minggu (1), senin (1)" → sum all numbers
  const nums = val.match(/\d+/g);
  if (!nums) return 0;
  // If multiple numbers and contains text like "minggu", "senin" → sum them
  if (nums.length > 1 && /[a-zA-Z]/.test(val)) {
    return nums.reduce((a, b) => a + parseInt(b), 0);
  }
  return Math.round(parseFloat(nums[0].replace(',', '.')));
};

/** Strip all emoji characters (leading, trailing, and components) globally while keeping numbers intact */
const stripEmoji = (str) =>
  str.replace(/(?![0-9#*])[\p{Extended_Pictographic}\p{Emoji_Component}\p{Emoji_Modifier}]/gu, '').trim();

/** Build ISO date from day/month/year parts with auto-correction for template year and month typos */
const buildDate = (day, monthStr, year, fallbackDateStr = null) => {
  const key = monthStr.toLowerCase().replace(/[^a-z]/g, '');
  const month = MONTH_MAP[key];
  if (!month) return null;
  
  const referenceDate = fallbackDateStr ? new Date(fallbackDateStr + 'T12:00:00') : new Date();
  const refYear = referenceDate.getFullYear();
  const refMonth = referenceDate.getMonth() + 1; // 1-12
  
  let yr = refYear;
  if (year) {
    yr = parseInt(year, 10);
  }
  
  // Construct the parsed date object
  let parsedDate = new Date(`${yr}-${month}-${String(day).padStart(2, '0')}T12:00:00`);
  const today = new Date();
  
  // Calculate date difference in days
  const diffTime = Math.abs(referenceDate - parsedDate);
  const diffDays = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
  
  // If the parsed date is more than 3 days in the past or future,
  // it is highly likely a template month/year typo. Auto-correct using the reference date.
  if (isNaN(parsedDate.getTime()) || diffDays > 3) {
    let targetMonth = refMonth;
    let targetYear = refYear;
    
    const parsedDayInt = parseInt(day, 10);
    const refDayInt = referenceDate.getDate();
    
    // Boundary check for month crossings (e.g. report on 30th/31st but ref is 1st/2nd of next month)
    if (parsedDayInt > 25 && refDayInt < 5) {
      targetMonth = refMonth - 1;
      if (targetMonth === 0) {
        targetMonth = 12;
        targetYear = refYear - 1;
      }
    } else if (parsedDayInt < 5 && refDayInt > 25) {
      targetMonth = refMonth + 1;
      if (targetMonth === 13) {
        targetMonth = 1;
        targetYear = refYear + 1;
      }
    }
    
    const correctedMonthStr = String(targetMonth).padStart(2, '0');
    return `${targetYear}-${correctedMonthStr}-${String(day).padStart(2, '0')}`;
  }
  
  return `${yr}-${month}-${String(day).padStart(2, '0')}`;
};

// Parse header date string into YYYY-MM-DD
const parseHeaderDate = (dateStr) => {
  if (!dateStr) return null;
  const parts = dateStr.split(/[\/\.-]/);
  if (parts.length === 3) {
    let day = parts[0].padStart(2, '0');
    let month = parts[1].padStart(2, '0');
    let year = parts[2];
    if (year.length === 2) {
      year = '20' + year;
    }
    return `${year}-${month}-${day}`;
  }
  return null;
};

// ============================================================
// STEP 1: Strip Telegram export message header
// "[DD/MM/YYYY HH.MM] SenderName: ..." (supports various separators)
// ============================================================
const stripTelegramHeader = (rawText) => {
  const match = rawText.match(/^\[([\d/\.-]+)\s+([\d.:\s\w]+)\]\s+([^:]+):\s*/i);
  if (match) {
    const fallbackDate = parseHeaderDate(match[1]);
    const fallbackSender = match[3].trim();
    return { fallbackDate, fallbackSender, body: rawText.slice(match[0].length).trim() };
  }
  return { fallbackDate: null, fallbackSender: null, body: rawText.trim() };
};

// ============================================================
// STEP 2: Parse date from message body
// ============================================================
const parseDate = (text, fallbackDate) => {
  // A: 📆 / HARI / TANGGAL : (RABU /) 3 sep 2025
  const tanggalMatch = text.match(/(?:HARI\s*\/\s*)?TANGGAL\s*:\s*([^\n]+)/i)
    || text.match(/📆\s*:?\s*([^\n]+)/u);

  if (tanggalMatch) {
    const raw = tanggalMatch[1].trim();
    // Skip if value is just "STREAMING" or "NON STREAMING"
    if (!/^(?:non\s+)?streaming$/i.test(raw)) {
      const d = parseDateString(raw, fallbackDate);
      if (d) return d;
    }
  }

  // B: 📅Wednesday 3 Sep 2025  or  📝Thursday 4 Sep 2025
  const emojiDate = text.match(/[📅📝]\s*(?:\w+\s+)?(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/u);
  if (emojiDate) {
    const d = buildDate(emojiDate[1], emojiDate[2], emojiDate[3], fallbackDate);
    if (d) return d;
  }

  // C: First few lines — Indonesian day + date (e.g. "Selasa 2 september")
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  for (const line of lines.slice(0, 3)) {
    const m = line.match(/(?:senin|selasa|rabu|kamis|jumat|sabtu|minggu)\s+(\d{1,2})\s+([a-zA-Z]+)(?:\s+(\d{4}))?/i);
    if (m) {
      const d = buildDate(m[1], m[2], m[3], fallbackDate);
      if (d) return d;
    }
  }

  return fallbackDate || new Date().toISOString().slice(0, 10);
};

/** Parse a raw date string that may be multi-date or with day name prefix */
const parseDateString = (raw, fallbackDate) => {
  if (!raw) return null;
  const cleanRaw = raw.replace(/^\//, '').trim();

  // Handle ranges like "1-7 JUL 2026" or "30 juni- 7 july 2026"
  if (cleanRaw.includes('-') || cleanRaw.toLowerCase().includes('sampai') || cleanRaw.toLowerCase().includes('s/d')) {
    const parts = cleanRaw.split(/[-]|sampai|s\/d/i);
    if (parts.length > 1) {
      const secondPart = parts[1].trim();
      const d = parseDateString(secondPart, fallbackDate);
      if (d) return d;
    }
  }

  // Handle slash ranges: "8/9 Juli 2025" or "8 / 9 Juli 2025"
  const slashRange = cleanRaw.match(/^(\d{1,2})\s*[\/]\s*(\d{1,2})\s+([A-Za-z]+.*)$/);
  if (slashRange) {
    const secondPart = `${slashRange[2]} ${slashRange[3]}`.trim();
    const d = parseDateString(secondPart, fallbackDate);
    if (d) return d;
  }

  // Numeric dates: "10/07/2026", "10-07-2026", or "10.07.2026"
  let numDateMatch = cleanRaw.match(/^(\d{1,2})[\/\.-](\d{1,2})[\/\.-](\d{2,4})$/);
  if (numDateMatch) {
    let day = numDateMatch[1].padStart(2, '0');
    let month = numDateMatch[2].padStart(2, '0');
    let year = numDateMatch[3];
    if (year.length === 2) year = '20' + year;
    return `${year}-${month}-${day}`;
  }

  // Multi-date with comma: "18,19,20, sep 2025"
  let m = cleanRaw.match(/(\d{1,2})[,\/\s][\d,\/\s]*([A-Za-z]+)\s*(\d{4})/);
  if (m) return buildDate(m[1], m[2], m[3], fallbackDate);

  // Normal: "3 sep 2025" or "RABU / 3 sep 2025"
  m = cleanRaw.match(/(?:\w+\s*\/\s*)?(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/);
  if (m) return buildDate(m[1], m[2], m[3], fallbackDate);

  // Without year: "3 sep"
  m = cleanRaw.match(/(\d{1,2})\s+([A-Za-z]+)/);
  if (m) return buildDate(m[1], m[2], null, fallbackDate);

  return null;
};

// ============================================================
const extractName = (text) => {
  // A0: Explicit "Nama : VALUE" or "NAMA: VALUE" field check (highest priority)
  const explicitNameMatch = text.match(/^\s*Nama\s*:\s*([^\n\r]+)/mi);
  if (explicitNameMatch) {
    const candidate = normalizeName(explicitNameMatch[1]);
    if (candidate) return candidate;
  }

  // A: Lines with person emoji before name, allow optional leading whitespace
  // e.g. "👱🏻‍♀️ : Dara / katrinee_09"  "😎: laflanca/ Qamil"  "🙋🏼 : Anandarioo" "🤩:Ratu"
  const personEmojiRE = /^\s*[👱🙋😎👤👩👨🧑🤩✈]\S*?\s*:?\s*([^\n\r]+)/mu;
  const personMatch = text.match(personEmojiRE);
  if (personMatch) {
    const candidate = normalizeName(personMatch[1]);
    if (candidate) return candidate;
  }

  // A2: Lines starting with a colon (e.g. ": laflanca/ Qamil alvano")
  const colonMatch = text.match(/^\s*:\s*([^:\n\r]+)/m);
  if (colonMatch) {
    const candidate = normalizeName(colonMatch[1]);
    if (candidate) return candidate;
  }

  // B: Line starting with non-person emoji then name (e.g. "✈️Brayy")
  const emojiPrefixRE = /^\s*[\p{Emoji}]+([A-Za-z][^\n]{1,25})/mu;
  const emojiPrefixMatch = text.match(emojiPrefixRE);
  if (emojiPrefixMatch) {
    const candidate = emojiPrefixMatch[1].trim();
    // Must not be a date or keyword
    if (!/^(?:STREAMING|NON|HARI|TANGGAL|\d)/i.test(candidate) && candidate.length < 40) {
      const normalized = normalizeName(candidate);
      if (normalized) return normalized;
    }
  }

  // C: Standalone name line (after header, before UPLOAD section)
  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);
  const headerKeywords = /^(?:STREAMING|NON STREAMING|NONSTREAM|📆|📅|📝|HARI|TANGGAL|UPLOAD|SESI|CHAT|JUMLAH)/i;
  let passedHeader = false;

  for (const line of lines) {
    if (headerKeywords.test(line)) {
      passedHeader = true;
      continue;
    }
    if (passedHeader && line.length > 0 && line.length < 40 && !line.includes(':')) {
      const clean = stripEmoji(line);
      if (clean.length > 0 && /[A-Za-z]/.test(clean)) {
        const normalized = normalizeName(clean);
        if (normalized) return normalized;
      }
    }
    if (/UPLOAD/i.test(line)) break;
  }

  return null;
};

/** Clean and normalize a raw name string */
const normalizeName = (raw) => {
  if (!raw) return null;
  let name = raw.trim();
  // Strip leading "Streamer:" prefix
  name = name.replace(/^streamer\s*:\s*/i, '').trim();
  // Strip leading "@" sign from Telegram username formats
  name = name.replace(/^@+/, '').trim();
  // Strip leading/trailing emoji
  name = stripEmoji(name);
  // Remove special chars that aren't part of a name
  name = name.replace(/[📀✅❌⭐️📌]/g, '').trim();
  // Strip colon at start
  name = name.replace(/^[:\s]+/, '').trim();
  // Take first part before " / " (name / username) or "/" after >2 chars
  if (name.includes(' / ')) name = name.split(' / ')[0].trim();
  else if (name.includes('/') && name.indexOf('/') > 2) name = name.split('/')[0].trim();
  
  // Trim again
  name = name.trim();

  // Rejection rules: ignore day names, date/time words, and numeric strings
  const dayNames = /^(?:senin|selasa|rabu|kamis|jumat|sabtu|minggu|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/i;
  const ignoreKeywords = /^(?:upload|vidio|video|live|jam|sesi|chat|registrasi|ftd|ttd|total|nonstream|streaming|hari|tanggal|nama|streamer|rekap|laporan)$/i;
  const isDateOrNumber = /^[\d\s.,\/\-()]+$/;
  const containsYear = /\b\d{4}\b/;
  const containsMonth = /\b(?:jan|feb|mar|apr|mei|may|jun|jul|aug|agt|sep|okt|oct|nov|dec|des)[a-z]*\b/i;
  // Reject strings that contain time/duration keywords like "2 jam", "3 sesi"
  const containsDurationWord = /\b(?:jam|sesi|menit|detik|video|vidio)\b/i;
  
  if (
    dayNames.test(name) ||
    ignoreKeywords.test(name) ||
    isDateOrNumber.test(name) ||
    containsYear.test(name) ||
    containsMonth.test(name) ||
    containsDurationWord.test(name) ||
    name.length < 2
  ) {
    return null;
  }

  // Reject group admins/hosts who are not streamers
  const excludedStreamers = [
    'apriyan', 'stevan', 'kuro trade', 'alwi komar', 'casperbot', 'casper bot'
  ];
  if (excludedStreamers.includes(name.toLowerCase().trim())) {
    return null;
  }

  return name;
};

// ============================================================
// STEP 4: Extract upload counts
// ============================================================
const extractUploads = (text) => {
  let tiktok = 0, youtube = 0, instagram = 0, facebook = 0;
  let explicitTotal = null;
  const lines = text.split('\n');

  for (const line of lines) {
    const trimmed = line.trim();
    const up = trimmed.toUpperCase();
    // Skip if this is a SESI LIVE line
    if (/^JAM\s*(?:ONTIME)?/i.test(up)) continue;

    // Check for main UPLOAD header with count: e.g. "UPLOAD: 3 Video", "UPLOAD : 3", "TOTAL VIDEO : 3"
    const uploadHeaderMatch = trimmed.match(/^(?:UPLOAD|TOTAL\s+(?:VIDEO|KONTEN|UPLOAD))\s*:\s*(\d+)/i);
    if (uploadHeaderMatch) {
      explicitTotal = parseInt(uploadHeaderMatch[1], 10);
      continue;
    }

    // Strip leading list bullet chars: -, *, •, or numbered list 1., 1)
    const cleanLine = trimmed.replace(/^[-*•\s]+|^\d+[\.\)]\s*/, '');
    const afterColon = cleanLine.includes(':') ? (cleanLine.split(':').slice(1).join(':')).trim() : cleanLine.trim();
    const numMatch = afterColon.match(/\d+/);
    // If there's a checkmark but no number → count as 1 video
    const hasCheck = /[✅☑️]/.test(afterColon);
    const count = numMatch ? parseInt(numMatch[0], 10) : (hasCheck ? 1 : 0);

    const cleanUp = cleanLine.toUpperCase();
    if (/^(?:TIK?\s*TOK|TT)\b/i.test(cleanUp)) {
      tiktok += count;
    } else if (/^(?:YOUTUBE|YT|YUTUB|UTUBE|YOTUBE|YOUTUB)\b/i.test(cleanUp)) {
      youtube += count;
    } else if (/^(?:INSTAGRAM|IG|INSTA|REELS|REEL|FEELS)\b/i.test(cleanUp)) {
      instagram += count;
    } else if (/^(?:FACEBOOK|FB)\b/i.test(cleanUp)) {
      facebook += count;
    }
  }

  // Fallback to highest platform count if explicitTotal is not provided
  const totalVideo = explicitTotal !== null ? explicitTotal : Math.max(tiktok, youtube, instagram, facebook);

  return { tiktok, youtube, instagram, facebook, totalVideo };
};

// ============================================================
// DURATION HELPERS (Hours & Minutes)
// ============================================================

/**
 * Format decimal hours into human-readable Indonesian duration.
 * e.g. 4.3 -> "4 Jam 18 Menit", 0.55 -> "33 Menit", 4 -> "4 Jam", 0 -> "0 Jam"
 */
export const formatDurationIndo = (decimalHours, compact = false) => {
  const totalMinutes = Math.round((parseFloat(decimalHours) || 0) * 60);
  if (totalMinutes <= 0) return compact ? '0j' : '0 Jam';
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (compact) {
    if (h > 0 && m > 0) return `${h}j ${m}m`;
    if (h > 0) return `${h}j`;
    return `${m}m`;
  }
  if (h > 0 && m > 0) return `${h} Jam ${m} Menit`;
  if (h > 0) return `${h} Jam`;
  return `${m} Menit`;
};

/**
 * Parse a single duration phrase containing hours and/or minutes into decimal hours (2 decimal places).
 * Supports:
 *   - "4 jam 18 menit", "2 jam 37 mnt", "2j 30m", "2 jam lebih 15 menit"
 *   - "33 menit", "47 menit (akun diban)", "90 mnt", "45m"
 *   - "3,5 jam", "4.24 jam", "4 jam", "4j"
 *   - Bare numbers when allowBareNumber=true: "4", "3,5", "2.5 (izin)"
 */
export const parseDurationText = (rawStr, { allowBareNumber = false } = {}) => {
  if (!rawStr || typeof rawStr !== 'string') return 0;
  const str = rawStr.trim();
  if (!str) return 0;

  // 1. Combined hours + minutes: "4 jam 18 menit", "2j 30m", "2 jam lebih 15 mnt", "2 jam + 30 menit"
  const jamMenit = str.match(/(\d+(?:[.,]\d+)?)\s*(?:jam|j)\b[\s,+]*(?:lebih\s+)?(\d+(?:[.,]\d+)?)\s*(?:menit|mnt|min|m)\b/i);
  if (jamMenit) {
    const h = parseFloat(jamMenit[1].replace(',', '.'));
    const m = parseFloat(jamMenit[2].replace(',', '.'));
    return parseFloat((h + m / 60).toFixed(2));
  }

  // 2. Hours only (integer or decimal): "4 jam", "3,5 jam", "4.24 jam", "2j"
  const jamOnly = str.match(/(\d+(?:[.,]\d+)?)\s*(?:jam|j)\b/i);
  if (jamOnly) {
    return parseFloat(parseFloat(jamOnly[1].replace(',', '.')).toFixed(2));
  }

  // 3. Minutes only: "33 menit", "47 menit (akun diban)", "90 mnt", "45m"
  const menitOnly = str.match(/(\d+(?:[.,]\d+)?)\s*(?:menit|mnt|min|m)\b/i);
  if (menitOnly) {
    const m = parseFloat(menitOnly[1].replace(',', '.'));
    return parseFloat((m / 60).toFixed(2));
  }

  // 4. Bare number (only when allowed, e.g. right after "LIVE:" or on a line inside LIVE block)
  if (allowBareNumber) {
    const bare = str.match(/^(\d+(?:[.,]\d+)?)(?:\s*(?:\(.*\)|$))/);
    if (bare) {
      return parseFloat(parseFloat(bare[1].replace(',', '.')).toFixed(2));
    }
  }

  return 0;
};

// ============================================================
// STEP 5: Extract live duration (hours / minutes / sessions)
// ============================================================
export const extractLive = (rawText) => {
  // If a line has both live and compensation like "Live: 4 Jam + 2 Jam (Kompensasi tgl 15)"
  // or multi-line "4 jam \n 2 jam (Kompensasi tgl 15)", we strip out compensation lines
  const lines = rawText.split('\n').map(l => {
    if (/kompen(?:sasi)?|ganti\s*jam/i.test(l)) {
      // If same line has "Live: 4 Jam + 2 Jam (Kompensasi tgl 15)", keep only part before "+"
      if (l.includes('+')) {
        return l.split('+')[0].trim();
      }
      // Otherwise the whole line is a compensation line (e.g. "1 jam 30 menit (Kompensasi tgl 15)")
      return '';
    }
    return l;
  });

  const text = lines.join('\n');

  // A: Detailed sessions with parentheses: e.g. "Jam 09:00 (1.5 jam)", "Jam 14:00 (1 jam 30 menit)", "(45 menit)"
  const parenthesizedDurs = [...text.matchAll(/\(\s*([^)]*?(?:jam|menit|mnt|min)\b[^)]*)\)/gi)];
  if (parenthesizedDurs.length > 0) {
    const total = parenthesizedDurs.reduce((sum, match) => {
      return sum + parseDurationText(match[1]);
    }, 0);
    if (total > 0) return parseFloat(total.toFixed(2));
  }

  // B1: Single-line "LIVE : 5 JAM", "LIVE: 4 jam 18 menit", "LIVE: 33 menit", "LIVE: jam 4,5 jam", "Live: 4"
  const liveSameLineMatch = text.match(/\b(?:SESI\s+)?LIVE\s*:[ \t]*([^\n]+)/i);
  if (liveSameLineMatch) {
    const afterColon = liveSameLineMatch[1].trim().replace(/^jam\s+/i, '');
    const parsed = parseDurationText(afterColon, { allowBareNumber: true });
    if (parsed > 0) return parsed;
  }

  // B2: Multi-line LIVE block: "LIVE:" or "SESI LIVE" followed by newline and lines with hours/minutes/numbers
  const liveBlockMatch = text.match(/\b(?:SESI\s+)?LIVE\s*:?\s*\n([\s\S]*?)(?=\n\s*(?:CHAT|REGISTRASI|FTD|TTD|UPLOAD|TOTAL|[A-Z]{2,}\s*:)|$)/i);
  if (liveBlockMatch) {
    const blockLines = liveBlockMatch[1].split('\n');
    let total = 0;
    for (const bl of blockLines) {
      const cleanBl = bl
        .trim()
        .replace(/^[-*•]+\s*/, '')
        .replace(/^sesi\s*\d+\s*[:.-]?\s*/i, '')
        .replace(/^jam\s+(?=\d)/i, '');
      if (!cleanBl) continue;
      // Stop if we hit another report field line like "Chat : 4"
      if (/^(?:chat|registrasi|ftd|ttd|upload|tiktok|youtube|instagram|facebook)\b/i.test(cleanBl)) break;
      const dur = parseDurationText(cleanBl, { allowBareNumber: true });
      if (dur > 0) total += dur;
    }
    if (total > 0) return parseFloat(total.toFixed(2));
  }

  // C: "YouTube : 6 jam" or "YouTube : 4 jam 30 menit" inside SESI LIVE block
  const ytLine = text.match(/YouTube\s*:[ \t]*([^\n]+)/i);
  if (ytLine) {
    const dur = parseDurationText(ytLine[1]);
    if (dur > 0) return dur;
  }

  // D: "Total live : 3 jam 15 menit", "Total live : 45 menit", "Total live : 3"
  const totalLiveLine = text.match(/Total\s+live\s*:[ \t]*([^\n]+)/i);
  if (totalLiveLine) {
    const dur = parseDurationText(totalLiveLine[1], { allowBareNumber: true });
    if (dur > 0) return dur;
  }

  // E: "Total live : 3 sesi" → treat as 3 hours (1 session ≈ 1 hour)
  const totalSesi = text.match(/Total\s+live\s*:\s*(\d+)\s*sesi/i);
  if (totalSesi) return parseInt(totalSesi[1]);

  // G: Count "JAM : HH:MM" or "JAM ONTIME : HH:MM" lines (numeric time only)
  const jamLines = (text.match(/^JAM\s*(?:ONTIME)?\s*:\s*[\d.:]+/gim) || [])
    .filter(l => /\d{1,2}[:.]\d{2}/.test(l));
  if (jamLines.length > 0) return jamLines.length;

  return 0;
};

// ============================================================
// STEP 5B: Extract compensation live hours & target date
// ============================================================
const extractCompensation = (text, currentReportDate) => {
  const lines = text.split('\n');
  let compDuration = 0;
  let targetDay = null;
  let targetMonth = null;
  let targetYear = null;
  let rawNote = '';

  for (const line of lines) {
    if (/kompen(?:sasi)?|ganti\s*jam/i.test(line)) {
      // Extract compensation hours/minutes
      let parsedDur = 0;
      if (line.includes('+')) {
        const afterPlus = line.split('+')[1];
        parsedDur = parseDurationText(afterPlus, { allowBareNumber: true });
      } else {
        // Strip target date part ("tgl 15 agustus", "tanggal 15") so day numbers aren't misread
        const withoutDate = line.replace(/(?:tgl|tanggal|tgl\.)\s*[:\s]*\d{1,2}(?:\s+(?:[A-Za-z]+|\d{1,2}))?(?:\s+\d{4})?/i, '');
        parsedDur = parseDurationText(withoutDate);
        if (!parsedDur) {
          const fallbackMatch = withoutDate.match(/:\s*(\d+(?:[.,]\d+)?)/);
          if (fallbackMatch) parsedDur = parseFloat(fallbackMatch[1].replace(',', '.'));
        }
      }

      if (parsedDur > 0) {
        compDuration = parsedDur;
      }

      // Extract target date: e.g. "tgl 15", "tanggal 15", "tgl 15 agustus"
      const dateMatch = line.match(/(?:tgl|tanggal|tgl\.|\btanggal\b)\s*[:\s]*(\d{1,2})(?:\s+([A-Za-z]+|\d{1,2}))?(?:\s+(\d{4}))?/i);
      if (dateMatch) {
        targetDay = dateMatch[1];
        targetMonth = dateMatch[2] || null;
        targetYear = dateMatch[3] || null;
      }
      rawNote = line.trim();
      break;
    }
  }

  if (compDuration > 0 && targetDay) {
    const baseDate = currentReportDate ? new Date(currentReportDate + 'T12:00:00') : new Date();
    let y = targetYear ? parseInt(targetYear, 10) : baseDate.getFullYear();
    let m = baseDate.getMonth() + 1;
    if (targetMonth) {
      const cleanM = targetMonth.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (MONTH_MAP[cleanM]) {
        m = parseInt(MONTH_MAP[cleanM], 10);
      } else if (!isNaN(parseInt(cleanM, 10))) {
        m = parseInt(cleanM, 10);
      }
    }

    const curDay = baseDate.getDate();
    const tDayInt = parseInt(targetDay, 10);
    if (curDay < 5 && tDayInt > 25 && !targetMonth) {
      m = m - 1;
      if (m === 0) { m = 12; y = y - 1; }
    }

    const targetDateStr = `${y}-${String(m).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
    return {
      duration: compDuration,
      targetDate: targetDateStr,
      rawNote
    };
  }

  return null;
};

// ============================================================
// STEP 6: Extract chat / registrasi / FTD
// ============================================================
const extractField = (text, ...patterns) => {
  const lines = text.split('\n').map(l => l.trim());
  for (const pattern of patterns) {
    const re = new RegExp(pattern, 'i');
    for (let i = 0; i < lines.length; i++) {
      if (re.test(lines[i])) {
        // 1. Check same line after pattern (stripping leading colons, spaces, dashes)
        const rest = lines[i].replace(re, '').replace(/^[:\.\-\s]+/, '').trim();
        const numMatch = rest.match(/\d+/);
        if (numMatch) {
          return toInt(numMatch[0]);
        }
        
        // 2. If same line has no number, look at the next lines (skipping empty lines, max 2 lines ahead)
        for (let offset = 1; offset <= 2; offset++) {
          if (i + offset < lines.length) {
            const targetLine = lines[i + offset].trim();
            if (targetLine === '') continue; // skip empty line
            const numMatch = targetLine.match(/\d+/);
            if (numMatch) {
              return toInt(numMatch[0]);
            }
            break; // Stop if we hit a non-empty line without a number
          }
        }
      }
    }
  }
  return 0;
};

// ============================================================
// STEP 7: Kategori
// ============================================================
const extractKategori = (text) => {
  // Get first part before any divider lines
  const parts = text.split(/^\s*[-_]+\s*$/m);
  let firstPart = parts[0].trim();

  // Remove the joint placeholder "STREAMING NON STREAMING" or "STREAMING NONSTREAMING"
  firstPart = firstPart.replace(/STREAMING\s+NON\s*STREAMING/i, '');
  firstPart = firstPart.replace(/STREAMING\s+NON\s*STREAM/i, '');

  const up = firstPart.toUpperCase();

  // If there's any live duration parsed in the first part, it must be Streaming
  const liveHours = extractLive(firstPart);
  if (liveHours > 0) {
    return 'Streaming';
  }

  if (up.includes('NON STREAMING') || up.includes('NONSTREAM') || up.includes('LIBUR') || up.includes('OFF') || up.includes('TIDAK LIVE')) {
    return 'Non Streaming';
  }

  if (up.includes('STREAMING')) {
    return 'Streaming';
  }

  return 'Streaming';
};

// ============================================================
// BULK FORMAT HANDLER
// (Rival Suhanda format: 1 message, N streamers each with "Total vidio/live/chat/registrasi/ftd")
// ============================================================
const isBulkFormat = (body) =>
  /Total\s+vi[dt]io/i.test(body) && /Total\s+(?:live|registrasi|ftd|ttd)/i.test(body);

const parseBulkBlocks = (body, date) => {
  const lines = body.split('\n').map(l => l.trim());
  const blocks = [];
  let currentName = null;
  let currentLines = [];

  for (const line of lines) {
    if (!line) continue;

    const looksLikeName =
      line.length > 0 &&
      line.length < 30 &&
      !line.includes(':') &&
      !/^(?:total|senin|selasa|rabu|kamis|jumat|sabtu|minggu|\d)/i.test(line) &&
      /[A-Za-z]/.test(line);

    if (looksLikeName) {
      if (currentName) blocks.push({ name: currentName, text: currentLines.join('\n') });
      currentName = line;
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }
  if (currentName) blocks.push({ name: currentName, text: currentLines.join('\n') });

  return blocks.map(b => {
    const rawTotalVidio = toInt(b.text.match(/Total\s+vi[dt]io\s*:\s*([^\n]+)/i)?.[1]);
    const up = extractUploads(b.text);
    const resolvedTotal = rawTotalVidio || up.totalVideo;
    return {
      name: b.name,
      date,
      kategori: 'Streaming',
      uploads: { ...up, totalVidio: resolvedTotal, totalVideo: resolvedTotal },
      totalVidio: resolvedTotal,
      liveDuration: extractLive(b.text) || toInt(b.text.match(/Total\s+live\s*:\s*([^\n]+)/i)?.[1]),
      chatCount: extractField(b.text, 'Total\\s+chat', 'CHAT\\s+MASUK', 'CHAT'),
      registrationCount: extractField(b.text, 'Total\\s+registrasi', 'JUMLAH\\s+REGISTRASI'),
      ftdCount: extractField(b.text, 'Total\\s+(?:ftd|ttd)', 'JUMLAH\\s+(?:FTD|TTD)'),
    };
  });
};

// ============================================================
// DB HELPERS
// ============================================================
const upsertStreamer = async (rawName, uploads) => {
  let name = normalizeName(rawName) || rawName.split('/')[0].trim();

  // ── ALIAS MAP ────────────────────────────────────────────────
  // Maps common Telegram display-name variants → canonical DB name
  const ALIAS_MAP = {
    // Ajo
    'ajo candle'      : 'Ajo',
    'ajo'             : 'Ajo',
    // Tizza
    'teizza got'      : 'Tizza',
    'tizza/got'       : 'Tizza',
    'tizza got'       : 'Tizza',
    'tizza'           : 'Tizza',
    // Ratu
    'ratu valencia'   : 'Ratu',
    'ratu'            : 'Ratu',
    // Aline
    'aline'           : 'Aline',
    // Bagas
    'bagas'           : 'Bagas',
    'bgbas'           : 'Bagas',
    // Brayy
    'brayy candle'    : 'Brayy',
    'brayy'           : 'Brayy',
    'arief lutfi'     : 'Brayy',
    // Laflanca = Qamil Alvaro
    'laflanca'        : 'Laflanca',
    'qamil alvaro'    : 'Laflanca',
    'qamil alvano'    : 'Laflanca',
    'qamil'           : 'Laflanca',
    // Rival Suhanda
    'rival suhanda'   : 'Rival Suhanda',
    'rival'           : 'Rival Suhanda',
    // Katrineely
    'katrineely'      : 'Katrineely',
    'katrine'         : 'Katrineely',
    'dara'            : 'Katrineely',
    // Keylaa
    'keylaa'          : 'Keylaa',
    'keyla'           : 'Keylaa',
    // BG Chenn
    'bg chenn'        : 'BG Chenn',
    'bg chen'         : 'BG Chenn',
    'bgchenn'         : 'BG Chenn',
    'bgchen'          : 'BG Chenn',
    'anandarioo'      : 'BG Chenn',
  };

  const lowerName = name.toLowerCase().trim();
  const NON_STREAMERS = [
    'stevan', 'kuro trade', 'kurotrade',
    'alwi komar', 'apriyan', 'casperbot', 'casper bot'
  ];
  if (NON_STREAMERS.includes(lowerName)) {
    throw new Error(`Nama "${name}" terdaftar sebagai Admin/Owner/Bot, bukan streamer.`);
  }

  if (ALIAS_MAP[lowerName]) {
    name = ALIAS_MAP[lowerName];
  }

  let res = await query('SELECT id FROM streamers WHERE LOWER(nama) = LOWER($1)', [name]);
  if (res.rows.length > 0) return res.rows[0].id;

  // Fuzzy: try first part before slash
  if (rawName.includes('/')) {
    const first = rawName.split('/')[0].trim();
    res = await query('SELECT id FROM streamers WHERE LOWER(nama) = LOWER($1)', [first]);
    if (res.rows.length > 0) return res.rows[0].id;
  }

  // Fuzzy DB Lookup: Check if lowerName contains DB streamer name or vice versa
  const allStreamersRes = await query('SELECT id, nama FROM streamers');
  for (const s of allStreamersRes.rows) {
    const sLower = s.nama.toLowerCase().trim();
    if (sLower.length >= 3 && (sLower.includes(lowerName) || lowerName.includes(sLower))) {
      return s.id;
    }
  }

  // Instead of auto-creating, throw an error to keep database clean
  throw new Error(`Streamer "${name}" tidak terdaftar di database.`);
};

// Extract izin note from text (e.g. "2 jam - izin sesi 2", "Izin sakit", "Kendala mati lampu")
const extractIzinFromText = (text) => {
  const lines = text.split('\n');
  let statusIzin = 'Normal';
  let catatanIzin = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (/\b(?:izin|sakit|cuti|mati\s*lampu|kendala|pln|off|libur)\b/i.test(trimmed)) {
      if (/\bsakit\b/i.test(trimmed)) {
        statusIzin = 'Sakit';
      } else if (/\bmati\s*lampu\b|\bkendala\b|\bpln\b/i.test(trimmed)) {
        statusIzin = 'Mati Lampu';
      } else if (/\btelat\b|\butang\b/i.test(trimmed)) {
        statusIzin = 'Izin Telat';
      } else if (/\bcuti\b|\boff\b|\blibur\b/i.test(trimmed)) {
        statusIzin = 'Izin Off';
      } else {
        statusIzin = 'Izin';
      }

      const dashMatch = trimmed.match(/[-:]\s*(.+)$/);
      if (dashMatch) {
        catatanIzin = dashMatch[1].trim();
      } else {
        catatanIzin = trimmed;
      }
      break;
    }
  }

  return { statusIzin, catatanIzin };
};

const upsertReport = async (tanggal, streamerId, kategori, uploads, liveDuration, chatCount, registrationCount, ftdCount, rawMessage, statusIzin = 'Normal', catatanIzin = '') => {
  const { tiktok = 0, youtube = 0, instagram = 0, facebook = 0, totalVideo, totalVidio = 0 } = uploads;

  // Determine total unique video upload count:
  // 1. Explicit totalVideo (e.g. from "UPLOAD: 3 Video")
  // 2. totalVidio (from bulk format)
  // 3. Fallback to maximum across all platforms Math.max(tiktok, youtube, instagram, facebook)
  const calcTotal = (totalVideo !== undefined && totalVideo !== null)
    ? totalVideo
    : (totalVidio || Math.max(tiktok, youtube, instagram, facebook));

  // If individual upload counts are all 0 but we have a total, distribute to tiktok
  const ttiktok = tiktok || (tiktok + youtube + instagram + facebook === 0 ? calcTotal : 0);

  const res = await query(
    `INSERT INTO daily_reports (
       tanggal, streamer_id, kategori,
       tiktok_upload, youtube_upload, instagram_upload, facebook_upload, total_upload,
       live_duration, reported_live_duration, chat_count, registration_count, ftd_count, raw_message,
       status_izin, catatan_izin
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
     ON CONFLICT (tanggal, streamer_id) DO UPDATE SET
       kategori          = EXCLUDED.kategori,
       tiktok_upload     = EXCLUDED.tiktok_upload,
       youtube_upload    = EXCLUDED.youtube_upload,
       instagram_upload  = EXCLUDED.instagram_upload,
       facebook_upload   = EXCLUDED.facebook_upload,
       total_upload      = EXCLUDED.total_upload,
       live_duration     = EXCLUDED.live_duration,
       reported_live_duration = EXCLUDED.reported_live_duration,
       chat_count        = EXCLUDED.chat_count,
       registration_count= EXCLUDED.registration_count,
       ftd_count         = EXCLUDED.ftd_count,
       raw_message       = EXCLUDED.raw_message,
       status_izin       = CASE WHEN EXCLUDED.status_izin <> 'Normal' THEN EXCLUDED.status_izin ELSE daily_reports.status_izin END,
       catatan_izin      = CASE WHEN EXCLUDED.catatan_izin <> '' THEN EXCLUDED.catatan_izin ELSE daily_reports.catatan_izin END
     RETURNING *`,
    [tanggal, streamerId, kategori,
     ttiktok, youtube, instagram, facebook, calcTotal,
     liveDuration || 0.0, liveDuration || 0.0, chatCount || 0, registrationCount || 0, ftdCount || 0,
     rawMessage,
     statusIzin || 'Normal',
     catatanIzin || '']
  );

  return res.rows[0];
};

// ============================================================
// MAIN EXPORT: parseMessageText
// Returns array of results (supports both single and bulk format)
// ============================================================
export const parseMessageText = async (rawText) => {
  const { fallbackDate, body } = stripTelegramHeader(rawText);
  const cleanBody = body.replace(/\r/g, '');

  // Reject bot confirmation logs cleanly
  if (
    cleanBody.includes('Laporan Berhasil Diproses') ||
    cleanBody.includes('Laporan Gagal Diproses') ||
    cleanBody.includes('tidak terdaftar di database') ||
    cleanBody.includes('Format laporan salah') ||
    cleanBody.includes('Pastikan format laporan sesuai template')
  ) {
    throw new Error('Pesan ini adalah konfirmasi/log bot, bukan laporan streamer.');
  }

  // ── BULK FORMAT (Rival Suhanda) ──
  if (isBulkFormat(cleanBody)) {
    const date = parseDate(cleanBody, fallbackDate);
    const blocks = parseBulkBlocks(cleanBody, date);
    if (blocks.length === 0) throw new Error('Format bulk terdeteksi tapi tidak ada data streamer.');

    const results = [];
    for (const block of blocks) {
      if (!block.name || block.name.length < 2) continue;
      const streamerId = await upsertStreamer(block.name, block.uploads);
      const report = await upsertReport(
        block.date, streamerId, block.kategori,
        { ...block.uploads, totalVidio: block.totalVidio },
        block.liveDuration, block.chatCount, block.registrationCount, block.ftdCount,
        rawText
      );
      results.push({
        report,
        streamerName: block.name,
        parsedData: {
          tanggal: block.date,
          streamerName: block.name,
          kategori: block.kategori,
          uploads: block.uploads,
          liveDuration: block.liveDuration,
          chatCount: block.chatCount,
          registrationCount: block.registrationCount,
          ftdCount: block.ftdCount,
        }
      });
    }

    if (results.length === 0) throw new Error('Tidak ada data valid dalam laporan bulk.');
    // Return first result but attach all in bulkResults
    return Object.assign(results[0], { bulkResults: results });
  }

  // ── SINGLE FORMAT ──
  const { fallbackSender } = stripTelegramHeader(rawText);
  const parts = cleanBody.split(/^\s*[-_]+\s*$/m);
  const todayReportText = parts[0].trim();

  const tanggal   = parseDate(todayReportText, fallbackDate);
  const kategori  = extractKategori(todayReportText);
  const rawName   = extractName(todayReportText) || fallbackSender;

  if (!rawName) throw new Error('Nama streamer tidak ditemukan. Pastikan ada nama setelah header laporan.');

  const uploads           = extractUploads(todayReportText);
  const liveDuration      = extractLive(todayReportText);
  const chatCount         = extractField(todayReportText, 'CHAT\\s+MASUK\\s*(?:WA/TELE|TELE|DM|TT|TELEGRAM)?', 'Total\\s+chat', '^CHAT\\b');
  const registrationCount = extractField(todayReportText, 'JUMLAH\\s+REGISTRASI', 'Total\\s+registrasi', '^REGISTRASI\\b');
  const ftdCount          = extractField(todayReportText, 'JUMLAH\\s+FTD', 'JUMLAH\\s+TTD', 'Total\\s+(?:ftd|ttd)', '^FTD\\b');
  const { statusIzin, catatanIzin } = extractIzinFromText(todayReportText);

  const streamerId = await upsertStreamer(rawName, uploads);
  const report     = await upsertReport(
    tanggal, streamerId, kategori,
    uploads, liveDuration, chatCount, registrationCount, ftdCount,
    rawText,
    statusIzin,
    catatanIzin
  );

  // ── PROCESS COMPENSATION (IF PRESENT) ──
  let compensation = null;
  const comp = extractCompensation(todayReportText, tanggal);
  if (comp && comp.duration > 0 && comp.targetDate) {
    const compNote = `✅ Diganti ${formatDurationIndo(comp.duration)} di rekap tgl ${tanggal.slice(8, 10)}/${tanggal.slice(5, 7)}`;
    
    // Look up target date report
    const targetCheck = await query(
      `SELECT id, live_duration, reported_live_duration, raw_message, status_izin, catatan_izin 
       FROM daily_reports 
       WHERE streamer_id = $1 AND tanggal = $2`,
      [streamerId, comp.targetDate]
    );

    if (targetCheck.rows.length > 0) {
      const existingLive = parseFloat(targetCheck.rows[0].live_duration || 0);
      const newLive = parseFloat((existingLive + comp.duration).toFixed(2));
      
      await query(
        `UPDATE daily_reports 
         SET live_duration = $1, 
             status_izin = 'Kompensasi',
             catatan_izin = $2 
         WHERE streamer_id = $3 AND tanggal = $4`,
        [newLive, compNote, streamerId, comp.targetDate]
      );

      compensation = {
        targetDate: comp.targetDate,
        addedDuration: comp.duration,
        newTotalDuration: newLive,
        note: compNote
      };
    } else {
      // If no entry existed on target date, create one
      await query(
        `INSERT INTO daily_reports (
           streamer_id, tanggal, kategori, live_duration, reported_live_duration,
           tiktok_upload, youtube_upload, instagram_upload, facebook_upload,
           chat_count, registration_count, ftd_count, raw_message,
           status_izin, catatan_izin
         ) VALUES ($1, $2, 'Streaming', $3, $3, 0, 0, 0, 0, 0, 0, 0, '[Kompensasi Otomatis Bot]', 'Kompensasi', $4)
         ON CONFLICT (tanggal, streamer_id) DO UPDATE SET
           live_duration = daily_reports.live_duration + EXCLUDED.live_duration,
           status_izin = 'Kompensasi',
           catatan_izin = EXCLUDED.catatan_izin`,
        [streamerId, comp.targetDate, comp.duration, compNote]
      );

      compensation = {
        targetDate: comp.targetDate,
        addedDuration: comp.duration,
        newTotalDuration: comp.duration,
        note: compNote
      };
    }
  }

  return {
    report,
    streamerName: rawName,
    parsedData: {
      tanggal,
      streamerName: rawName,
      kategori,
      uploads,
      liveDuration,
      chatCount,
      registrationCount,
      ftdCount,
      compensation
    }
  };
};

export default { parseMessageText, extractLive, parseDurationText, formatDurationIndo };
