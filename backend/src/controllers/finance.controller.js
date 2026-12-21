import pool from '../config/db.js';
import bcrypt from 'bcryptjs';
import { formatDurationIndo } from '../services/telegram.service.js';
import { ensureRecurringExpensesSchema } from '../db/migrate_recurring_expenses.js';

let recurringSchemaReady = false;
const initRecurringSchema = async () => {
  if (!recurringSchemaReady) {
    await ensureRecurringExpensesSchema();
    recurringSchemaReady = true;
  }
};

// ============================================================
// 1. PIN SECURITY CONTROLLERS
// ============================================================

export const verifyPin = async (req, res) => {
  try {
    const { pin } = req.body;
    if (!pin) {
      return res.status(400).json({ message: 'PIN diperlukan' });
    }

    const pinRes = await pool.query(`SELECT value FROM config WHERE key = 'payroll_pin_hash' LIMIT 1`);
    if (pinRes.rows.length === 0) {
      // If not configured, default is 888888
      if (pin === '888888') return res.json({ success: true });
      return res.status(401).json({ message: 'PIN salah' });
    }

    const match = await bcrypt.compare(String(pin), pinRes.rows[0].value);
    if (!match) {
      return res.status(401).json({ message: 'PIN yang Anda masukkan salah' });
    }

    return res.json({ success: true, message: 'Otorisasi berhasil' });
  } catch (err) {
    console.error('[Finance verifyPin] Error:', err);
    res.status(500).json({ message: 'Terjadi kesalahan server saat verifikasi PIN' });
  }
};

export const changePin = async (req, res) => {
  try {
    const { oldPin, newPin } = req.body;
    if (!oldPin || !newPin) {
      return res.status(400).json({ message: 'PIN lama dan PIN baru diperlukan' });
    }
    if (newPin.length < 4 || newPin.length > 12) {
      return res.status(400).json({ message: 'PIN baru harus 4 - 12 karakter' });
    }

    const pinRes = await pool.query(`SELECT value FROM config WHERE key = 'payroll_pin_hash' LIMIT 1`);
    if (pinRes.rows.length > 0) {
      const match = await bcrypt.compare(String(oldPin), pinRes.rows[0].value);
      if (!match) {
        return res.status(401).json({ message: 'PIN lama tidak sesuai' });
      }
    } else if (oldPin !== '888888') {
      return res.status(401).json({ message: 'PIN lama tidak sesuai' });
    }

    const salt = await bcrypt.genSalt(10);
    const newHash = await bcrypt.hash(String(newPin), salt);

    await pool.query(`
      INSERT INTO config (key, value)
      VALUES ('payroll_pin_hash', $1)
      ON CONFLICT (key) DO UPDATE SET value = $1
    `, [newHash]);

    return res.json({ success: true, message: 'PIN Keuangan berhasil diperbarui' });
  } catch (err) {
    console.error('[Finance changePin] Error:', err);
    res.status(500).json({ message: 'Gagal mengubah PIN' });
  }
};

// ============================================================
// 2. PAYROLL PROFILES CONTROLLERS
// ============================================================

export const getProfiles = async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT * FROM payroll_profiles 
      ORDER BY is_active DESC, role ASC, name ASC
    `);
    res.json(result.rows);
  } catch (err) {
    console.error('[Finance getProfiles] Error:', err);
    res.status(500).json({ message: 'Gagal memuat profil penerima gaji' });
  }
};

export const upsertProfile = async (req, res) => {
  try {
    const { 
      id, name, role, streamer_id, 
      bank_name, bank_account_number, bank_account_holder, 
      salary_15, salary_1, is_active, notes,
      default_mess_deduction
    } = req.body;

    if (!name || name.trim() === '') {
      return res.status(400).json({ message: 'Nama wajib diisi' });
    }

    const messDeduction = default_mess_deduction !== undefined && default_mess_deduction !== null
      ? parseFloat(String(default_mess_deduction).replace(/[^0-9.-]/g, '')) || 0
      : 0;

    if (id) {
      const updateRes = await pool.query(`
        UPDATE payroll_profiles 
        SET name = $1, role = $2, streamer_id = $3,
            bank_name = $4, bank_account_number = $5, bank_account_holder = $6,
            salary_15 = $7, salary_1 = $8, is_active = $9, notes = $10,
            default_mess_deduction = $11,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = $12
        RETURNING *
      `, [
        name.trim(), role || 'Streamer', streamer_id || null,
        bank_name || 'BCA', bank_account_number || '', bank_account_holder || name.trim(),
        salary_15 ?? 1000000, salary_1 ?? 2000000, is_active !== false, notes || '',
        messDeduction,
        id
      ]);
      return res.json(updateRes.rows[0]);
    } else {
      const insertRes = await pool.query(`
        INSERT INTO payroll_profiles (
          name, role, streamer_id, bank_name, bank_account_number, 
          bank_account_holder, salary_15, salary_1, is_active, notes,
          default_mess_deduction
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
        RETURNING *
      `, [
        name.trim(), role || 'Streamer', streamer_id || null,
        bank_name || 'BCA', bank_account_number || '', bank_account_holder || name.trim(),
        salary_15 ?? 1000000, salary_1 ?? 2000000, is_active !== false, notes || '',
        messDeduction
      ]);
      return res.status(201).json(insertRes.rows[0]);
    }
  } catch (err) {
    console.error('[Finance upsertProfile] Error:', err);
    res.status(500).json({ message: 'Gagal menyimpan profil penerima gaji' });
  }
};

export const deleteProfile = async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query(`DELETE FROM payroll_profiles WHERE id = $1`, [id]);
    res.json({ success: true, message: 'Profil berhasil dihapus' });
  } catch (err) {
    console.error('[Finance deleteProfile] Error:', err);
    res.status(500).json({ message: 'Gagal menghapus profil' });
  }
};

export const syncStreamersToProfiles = async (req, res) => {
  try {
    const streamersRes = await pool.query('SELECT id, nama FROM streamers ORDER BY id ASC');
    let addedCount = 0;

    for (const s of streamersRes.rows) {
      const checkRes = await pool.query(
        'SELECT id FROM payroll_profiles WHERE streamer_id = $1 OR LOWER(name) = LOWER($2)',
        [s.id, s.nama]
      );
      if (checkRes.rows.length === 0) {
        await pool.query(`
          INSERT INTO payroll_profiles (name, role, streamer_id, salary_15, salary_1)
          VALUES ($1, 'Streamer', $2, 1000000.00, 2000000.00)
        `, [s.nama, s.id]);
        addedCount++;
      }
    }

    res.json({ success: true, message: `Sinkronisasi selesai. ${addedCount} anggota baru ditambahkan.` });
  } catch (err) {
    console.error('[Finance syncStreamers] Error:', err);
    res.status(500).json({ message: 'Gagal sinkronisasi data streamer' });
  }
};

// ============================================================
// 3. PAYROLL PERIODS & ITEMS CONTROLLERS
// ============================================================

export const getPeriods = async (req, res) => {
  try {
    const periodsRes = await pool.query(`
      SELECT 
        p.*,
        COUNT(i.id)::int as total_recipients,
        COALESCE(SUM(i.final_amount), 0)::numeric as calculated_total_amount,
        COALESCE(SUM(CASE WHEN i.status = 'Paid' THEN i.final_amount ELSE 0 END), 0)::numeric as calculated_paid_amount,
        COUNT(CASE WHEN i.status = 'Paid' THEN 1 END)::int as paid_recipients_count
      FROM payroll_periods p
      LEFT JOIN payroll_items i ON p.id = i.period_id
      GROUP BY p.id
      ORDER BY p.period_date DESC, p.id DESC
    `);
    res.json(periodsRes.rows);
  } catch (err) {
    console.error('[Finance getPeriods] Error:', err);
    res.status(500).json({ message: 'Gagal memuat daftar periode gajian' });
  }
};

export const getPeriodDetail = async (req, res) => {
  try {
    const { id } = req.params;
    const periodRes = await pool.query(`SELECT * FROM payroll_periods WHERE id = $1`, [id]);
    if (periodRes.rows.length === 0) {
      return res.status(404).json({ message: 'Periode tidak ditemukan' });
    }

    const itemsRes = await pool.query(`
      SELECT * FROM payroll_items 
      WHERE period_id = $1 
      ORDER BY role ASC, recipient_name ASC
    `, [id]);

    res.json({
      period: periodRes.rows[0],
      items: itemsRes.rows
    });
  } catch (err) {
    console.error('[Finance getPeriodDetail] Error:', err);
    res.status(500).json({ message: 'Gagal memuat rincian periode' });
  }
};

export const getMonthlyPayrollReport = async (req, res) => {
  try {
    const { month, period15Id, period1Id } = req.query;

    // Fetch all periods ordered newest first
    const allPeriodsRes = await pool.query(`
      SELECT 
        p.*,
        TO_CHAR(p.period_date, 'YYYY-MM') AS year_month,
        COUNT(i.id)::int AS total_recipients,
        COALESCE(SUM(i.final_amount), 0)::numeric AS calculated_total_amount,
        COALESCE(SUM(CASE WHEN i.status = 'Paid' THEN i.final_amount ELSE 0 END), 0)::numeric AS calculated_paid_amount,
        COUNT(CASE WHEN i.status = 'Paid' THEN 1 END)::int AS paid_recipients_count
      FROM payroll_periods p
      LEFT JOIN payroll_items i ON p.id = i.period_id
      GROUP BY p.id
      ORDER BY p.period_date DESC, p.id DESC
    `);

    const allPeriods = allPeriodsRes.rows;

    const shiftMonth = (ym, delta) => {
      if (!ym || !/^\d{4}-\d{2}$/.test(ym)) return ym;
      const [y, m] = ym.split('-').map((n) => parseInt(n, 10));
      const d = new Date(Date.UTC(y, m - 1 + delta, 1));
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    };

    // Derive work months: 15th period belongs to its own month (M), 1st period settles the previous work month (M-1)
    const availableMonths = Array.from(
      new Set(
        allPeriods
          .map((p) => {
            if (!p.year_month) return null;
            return p.period_type === '1st' ? shiftMonth(p.year_month, -1) : p.year_month;
          })
          .filter(Boolean)
      )
    ).sort((a, b) => b.localeCompare(a));

    // Resolve target work month
    const targetMonth =
      month ||
      (availableMonths.length > 0 ? availableMonths[0] : new Date().toISOString().slice(0, 7));

    const nextMonth = shiftMonth(targetMonth, 1);

    // Resolve period 15th (Termin 1: Tgl 15 of targetMonth)
    let period15 = null;
    if (period15Id === 'none') {
      period15 = null;
    } else if (period15Id) {
      period15 = allPeriods.find((p) => String(p.id) === String(period15Id)) || null;
    } else {
      period15 =
        allPeriods.find((p) => p.year_month === targetMonth && p.period_type === '15th') || null;
    }

    // Resolve period 1st (Termin 2: Tgl 1 of nextMonth, settling targetMonth)
    let period1 = null;
    if (period1Id === 'none') {
      period1 = null;
    } else if (period1Id) {
      period1 = allPeriods.find((p) => String(p.id) === String(period1Id)) || null;
    } else {
      period1 =
        allPeriods.find((p) => p.year_month === nextMonth && p.period_type === '1st') || null;
    }

    // Fetch items for resolved periods
    const [items15Res, items1Res] = await Promise.all([
      period15
        ? pool.query(
            `SELECT * FROM payroll_items WHERE period_id = $1 ORDER BY role ASC, recipient_name ASC`,
            [period15.id]
          )
        : Promise.resolve({ rows: [] }),
      period1
        ? pool.query(
            `SELECT * FROM payroll_items WHERE period_id = $1 ORDER BY role ASC, recipient_name ASC`,
            [period1.id]
          )
        : Promise.resolve({ rows: [] }),
    ]);

    const items15 = items15Res.rows;
    const items1 = items1Res.rows;

    // Merge recipients by profile_id or normalized name
    const recipientMap = new Map();

    const getKey = (item) =>
      item.profile_id
        ? `prof_${item.profile_id}`
        : `name_${String(item.recipient_name || '').trim().toLowerCase()}`;

    const ensureEntry = (item) => {
      const key = getKey(item);
      if (!recipientMap.has(key)) {
        recipientMap.set(key, {
          key,
          profile_id: item.profile_id || null,
          recipient_name: item.recipient_name,
          role: item.role || 'Streamer',
          bank_name: item.bank_name || 'BCA',
          bank_account_number: item.bank_account_number || '',
          bank_account_holder: item.bank_account_holder || item.recipient_name,
          tgl15: null,
          tgl1: null,
        });
      } else {
        // Prefer latest non-empty bank details
        const existing = recipientMap.get(key);
        if (!existing.bank_account_number && item.bank_account_number) {
          existing.bank_name = item.bank_name || existing.bank_name;
          existing.bank_account_number = item.bank_account_number;
          existing.bank_account_holder = item.bank_account_holder || existing.bank_account_holder;
        }
      }
      return recipientMap.get(key);
    };

    const normalizeItem = (item) => ({
      id: item.id,
      base_amount: parseFloat(item.base_amount || 0),
      bonus_amount: parseFloat(item.bonus_amount || 0),
      deduction_amount: parseFloat(item.deduction_amount || 0),
      mess_deduction: parseFloat(item.mess_deduction || 0),
      final_amount: parseFloat(item.final_amount || 0),
      status: item.status || 'Pending',
      paid_at: item.paid_at || null,
      notes: item.notes || '',
      under4h_notes: item.under4h_notes || null,
    });

    for (const item of items15) {
      const entry = ensureEntry(item);
      entry.tgl15 = normalizeItem(item);
    }

    for (const item of items1) {
      const entry = ensureEntry(item);
      entry.tgl1 = normalizeItem(item);
    }

    const recipients = Array.from(recipientMap.values())
      .map((r) => {
        const d15 = r.tgl15;
        const d1 = r.tgl1;
        const totalBase = (d15?.base_amount || 0) + (d1?.base_amount || 0);
        const totalBonus = (d15?.bonus_amount || 0) + (d1?.bonus_amount || 0);
        const totalDeduction = (d15?.deduction_amount || 0) + (d1?.deduction_amount || 0);
        const totalMess = (d15?.mess_deduction || 0) + (d1?.mess_deduction || 0);
        const totalFinal = (d15?.final_amount || 0) + (d1?.final_amount || 0);

        const paidAmount =
          (d15?.status === 'Paid' ? d15.final_amount : 0) +
          (d1?.status === 'Paid' ? d1.final_amount : 0);
        const pendingAmount = Math.max(0, totalFinal - paidAmount);

        const existingItems = [d15, d1].filter(Boolean);
        const paidCount = existingItems.filter((x) => x.status === 'Paid').length;
        let overallStatus = 'Pending';
        if (existingItems.length > 0 && paidCount === existingItems.length) {
          overallStatus = 'Paid';
        } else if (paidCount > 0) {
          overallStatus = 'Partial';
        }

        return {
          ...r,
          total_base: totalBase,
          total_bonus: totalBonus,
          total_deduction: totalDeduction,
          total_mess: totalMess,
          total_final: totalFinal,
          paid_amount: paidAmount,
          pending_amount: pendingAmount,
          overall_status: overallStatus,
        };
      })
      .sort((a, b) => {
        const roleCmp = String(a.role || '').localeCompare(String(b.role || ''));
        if (roleCmp !== 0) return roleCmp;
        return String(a.recipient_name || '').localeCompare(String(b.recipient_name || ''));
      });

    const summary = {
      total_recipients: recipients.length,
      fully_paid_recipients: recipients.filter((r) => r.overall_status === 'Paid').length,
      partial_paid_recipients: recipients.filter((r) => r.overall_status === 'Partial').length,
      pending_recipients: recipients.filter((r) => r.overall_status === 'Pending').length,

      total_tgl15: items15.reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      paid_tgl15: items15
        .filter((i) => i.status === 'Paid')
        .reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      pending_tgl15: items15
        .filter((i) => i.status !== 'Paid')
        .reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      count_tgl15: items15.length,
      paid_count_tgl15: items15.filter((i) => i.status === 'Paid').length,

      total_tgl1: items1.reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      paid_tgl1: items1
        .filter((i) => i.status === 'Paid')
        .reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      pending_tgl1: items1
        .filter((i) => i.status !== 'Paid')
        .reduce((s, i) => s + parseFloat(i.final_amount || 0), 0),
      count_tgl1: items1.length,
      paid_count_tgl1: items1.filter((i) => i.status === 'Paid').length,

      total_base: recipients.reduce((s, r) => s + r.total_base, 0),
      total_bonus: recipients.reduce((s, r) => s + r.total_bonus, 0),
      total_deduction: recipients.reduce((s, r) => s + r.total_deduction, 0),
      total_mess: recipients.reduce((s, r) => s + r.total_mess, 0),
      grand_total: recipients.reduce((s, r) => s + r.total_final, 0),
      grand_paid: recipients.reduce((s, r) => s + r.paid_amount, 0),
      grand_pending: recipients.reduce((s, r) => s + r.pending_amount, 0),
    };

    res.json({
      month: targetMonth,
      availableMonths,
      period15,
      period1,
      summary,
      recipients,
    });
  } catch (err) {
    console.error('[Finance getMonthlyPayrollReport] Error:', err);
    res.status(500).json({ message: 'Gagal memuat laporan gaji akhir bulan' });
  }
};

export const createPeriod = async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { period_type, period_date, title, notes } = req.body;

    if (!period_type || !period_date) {
      return res.status(400).json({ message: 'Tipe periode dan tanggal wajib diisi' });
    }

    // Ensure PostgreSQL sequences are synchronized to prevent duplicate key errors
    await client.query(`
      SELECT setval('payroll_periods_id_seq', COALESCE((SELECT MAX(id) FROM payroll_periods), 1));
      SELECT setval('payroll_items_id_seq', COALESCE((SELECT MAX(id) FROM payroll_items), 1));
    `);

    // Default title formatting if empty
    const dateObj = new Date(period_date);
    const monthName = dateObj.toLocaleString('id-ID', { month: 'long', year: 'numeric' });
    const periodTitle = title || (period_type === '15th' ? `Gaji Tgl 15 - ${monthName}` : `Gaji Tgl 1 - ${monthName}`);

    // Insert period header
    const insertPeriodRes = await client.query(`
      INSERT INTO payroll_periods (title, period_type, period_date, notes)
      VALUES ($1, $2, $3, $4)
      RETURNING *
    `, [periodTitle, period_type, period_date, notes || '']);

    const period = insertPeriodRes.rows[0];

    // Fetch all active profiles
    const profilesRes = await client.query(`
      SELECT * FROM payroll_profiles 
      WHERE is_active = TRUE 
      ORDER BY role ASC, name ASC
    `);

    let totalAmount = 0;
    for (const prof of profilesRes.rows) {
      const baseSalary = period_type === '15th' ? parseFloat(prof.salary_15 || 0) : parseFloat(prof.salary_1 || 0);
      const defaultMess = parseFloat(prof.default_mess_deduction || 0);
      const finalAmount = Math.max(0, baseSalary - defaultMess);
      totalAmount += finalAmount;

      await client.query(`
        INSERT INTO payroll_items (
          period_id, profile_id, recipient_name, role,
          bank_name, bank_account_number, bank_account_holder,
          base_amount, bonus_amount, deduction_amount, mess_deduction, final_amount,
          status, notes
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'Pending', $13)
      `, [
        period.id, prof.id, prof.name, prof.role,
        prof.bank_name, prof.bank_account_number, prof.bank_account_holder || prof.name,
        baseSalary, 0, 0, defaultMess, finalAmount,
        ''
      ]);
    }

    // Update total amount on period
    await client.query(`
      UPDATE payroll_periods 
      SET total_amount = $1, total_recipients = $2 
      WHERE id = $3
    `, [totalAmount, profilesRes.rows.length, period.id]);

    await client.query('COMMIT');

    res.status(201).json({
      success: true,
      message: `Periode ${periodTitle} berhasil dibuat dengan ${profilesRes.rows.length} penerima`,
      period_id: period.id
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Finance createPeriod] Error:', err);
    res.status(500).json({ 
      message: 'Gagal membuat periode gajian', 
      error: err.message || String(err) 
    });
  } finally {
    client.release();
  }
};

export const updateItem = async (req, res) => {
  try {
    const { id } = req.params;
    const { 
      base_amount, bonus_amount, deduction_amount, mess_deduction,
      status, notes, bank_name, bank_account_number, bank_account_holder, role 
    } = req.body;

    const parseNum = (val) => {
      if (val === null || val === undefined || val === '') return 0;
      const clean = String(val).replace(/[^0-9.-]/g, '');
      const parsed = parseFloat(clean);
      return isNaN(parsed) ? 0 : parsed;
    };

    const base = parseNum(base_amount);
    const bonus = parseNum(bonus_amount);
    const deduction = parseNum(deduction_amount);
    const mess = parseNum(mess_deduction);
    const finalAmount = Math.max(0, base + bonus - deduction - mess);
    const validStatus = status === 'Paid' ? 'Paid' : 'Pending';

    const updateRes = await pool.query(`
      UPDATE payroll_items
      SET base_amount = $1,
          bonus_amount = $2,
          deduction_amount = $3,
          mess_deduction = $4,
          final_amount = $5,
          status = $6::varchar,
          paid_at = CASE WHEN $6::varchar = 'Paid' THEN COALESCE(paid_at, CURRENT_TIMESTAMP) ELSE NULL END,
          notes = $7,
          bank_name = COALESCE($8, bank_name),
          bank_account_number = COALESCE($9, bank_account_number),
          bank_account_holder = COALESCE($10, bank_account_holder),
          role = COALESCE($11, role)
      WHERE id = $12::int
      RETURNING *
    `, [
      base,
      bonus,
      deduction,
      mess,
      finalAmount,
      validStatus,
      notes !== undefined && notes !== null ? String(notes) : '',
      bank_name ?? null,
      bank_account_number ?? null,
      bank_account_holder ?? null,
      role ?? null,
      parseInt(id, 10) || id
    ]);

    if (updateRes.rows.length === 0) {
      return res.status(404).json({ message: 'Item tidak ditemukan' });
    }

    const updatedItem = updateRes.rows[0];

    // Refresh period totals & auto-update period status
    await pool.query(`
      UPDATE payroll_periods p
      SET total_amount = (SELECT COALESCE(SUM(final_amount), 0) FROM payroll_items WHERE period_id = p.id),
          paid_amount = (SELECT COALESCE(SUM(final_amount), 0) FROM payroll_items WHERE period_id = p.id AND status = 'Paid'),
          status = CASE 
            WHEN (SELECT COUNT(*) FROM payroll_items WHERE period_id = p.id AND status != 'Paid') = 0 
                 AND (SELECT COUNT(*) FROM payroll_items WHERE period_id = p.id) > 0 
            THEN 'Completed' 
            ELSE 'Active' 
          END
      WHERE id = $1::int
    `, [updatedItem.period_id]);

    res.json(updatedItem);
  } catch (err) {
    console.error('[Finance updateItem] Error:', err);
    res.status(500).json({ message: err.message || 'Gagal memperbarui item gajian' });
  }
};

export const bulkUpdateStatus = async (req, res) => {
  try {
    const { period_id, status } = req.body;
    if (!period_id || !status) {
      return res.status(400).json({ message: 'period_id dan status wajib diisi' });
    }

    const validStatus = status === 'Paid' ? 'Paid' : 'Pending';

    await pool.query(`
      UPDATE payroll_items
      SET status = $1::varchar,
          paid_at = CASE WHEN $1::varchar = 'Paid' THEN CURRENT_TIMESTAMP ELSE NULL END
      WHERE period_id = $2::int
    `, [validStatus, parseInt(period_id, 10) || period_id]);

    await pool.query(`
      UPDATE payroll_periods p
      SET paid_amount = (SELECT COALESCE(SUM(final_amount), 0) FROM payroll_items WHERE period_id = p.id AND status = 'Paid'),
          status = CASE WHEN $1::varchar = 'Paid' THEN 'Completed' ELSE 'Active' END
      WHERE id = $2::int
    `, [validStatus, parseInt(period_id, 10) || period_id]);

    res.json({ success: true, message: `Seluruh status berhasil diubah ke ${validStatus}` });
  } catch (err) {
    console.error('[Finance bulkUpdateStatus] Error:', err);
    res.status(500).json({ message: 'Gagal mengubah status massal' });
  }
};

const formatShortDateIndo = (dateStr) => {
  if (!dateStr) return '';
  const parts = dateStr.split('-');
  if (parts.length !== 3) return dateStr;
  const day = parseInt(parts[2], 10);
  const monthIdx = parseInt(parts[1], 10) - 1;
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
  return `${day} ${months[monthIdx] || parts[1]}`;
};

let allocationsTableEnsured = false;
const ensureAllocationsTable = async (dbClient = pool) => {
  if (allocationsTableEnsured) return;
  await dbClient.query(`
    CREATE TABLE IF NOT EXISTS live_hour_allocations (
      id SERIAL PRIMARY KEY,
      streamer_id INTEGER NOT NULL REFERENCES streamers(id) ON DELETE CASCADE,
      source_date DATE NOT NULL,
      target_date DATE NOT NULL,
      hours NUMERIC(5,2) NOT NULL CHECK (hours > 0),
      notes TEXT DEFAULT '',
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await dbClient.query(`
    CREATE INDEX IF NOT EXISTS idx_live_hour_allocations_streamer_dates
    ON live_hour_allocations (streamer_id, source_date, target_date)
  `);
  allocationsTableEnsured = true;
};

export const syncAuditToPeriod = async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const { startDate: customStart, endDate: customEnd, periodType: customPeriodType } = req.body || {};

    const periodRes = await client.query('SELECT * FROM payroll_periods WHERE id = $1', [id]);
    if (periodRes.rows.length === 0) {
      return res.status(404).json({ message: 'Periode penggajian tidak ditemukan' });
    }
    const period = periodRes.rows[0];

    // Determine audit date range
    let startDate = customStart;
    let endDate = customEnd;
    let periodType = customPeriodType || period.period_type;

    if (!startDate || !endDate) {
      const pDate = new Date(period.period_date);
      const py = pDate.getFullYear();
      const pm = pDate.getMonth(); // 0-indexed

      if (period.period_type === '15th') {
        const mStr = String(pm + 1).padStart(2, '0');
        startDate = `${py}-${mStr}-01`;
        endDate = `${py}-${mStr}-15`;
        periodType = '15th';
      } else {
        // '1st' or monthly end
        if (pDate.getDate() <= 10) {
          const prevDate = new Date(py, pm - 1, 1);
          const yStr = prevDate.getFullYear();
          const mStr = String(prevDate.getMonth() + 1).padStart(2, '0');
          const lastDay = new Date(yStr, prevDate.getMonth() + 1, 0).getDate();
          startDate = `${yStr}-${mStr}-16`;
          endDate = `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`;
        } else {
          const mStr = String(pm + 1).padStart(2, '0');
          const lastDay = new Date(py, pm + 1, 0).getDate();
          startDate = `${py}-${mStr}-16`;
          endDate = `${py}-${mStr}-${String(lastDay).padStart(2, '0')}`;
        }
        periodType = '1st';
      }
    }

    // Run audit logic for this date range
    // 0. Rules
    let rules = DEFAULT_FINANCE_RULES;
    try {
      const rulesRes = await client.query("SELECT value FROM config WHERE key = 'finance_rules'");
      if (rulesRes.rows.length > 0 && rulesRes.rows[0].value) {
        rules = { ...DEFAULT_FINANCE_RULES, ...JSON.parse(rulesRes.rows[0].value) };
      }
    } catch (e) {
      console.warn('[syncAuditToPeriod] Failed to parse finance_rules, using default:', e.message);
    }

    // 1. Get streamers
    const streamersRes = await client.query(`
      SELECT 
        s.id AS streamer_id,
        s.nama,
        s.platform,
        p.id AS profile_id,
        COALESCE(p.bank_name, 'BCA') AS bank_name,
        p.bank_account_number,
        p.bank_account_holder,
        COALESCE(p.salary_15, 1000000.00) AS salary_15,
        COALESCE(p.salary_1, 2000000.00) AS salary_1,
        COALESCE(p.default_mess_deduction, 0) AS default_mess_deduction
      FROM streamers s
      LEFT JOIN LATERAL (
        SELECT * FROM payroll_profiles p
        WHERE p.streamer_id = s.id 
           OR LOWER(TRIM(p.name)) = LOWER(TRIM(s.nama))
           OR (LOWER(s.nama) = 'teizza' AND (LOWER(p.name) LIKE '%teizza%' OR LOWER(p.name) LIKE '%key team%'))
        ORDER BY CASE WHEN p.streamer_id = s.id THEN 0 ELSE 1 END, p.id ASC
        LIMIT 1
      ) p ON true
      WHERE COALESCE(s.status, 'active') = 'active'
        AND COALESCE(s.is_active, TRUE) = TRUE
        AND (p.is_active IS TRUE OR p.is_active IS NULL)
      ORDER BY s.nama ASC
    `);

    // 2. Daily reports
    const reportsRes = await client.query(`
      SELECT 
        id,
        streamer_id,
        TO_CHAR(tanggal, 'YYYY-MM-DD') AS tanggal,
        kategori,
        live_duration,
        reported_live_duration,
        status_izin,
        catatan_izin
      FROM daily_reports
      WHERE tanggal >= $1::date AND tanggal <= $2::date
    `, [startDate, endDate]);

    const reportMap = {};
    for (const r of reportsRes.rows) {
      reportMap[`${r.streamer_id}_${r.tanggal}`] = r;
    }

    // 2b. Load excess hour allocations in period
    await ensureAllocationsTable(client);
    const allocResSync = await client.query(`
      SELECT id, streamer_id, TO_CHAR(source_date, 'YYYY-MM-DD') AS source_date, TO_CHAR(target_date, 'YYYY-MM-DD') AS target_date, hours, notes
      FROM live_hour_allocations
      WHERE target_date >= $1::date AND target_date <= $2::date
    `, [startDate, endDate]);
    const allocInMapSync = {};
    for (const al of allocResSync.rows) {
      const k = `${al.streamer_id}_${al.target_date}`;
      allocInMapSync[k] = (allocInMapSync[k] || 0) + parseFloat(al.hours || 0);
    }

    // 3. Adjustments
    const pKey = `${startDate.slice(0, 7)}_${periodType}`;
    const adjustmentsRes = await client.query(`
      SELECT * FROM streamer_salary_adjustments 
      WHERE period_key = $1
    `, [pKey]);

    const adjMap = {};
    for (const a of adjustmentsRes.rows) {
      adjMap[a.streamer_id] = a;
    }

    // Date range
    const allDates = [];
    let curr = new Date(startDate + 'T12:00:00');
    const end = new Date(endDate + 'T12:00:00');
    while (curr <= end) {
      const y = curr.getFullYear();
      const m = String(curr.getMonth() + 1).padStart(2, '0');
      const d = String(curr.getDate()).padStart(2, '0');
      allDates.push({
        dateStr: `${y}-${m}-${d}`,
        dayOfWeek: curr.getDay()
      });
      curr.setDate(curr.getDate() + 1);
    }

    const auditResultsMap = {};

    for (const streamer of streamersRes.rows) {
      const sId = streamer.streamer_id;
      let baseSalary = 3000000;
      if (periodType === '15th') {
        baseSalary = parseFloat(streamer.salary_15 || rules.baseSalary15th || 1000000);
      } else if (periodType === '1st') {
        baseSalary = parseFloat(streamer.salary_1 || rules.baseSalaryMonthEnd || 2000000);
      } else {
        baseSalary = parseFloat(streamer.salary_15 || 1000000) + parseFloat(streamer.salary_1 || 2000000);
      }
      let hourlyRate = rules.hourlyRate || 30000;

      let totalRawLiveDuration = 0;
      let totalValidLiveHours = 0;
      let liveDaysCount = 0;
      const under4hDates = [];

      for (const d of allDates) {
        const key = `${sId}_${d.dateStr}`;
        const rep = reportMap[key];
        const rawDuration = rep 
          ? (rep.reported_live_duration !== null && rep.reported_live_duration !== undefined 
              ? parseFloat(rep.reported_live_duration) 
              : parseFloat(rep.live_duration || 0))
          : 0;
        const allocatedIn = allocInMapSync[key] || 0;
        const targetHours = rules.maxDailyValidHours || 4.0;
        const validHours = Math.min(targetHours, parseFloat((rawDuration + allocatedIn).toFixed(2)));

        totalRawLiveDuration += rawDuration;
        totalValidLiveHours += validHours;
        if (rawDuration > 0 || allocatedIn > 0) liveDaysCount++;

        const isSunday = d.dayOfWeek === 0;
        if (!isSunday && validHours < targetHours) {
          const dateFmt = formatShortDateIndo(d.dateStr);
          const durStr = validHours > 0 ? formatDurationIndo(validHours, true) : '0j';
          const izinStr = rep?.status_izin && rep.status_izin !== 'Normal' ? ` - ${rep.status_izin}` : '';
          under4hDates.push(`${dateFmt} (${durStr}${izinStr})`);
        }
      }

      const earnedFromHours = Math.min(baseSalary, Math.round(totalValidLiveHours * hourlyRate));
      const totalEarnedSalary = Math.round(earnedFromHours / 1000) * 1000;

      const isMonthEndOrFull = periodType === '1st' || periodType === 'full';
      const adj = adjMap[sId] || { signal_cut_count: 0, signal_cut_amount: 0, custom_bonus: 0, custom_deduction: 0, notes: '' };
      const signalCutCount = parseInt(adj.signal_cut_count || 0, 10);
      const rawSignalCutAmount = parseFloat(adj.signal_cut_amount !== undefined && adj.signal_cut_amount !== null ? adj.signal_cut_amount : (signalCutCount * (rules.signalCutPenaltyPerEvent || 30000)));
      const rawCustomDeduction = Math.round(parseFloat(adj.custom_deduction || 0) / 1000) * 1000;
      const customBonus = Math.round(parseFloat(adj.custom_bonus || 0) / 1000) * 1000;

      // Potongan hanya dieksekusi di akhir bulan
      const signalCutAmount = isMonthEndOrFull ? rawSignalCutAmount : 0;
      const customDeduction = isMonthEndOrFull ? rawCustomDeduction : 0;
      const totalDeductions = signalCutAmount + customDeduction;
      const netSalary = Math.max(0, totalEarnedSalary + customBonus - totalDeductions);

      // Build readable notes (Clean summary only, no clutter in table)
      const noteParts = [];
      noteParts.push(`Live: ${formatDurationIndo(totalValidLiveHours, true)} × Rp ${hourlyRate.toLocaleString('id-ID')}/jam = Rp ${totalEarnedSalary.toLocaleString('id-ID')}`);
      if (signalCutAmount > 0) noteParts.push(`Potong Sinyal: -Rp ${signalCutAmount.toLocaleString('id-ID')} (${signalCutCount}x)`);
      if (customDeduction > 0) noteParts.push(`Kasbon/Potongan: -Rp ${customDeduction.toLocaleString('id-ID')}`);
      if (customBonus > 0) noteParts.push(`Bonus: +Rp ${customBonus.toLocaleString('id-ID')}`);
      if (!isMonthEndOrFull && (rawSignalCutAmount > 0 || rawCustomDeduction > 0)) {
        noteParts.push(`Potongan ditampung ke Akhir Bulan`);
      }

      auditResultsMap[streamer.nama.toLowerCase()] = {
        streamerId: sId,
        profileId: streamer.profile_id,
        nama: streamer.nama,
        baseSalary: totalEarnedSalary,
        totalPenalties: totalDeductions,
        customBonus,
        netSalary,
        notes: noteParts.join(' • '),
        under4hNotes: under4hDates.length > 0 ? under4hDates.join(', ') : null
      };
    }

    await client.query('BEGIN');

    // 3b. If syncing into a Termin 2 ('1st') period, fetch matching Termin 1 ('15th') period
    // for the same work month (startDate's YYYY-MM) so we subtract what was already paid on Tgl 15!
    const workMonth = startDate.slice(0, 7);
    const paidTgl15ByProfile = {};
    const paidTgl15ByName = {};
    let matchedTgl15Period = null;

    if (period.period_type === '1st') {
      const tgl15Res = await client.query(`
        SELECT id, title FROM payroll_periods
        WHERE period_type = '15th' AND TO_CHAR(period_date, 'YYYY-MM') = $1
        ORDER BY id DESC LIMIT 1
      `, [workMonth]);

      if (tgl15Res.rows.length > 0) {
        matchedTgl15Period = tgl15Res.rows[0];
        const tgl15ItemsRes = await client.query(`
          SELECT profile_id, recipient_name, final_amount, base_amount
          FROM payroll_items
          WHERE period_id = $1
        `, [matchedTgl15Period.id]);

        for (const it15 of tgl15ItemsRes.rows) {
          const amt15 = parseFloat(it15.final_amount || 0);
          if (it15.profile_id) paidTgl15ByProfile[it15.profile_id] = amt15;
          if (it15.recipient_name) paidTgl15ByName[it15.recipient_name.trim().toLowerCase()] = amt15;
        }
      }
    }

    // Update payroll_items for period
    const itemsRes = await client.query('SELECT * FROM payroll_items WHERE period_id = $1', [id]);
    let updatedCount = 0;

    for (const item of itemsRes.rows) {
      let audit = auditResultsMap[item.recipient_name.toLowerCase()];
      if (!audit && (item.recipient_name.toLowerCase().includes('key team') || item.recipient_name.toLowerCase().includes('teizza'))) {
        audit = auditResultsMap['teizza'] || auditResultsMap['key team'];
      }

      if (audit) {
        // Protect already-Paid items: do not overwrite their transferred amounts
        if (item.status === 'Paid') {
          continue;
        }

        const bonus = audit.customBonus > 0 ? audit.customBonus : (parseFloat(item.bonus_amount) || 0);
        const deduction = audit.totalPenalties;
        const mess = parseFloat(item.mess_deduction || 0);

        let base = parseFloat(item.base_amount) || audit.baseSalary;
        let notes = audit.notes || item.notes || '';

        if (period.period_type === '1st') {
          const nameKey = item.recipient_name.trim().toLowerCase();
          const alreadyPaid15 =
            (item.profile_id && paidTgl15ByProfile[item.profile_id] !== undefined
              ? paidTgl15ByProfile[item.profile_id]
              : paidTgl15ByName[nameKey] !== undefined
              ? paidTgl15ByName[nameKey]
              : 0);

          // Sisa hak gaji Tgl 1 = Total hak live 1 bulan - yang sudah dibayar di Tgl 15
          base = Math.max(0, audit.baseSalary - alreadyPaid15);

          if (alreadyPaid15 > 0) {
            notes = `${notes} • Sudah Tgl 15: -Rp ${alreadyPaid15.toLocaleString('id-ID')} • Sisa Hak Tgl 1: Rp ${base.toLocaleString('id-ID')}`;
          }
        }

        const finalAmt = Math.max(0, base + bonus - deduction - mess);
        const under4h = audit.under4hNotes !== undefined ? audit.under4hNotes : (item.under4h_notes || null);

        await client.query(`
          UPDATE payroll_items
          SET base_amount = $1,
              bonus_amount = $2,
              deduction_amount = $3,
              final_amount = $4,
              notes = $5,
              under4h_notes = $6
          WHERE id = $7
        `, [base, bonus, deduction, finalAmt, notes, under4h, item.id]);
        updatedCount++;
      }
    }

    // Recalculate total_amount and paid_amount on period
    const sumRes = await client.query(`
      SELECT 
        COALESCE(SUM(final_amount), 0) as total,
        COALESCE(SUM(CASE WHEN status = 'Paid' THEN final_amount ELSE 0 END), 0) as paid_total,
        COUNT(id) as count 
      FROM payroll_items WHERE period_id = $1
    `, [id]);

    const newTotal = parseFloat(sumRes.rows[0].total || 0);
    const newPaidTotal = parseFloat(sumRes.rows[0].paid_total || 0);
    const count = parseInt(sumRes.rows[0].count || 0, 10);

    await client.query(`
      UPDATE payroll_periods 
      SET total_amount = $1, 
          paid_amount = $2,
          total_recipients = $3 
      WHERE id = $4
    `, [newTotal, newPaidTotal, count, id]);

    await client.query('COMMIT');

    // Fetch updated items
    const updatedItems = await pool.query(`
      SELECT * FROM payroll_items WHERE period_id = $1 ORDER BY role ASC, recipient_name ASC
    `, [id]);

    res.json({
      success: true,
      message: `Berhasil mensinkronkan denda & potongan untuk ${updatedCount} streamer dari audit (${startDate} s/d ${endDate})`,
      updatedCount,
      startDate,
      endDate,
      totalAmount: newTotal,
      items: updatedItems.rows
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Finance syncAuditToPeriod] Error:', err);
    res.status(500).json({ message: 'Gagal mensinkronkan audit ke penggajian', error: err.message });
  } finally {
    client.release();
  }
};

export const deletePeriod = async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query(`DELETE FROM payroll_periods WHERE id = $1`, [id]);
    res.json({ success: true, message: 'Periode gajian berhasil dihapus' });
  } catch (err) {
    console.error('[Finance deletePeriod] Error:', err);
    res.status(500).json({ message: 'Gagal menghapus periode' });
  }
};

// ============================================================
// 4. CASH TRANSACTIONS & EXPENSES CONTROLLERS
// ============================================================

export const getCashSummary = async (req, res) => {
  try {
    const { month } = req.query;

    const summaryRes = await pool.query(`
      SELECT 
        COALESCE(SUM(CASE WHEN tipe = 'Masuk' THEN nominal ELSE 0 END), 0)::numeric as total_masuk,
        COALESCE(SUM(CASE WHEN tipe = 'Keluar' THEN nominal ELSE 0 END), 0)::numeric as total_keluar,
        (
          COALESCE(SUM(CASE WHEN tipe = 'Masuk' THEN nominal ELSE 0 END), 0) -
          COALESCE(SUM(CASE WHEN tipe = 'Keluar' THEN nominal ELSE 0 END), 0)
        )::numeric as saldo_kas
      FROM cash_transactions
    `);

    const totalMasukAll = parseFloat(summaryRes.rows[0].total_masuk || 0);
    const totalKeluarAll = parseFloat(summaryRes.rows[0].total_keluar || 0);
    const saldoKasAll = parseFloat(summaryRes.rows[0].saldo_kas || 0);

    // Determine period metrics (All vs specific YYYY-MM)
    let saldoAwal = 0;
    let bulanMasuk = totalMasukAll;
    let bulanKeluar = totalKeluarAll;
    let selectedMonth = month || 'All';

    if (month && month !== 'All' && /^\d{4}-\d{2}$/.test(month)) {
      const [tYear, tMonth] = month.split('-').map(n => parseInt(n, 10));
      const startOfMonth = new Date(Date.UTC(tYear, tMonth - 1, 1)).toISOString().split('T')[0];
      const endOfMonth = new Date(Date.UTC(tYear, tMonth, 0)).toISOString().split('T')[0];

      const [openingRes, monthRes] = await Promise.all([
        pool.query(`
          SELECT (
            COALESCE(SUM(CASE WHEN tipe = 'Masuk' THEN nominal ELSE 0 END), 0) -
            COALESCE(SUM(CASE WHEN tipe = 'Keluar' THEN nominal ELSE 0 END), 0)
          )::numeric as saldo_awal
          FROM cash_transactions
          WHERE tanggal < $1
        `, [startOfMonth]),
        pool.query(`
          SELECT 
            COALESCE(SUM(CASE WHEN tipe = 'Masuk' THEN nominal ELSE 0 END), 0)::numeric as bulan_masuk,
            COALESCE(SUM(CASE WHEN tipe = 'Keluar' THEN nominal ELSE 0 END), 0)::numeric as bulan_keluar
          FROM cash_transactions
          WHERE tanggal BETWEEN $1 AND $2
        `, [startOfMonth, endOfMonth]),
      ]);

      saldoAwal = parseFloat(openingRes.rows[0].saldo_awal || 0);
      bulanMasuk = parseFloat(monthRes.rows[0].bulan_masuk || 0);
      bulanKeluar = parseFloat(monthRes.rows[0].bulan_keluar || 0);
    }

    const bulanSaldo = bulanMasuk - bulanKeluar;
    const saldoAkhir = saldoAwal + bulanSaldo;

    // Also calculate total paid payroll for reference
    const totalPayrollRes = await pool.query(`
      SELECT COALESCE(SUM(final_amount), 0)::numeric as total_payroll_paid
      FROM payroll_items
      WHERE status = 'Paid'
    `);

    res.json({
      total_masuk: totalMasukAll,
      total_keluar: totalKeluarAll,
      saldo_kas: saldoKasAll,
      selected_month: selectedMonth,
      saldo_awal: saldoAwal,
      bulan_masuk: bulanMasuk,
      bulan_keluar: bulanKeluar,
      bulan_saldo: bulanSaldo,
      saldo_akhir: saldoAkhir,
      total_payroll_paid: totalPayrollRes.rows[0].total_payroll_paid
    });
  } catch (err) {
    console.error('[Finance getCashSummary] Error:', err);
    res.status(500).json({ message: 'Gagal memuat ringkasan kas' });
  }
};

export const getTransactions = async (req, res) => {
  try {
    const { tipe, kategori, search, month, limit = 500 } = req.query;
    let query = `SELECT * FROM cash_transactions WHERE 1=1`;
    const params = [];

    if (tipe && tipe !== 'All') {
      params.push(tipe);
      query += ` AND tipe = $${params.length}`;
    }

    if (kategori && kategori !== 'All') {
      params.push(kategori);
      query += ` AND kategori = $${params.length}`;
    }

    if (month && month !== 'All') {
      params.push(month);
      query += ` AND TO_CHAR(tanggal, 'YYYY-MM') = $${params.length}`;
    }

    if (search && search.trim() !== '') {
      params.push(`%${search.trim()}%`);
      query += ` AND (keterangan ILIKE $${params.length} OR kategori ILIKE $${params.length} OR created_by ILIKE $${params.length})`;
    }

    query += ` ORDER BY tanggal DESC, id DESC LIMIT $${params.length + 1}`;
    params.push(parseInt(limit, 10));

    const result = await pool.query(query, params);
    res.json(result.rows);
  } catch (err) {
    console.error('[Finance getTransactions] Error:', err);
    res.status(500).json({ message: 'Gagal memuat riwayat transaksi kas' });
  }
};

export const createTransaction = async (req, res) => {
  try {
    const { tanggal, tipe, kategori, nominal, keterangan } = req.body;
    const userName = req.user?.nama || 'Admin';

    if (!tanggal || !tipe || nominal === undefined || nominal === null || nominal === '') {
      return res.status(400).json({ message: 'Tanggal, tipe, dan nominal wajib diisi' });
    }

    const cleanNominal = String(nominal).replace(/[^0-9]/g, '');
    const numNominal = parseFloat(cleanNominal);
    if (isNaN(numNominal) || numNominal <= 0) {
      return res.status(400).json({ message: 'Nominal harus angka positif' });
    }

    const insertRes = await pool.query(`
      INSERT INTO cash_transactions (tanggal, tipe, kategori, nominal, keterangan, created_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *
    `, [
      tanggal, tipe, kategori || 'Operasional',
      numNominal, keterangan || '', userName
    ]);

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error('[Finance createTransaction] Error:', err);
    res.status(500).json({ message: 'Gagal mencatat transaksi kas' });
  }
};

export const updateTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    const { tanggal, tipe, kategori, nominal, keterangan } = req.body;

    if (!tanggal || !tipe || nominal === undefined || nominal === null || nominal === '') {
      return res.status(400).json({ message: 'Tanggal, tipe, dan nominal wajib diisi' });
    }

    const cleanNominal = String(nominal).replace(/[^0-9]/g, '');
    const numNominal = parseFloat(cleanNominal);
    if (isNaN(numNominal) || numNominal <= 0) {
      return res.status(400).json({ message: 'Nominal harus angka positif' });
    }

    const result = await pool.query(`
      UPDATE cash_transactions
      SET tanggal = $1, tipe = $2, kategori = $3, nominal = $4, keterangan = $5
      WHERE id = $6
      RETURNING *
    `, [tanggal, tipe, kategori || 'Operasional', numNominal, keterangan || '', id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Transaksi tidak ditemukan' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('[Finance updateTransaction] Error:', err);
    res.status(500).json({ message: 'Gagal memperbarui transaksi kas' });
  }
};

export const deleteTransaction = async (req, res) => {
  try {
    const { id } = req.params;
    await pool.query(`DELETE FROM cash_transactions WHERE id = $1`, [id]);
    res.json({ success: true, message: 'Transaksi berhasil dihapus' });
  } catch (err) {
    console.error('[Finance deleteTransaction] Error:', err);
    res.status(500).json({ message: 'Gagal menghapus transaksi' });
  }
};

// ==========================================
// 4b. MONTHLY RECURRING MANDATORY EXPENSES
// ==========================================

export const getRecurringExpenses = async (req, res) => {
  try {
    await initRecurringSchema();
    const rawMonth = req.query.month;
    const now = new Date();
    const defaultMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const targetMonth = (rawMonth && /^\d{4}-\d{2}$/.test(rawMonth)) ? rawMonth : defaultMonth;

    const result = await pool.query(`
      SELECT
        t.id,
        t.nama,
        t.kategori,
        t.default_nominal,
        t.due_day,
        t.sort_order,
        tx.id AS transaction_id,
        tx.nominal AS paid_nominal,
        TO_CHAR(tx.tanggal, 'YYYY-MM-DD') AS paid_date,
        tx.keterangan AS paid_notes
      FROM recurring_expense_templates t
      LEFT JOIN LATERAL (
        SELECT id, nominal, tanggal, keterangan
        FROM cash_transactions
        WHERE recurring_template_id = t.id
          AND TO_CHAR(tanggal, 'YYYY-MM') = $1
        ORDER BY id DESC
        LIMIT 1
      ) tx ON true
      WHERE t.is_active = true
      ORDER BY t.sort_order ASC, t.id ASC
    `, [targetMonth]);

    const items = result.rows.map((r) => ({
      id: r.id,
      nama: r.nama,
      kategori: r.kategori,
      default_nominal: parseFloat(r.default_nominal) || 0,
      due_day: r.due_day,
      sort_order: r.sort_order,
      is_paid: Boolean(r.transaction_id),
      transaction_id: r.transaction_id || null,
      paid_nominal: r.paid_nominal ? parseFloat(r.paid_nominal) : null,
      paid_date: r.paid_date || null,
      paid_notes: r.paid_notes || null
    }));

    const paidCount = items.filter((i) => i.is_paid).length;
    const totalPaidAmount = items.reduce((sum, i) => sum + (i.paid_nominal || 0), 0);

    res.json({
      month: targetMonth,
      totalCount: items.length,
      paidCount,
      unpaidCount: items.length - paidCount,
      totalPaidAmount,
      items
    });
  } catch (err) {
    console.error('[Finance getRecurringExpenses] Error:', err);
    res.status(500).json({ message: 'Gagal memuat daftar pengeluaran wajib bulanan' });
  }
};

export const createRecurringExpense = async (req, res) => {
  try {
    await initRecurringSchema();
    const { nama, kategori, default_nominal, due_day } = req.body;
    if (!nama || !nama.trim()) {
      return res.status(400).json({ message: 'Nama pengeluaran wajib diisi' });
    }

    const cleanNominal = default_nominal ? parseFloat(String(default_nominal).replace(/[^0-9]/g, '')) || 0 : 0;
    const cleanDueDay = due_day && Number(due_day) >= 1 && Number(due_day) <= 31 ? Number(due_day) : null;

    const maxOrderRes = await pool.query(`SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM recurring_expense_templates`);
    const nextOrder = maxOrderRes.rows[0].next_order;

    const result = await pool.query(`
      INSERT INTO recurring_expense_templates (nama, kategori, default_nominal, due_day, sort_order)
      VALUES ($1, $2, $3, $4, $5)
      RETURNING *
    `, [nama.trim(), (kategori || 'Operasional').trim(), cleanNominal, cleanDueDay, nextOrder]);

    res.status(201).json(result.rows[0]);
  } catch (err) {
    console.error('[Finance createRecurringExpense] Error:', err);
    res.status(500).json({ message: 'Gagal menambahkan pengeluaran wajib bulanan' });
  }
};

export const updateRecurringExpense = async (req, res) => {
  try {
    await initRecurringSchema();
    const { id } = req.params;
    const { nama, kategori, default_nominal, due_day } = req.body;
    if (!nama || !nama.trim()) {
      return res.status(400).json({ message: 'Nama pengeluaran wajib diisi' });
    }

    const cleanNominal = default_nominal !== undefined && default_nominal !== ''
      ? parseFloat(String(default_nominal).replace(/[^0-9]/g, '')) || 0
      : 0;
    const cleanDueDay = due_day && Number(due_day) >= 1 && Number(due_day) <= 31 ? Number(due_day) : null;

    const result = await pool.query(`
      UPDATE recurring_expense_templates
      SET nama = $1, kategori = $2, default_nominal = $3, due_day = $4
      WHERE id = $5
      RETURNING *
    `, [nama.trim(), (kategori || 'Operasional').trim(), cleanNominal, cleanDueDay, id]);

    if (result.rows.length === 0) {
      return res.status(404).json({ message: 'Template pengeluaran wajib tidak ditemukan' });
    }
    res.json(result.rows[0]);
  } catch (err) {
    console.error('[Finance updateRecurringExpense] Error:', err);
    res.status(500).json({ message: 'Gagal memperbarui pengeluaran wajib bulanan' });
  }
};

export const deleteRecurringExpense = async (req, res) => {
  try {
    await initRecurringSchema();
    const { id } = req.params;
    // Soft-deactivate so historical cash_transactions links remain intact
    await pool.query(`UPDATE recurring_expense_templates SET is_active = false WHERE id = $1`, [id]);
    res.json({ success: true, message: 'Pengeluaran wajib dihapus dari daftar bulanan' });
  } catch (err) {
    console.error('[Finance deleteRecurringExpense] Error:', err);
    res.status(500).json({ message: 'Gagal menghapus pengeluaran wajib bulanan' });
  }
};

export const payRecurringExpense = async (req, res) => {
  try {
    await initRecurringSchema();
    const { id } = req.params;
    const { month, tanggal, nominal, keterangan } = req.body;
    const userName = req.user?.nama || 'Admin';

    const tmplRes = await pool.query(`SELECT * FROM recurring_expense_templates WHERE id = $1`, [id]);
    if (tmplRes.rows.length === 0) {
      return res.status(404).json({ message: 'Template pengeluaran wajib tidak ditemukan' });
    }
    const tmpl = tmplRes.rows[0];

    const cleanNominal = String(nominal || '').replace(/[^0-9]/g, '');
    const numNominal = parseFloat(cleanNominal);
    if (isNaN(numNominal) || numNominal <= 0) {
      return res.status(400).json({ message: 'Nominal harus angka positif' });
    }

    // Determine transaction date: use provided tanggal, or today if inside target month, else 1st of target month
    const now = new Date();
    const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const todayStr = `${currentMonth}-${String(now.getDate()).padStart(2, '0')}`;
    const targetMonth = (month && /^\d{4}-\d{2}$/.test(month)) ? month : currentMonth;
    const txDate = tanggal || (targetMonth === currentMonth ? todayStr : `${targetMonth}-01`);
    const txNotes = (keterangan && keterangan.trim()) ? keterangan.trim() : `${tmpl.nama} (${targetMonth})`;

    // Prevent double-paying the same template in the same month
    const existingRes = await pool.query(`
      SELECT id FROM cash_transactions
      WHERE recurring_template_id = $1 AND TO_CHAR(tanggal, 'YYYY-MM') = $2
      LIMIT 1
    `, [tmpl.id, txDate.slice(0, 7)]);

    if (existingRes.rows.length > 0) {
      return res.status(409).json({ message: `${tmpl.nama} untuk bulan ini sudah dicatat` });
    }

    const insertRes = await pool.query(`
      INSERT INTO cash_transactions (tanggal, tipe, kategori, nominal, keterangan, created_by, recurring_template_id)
      VALUES ($1, 'Keluar', $2, $3, $4, $5, $6)
      RETURNING *
    `, [txDate, tmpl.kategori || 'Operasional', numNominal, txNotes, userName, tmpl.id]);

    res.status(201).json(insertRes.rows[0]);
  } catch (err) {
    console.error('[Finance payRecurringExpense] Error:', err);
    res.status(500).json({ message: 'Gagal mencatat pembayaran pengeluaran wajib' });
  }
};

// ==========================================
// 5. AUTOMATED FINANCE RULES & AUDIT
// ==========================================

export const DEFAULT_FINANCE_RULES = {
  baseSalary15th: 1000000,
  baseSalaryMonthEnd: 2000000,
  hourlyRate: 30000,
  hourlyRate15th: 30000,
  hourlyRateMonthEnd: 30000,
  maxDailyValidHours: 4.0,
  maxHoursPerSession: 2.0,
  maxSessionsPerDay: 2,
  standardLiveDurationHours: 4.0,
  durationShortagePenaltyPerHour: 30000,
  recapDeadlineTime: '08:00',
  noReportPenaltyPerDay: 150000,
  absentPenaltyPerSession: 60000,
  sessionsPerDay: 2,
  signalCutPenaltyPerEvent: 30000,
  lateRecapPenaltyPerEvent: 20000
};

export const getFinanceRules = async (req, res) => {
  try {
    const result = await pool.query("SELECT value FROM config WHERE key = 'finance_rules'");
    if (result.rows.length > 0 && result.rows[0].value) {
      try {
        const parsed = JSON.parse(result.rows[0].value);
        return res.json({ success: true, rules: { ...DEFAULT_FINANCE_RULES, ...parsed } });
      } catch (e) {}
    }
    return res.json({ success: true, rules: DEFAULT_FINANCE_RULES });
  } catch (err) {
    console.error('[Finance getFinanceRules] Error:', err);
    return res.status(500).json({ message: 'Gagal mengambil konfigurasi aturan denda' });
  }
};

export const updateFinanceRules = async (req, res) => {
  try {
    const incoming = req.body.rules || req.body || {};
    const newRules = {
      baseSalary15th: parseFloat(incoming.baseSalary15th) >= 0 ? parseFloat(incoming.baseSalary15th) : DEFAULT_FINANCE_RULES.baseSalary15th,
      baseSalaryMonthEnd: parseFloat(incoming.baseSalaryMonthEnd) >= 0 ? parseFloat(incoming.baseSalaryMonthEnd) : DEFAULT_FINANCE_RULES.baseSalaryMonthEnd,
      hourlyRate15th: parseFloat(incoming.hourlyRate15th) >= 0 ? parseFloat(incoming.hourlyRate15th) : DEFAULT_FINANCE_RULES.hourlyRate15th,
      hourlyRateMonthEnd: parseFloat(incoming.hourlyRateMonthEnd) >= 0 ? parseFloat(incoming.hourlyRateMonthEnd) : DEFAULT_FINANCE_RULES.hourlyRateMonthEnd,
      maxDailyValidHours: parseFloat(incoming.maxDailyValidHours) > 0 ? parseFloat(incoming.maxDailyValidHours) : DEFAULT_FINANCE_RULES.maxDailyValidHours,
      standardLiveDurationHours: parseFloat(incoming.standardLiveDurationHours) > 0 ? parseFloat(incoming.standardLiveDurationHours) : DEFAULT_FINANCE_RULES.standardLiveDurationHours,
      durationShortagePenaltyPerHour: parseFloat(incoming.durationShortagePenaltyPerHour) >= 0 ? parseFloat(incoming.durationShortagePenaltyPerHour) : DEFAULT_FINANCE_RULES.durationShortagePenaltyPerHour,
      recapDeadlineTime: String(incoming.recapDeadlineTime || DEFAULT_FINANCE_RULES.recapDeadlineTime),
      noReportPenaltyPerDay: parseFloat(incoming.noReportPenaltyPerDay) >= 0 ? parseFloat(incoming.noReportPenaltyPerDay) : DEFAULT_FINANCE_RULES.noReportPenaltyPerDay,
      absentPenaltyPerSession: parseFloat(incoming.absentPenaltyPerSession) >= 0 ? parseFloat(incoming.absentPenaltyPerSession) : DEFAULT_FINANCE_RULES.absentPenaltyPerSession,
      sessionsPerDay: parseInt(incoming.sessionsPerDay, 10) > 0 ? parseInt(incoming.sessionsPerDay, 10) : DEFAULT_FINANCE_RULES.sessionsPerDay,
      signalCutPenaltyPerEvent: parseFloat(incoming.signalCutPenaltyPerEvent) >= 0 ? parseFloat(incoming.signalCutPenaltyPerEvent) : DEFAULT_FINANCE_RULES.signalCutPenaltyPerEvent,
      lateRecapPenaltyPerEvent: parseFloat(incoming.lateRecapPenaltyPerEvent) >= 0 ? parseFloat(incoming.lateRecapPenaltyPerEvent) : (DEFAULT_FINANCE_RULES.lateRecapPenaltyPerEvent || 20000),
    };

    const val = JSON.stringify(newRules);
    const existing = await pool.query("SELECT id FROM config WHERE key = 'finance_rules'");
    if (existing.rows.length > 0) {
      await pool.query("UPDATE config SET value = $1 WHERE key = 'finance_rules'", [val]);
    } else {
      await pool.query("INSERT INTO config (key, value) VALUES ('finance_rules', $1)", [val]);
    }

    return res.json({ success: true, message: 'Ketentuan aturan denda berhasil diperbarui', rules: newRules });
  } catch (err) {
    console.error('[Finance updateFinanceRules] Error:', err);
    return res.status(500).json({ message: 'Gagal memperbarui aturan denda' });
  }
};

// ── 5. PENALTY & SALARY AUTOMATED AUDIT ──────────────────────────────────────────
export const getPenaltyAudit = async (req, res) => {
  try {
    const { startDate, endDate, periodType = 'full', periodKey } = req.query;

    if (!startDate || !endDate) {
      return res.status(400).json({ message: 'startDate dan endDate wajib diisi' });
    }

    const pKey = periodKey || `${startDate.slice(0, 7)}_${periodType}`;

    // 0. Fetch dynamic rules from config table
    let rules = DEFAULT_FINANCE_RULES;
    try {
      const rulesRes = await pool.query("SELECT value FROM config WHERE key = 'finance_rules'");
      if (rulesRes.rows.length > 0 && rulesRes.rows[0].value) {
        rules = { ...DEFAULT_FINANCE_RULES, ...JSON.parse(rulesRes.rows[0].value) };
      }
    } catch (e) {
      console.warn('[Finance Audit] Failed to parse finance_rules, using default:', e.message);
    }

    // 1. Get all active streamers with profiles
    const streamersRes = await pool.query(`
      SELECT 
        s.id AS streamer_id,
        s.nama,
        s.platform,
        p.id AS profile_id,
        COALESCE(p.bank_name, 'BCA') AS bank_name,
        p.bank_account_number,
        p.bank_account_holder,
        COALESCE(p.salary_15, 1000000.00) AS salary_15,
        COALESCE(p.salary_1, 2000000.00) AS salary_1,
        COALESCE(p.default_mess_deduction, 0) AS default_mess_deduction
      FROM streamers s
      LEFT JOIN LATERAL (
        SELECT * FROM payroll_profiles p
        WHERE p.streamer_id = s.id 
           OR LOWER(TRIM(p.name)) = LOWER(TRIM(s.nama))
           OR (LOWER(s.nama) = 'teizza' AND (LOWER(p.name) LIKE '%teizza%' OR LOWER(p.name) LIKE '%key team%'))
        ORDER BY CASE WHEN p.streamer_id = s.id THEN 0 ELSE 1 END, p.id ASC
        LIMIT 1
      ) p ON true
      WHERE COALESCE(s.status, 'active') = 'active'
        AND COALESCE(s.is_active, TRUE) = TRUE
        AND (p.is_active IS TRUE OR p.is_active IS NULL)
      ORDER BY s.nama ASC
    `);

    // 2. Get all daily reports in the date range
    const reportsRes = await pool.query(`
      SELECT 
        id,
        streamer_id,
        TO_CHAR(tanggal, 'YYYY-MM-DD') AS tanggal,
        kategori,
        live_duration,
        reported_live_duration,
        status_izin,
        catatan_izin,
        raw_message,
        created_at
      FROM daily_reports
      WHERE tanggal >= $1::date AND tanggal <= $2::date
    `, [startDate, endDate]);

    // Index reports by "streamer_id_YYYY-MM-DD"
    const reportMap = {};
    for (const r of reportsRes.rows) {
      reportMap[`${r.streamer_id}_${r.tanggal}`] = r;
    }

    // 2b. Get excess live hour allocations in this date range
    await ensureAllocationsTable(pool);
    const allocRes = await pool.query(`
      SELECT
        id,
        streamer_id,
        TO_CHAR(source_date, 'YYYY-MM-DD') AS source_date,
        TO_CHAR(target_date, 'YYYY-MM-DD') AS target_date,
        hours,
        notes,
        created_at
      FROM live_hour_allocations
      WHERE (source_date >= $1::date AND source_date <= $2::date)
         OR (target_date >= $1::date AND target_date <= $2::date)
      ORDER BY source_date ASC, id ASC
    `, [startDate, endDate]);

    const allocInMap = {};
    const allocOutMap = {};
    for (const al of allocRes.rows) {
      const inKey = `${al.streamer_id}_${al.target_date}`;
      const outKey = `${al.streamer_id}_${al.source_date}`;
      const entry = {
        id: al.id,
        sourceDate: al.source_date,
        sourceShortDate: formatShortDateIndo(al.source_date),
        targetDate: al.target_date,
        targetShortDate: formatShortDateIndo(al.target_date),
        hours: parseFloat(al.hours || 0),
        notes: al.notes || ''
      };
      if (!allocInMap[inKey]) allocInMap[inKey] = [];
      allocInMap[inKey].push(entry);
      if (!allocOutMap[outKey]) allocOutMap[outKey] = [];
      allocOutMap[outKey].push(entry);
    }

    // 3. Get saved adjustments
    const adjustmentsRes = await pool.query(`
      SELECT * FROM streamer_salary_adjustments 
      WHERE period_key = $1
    `, [pKey]);

    const adjMap = {};
    for (const a of adjustmentsRes.rows) {
      adjMap[a.streamer_id] = a;
    }

    // 3b. Fetch already-paid Tgl 15 amount (same work month) and mess deduction (next month's Tgl 1 period if exists)
    const auditWorkMonth = startDate.slice(0, 7);
    const [awY, awM] = auditWorkMonth.split('-').map((n) => parseInt(n, 10));
    const nextMonthDate = new Date(Date.UTC(awY, awM, 1));
    const auditNextMonth = `${nextMonthDate.getUTCFullYear()}-${String(nextMonthDate.getUTCMonth() + 1).padStart(2, '0')}`;

    const paid15ByProfile = {};
    const paid15ByName = {};
    const messByProfile = {};
    const messByName = {};

    try {
      const [p15Res, p1Res] = await Promise.all([
        pool.query(`
          SELECT id FROM payroll_periods
          WHERE period_type = '15th' AND TO_CHAR(period_date, 'YYYY-MM') = $1
          ORDER BY id DESC LIMIT 1
        `, [auditWorkMonth]),
        pool.query(`
          SELECT id FROM payroll_periods
          WHERE period_type = '1st' AND TO_CHAR(period_date, 'YYYY-MM') = $1
          ORDER BY id DESC LIMIT 1
        `, [auditNextMonth]),
      ]);

      if (p15Res.rows.length > 0) {
        const items15 = await pool.query(
          `SELECT profile_id, recipient_name, final_amount FROM payroll_items WHERE period_id = $1`,
          [p15Res.rows[0].id]
        );
        for (const it of items15.rows) {
          const amt = parseFloat(it.final_amount || 0);
          if (it.profile_id) paid15ByProfile[it.profile_id] = amt;
          if (it.recipient_name) paid15ByName[it.recipient_name.trim().toLowerCase()] = amt;
        }
      }

      if (p1Res.rows.length > 0) {
        const items1 = await pool.query(
          `SELECT profile_id, recipient_name, mess_deduction FROM payroll_items WHERE period_id = $1`,
          [p1Res.rows[0].id]
        );
        for (const it of items1.rows) {
          const mAmt = parseFloat(it.mess_deduction || 0);
          if (it.profile_id) messByProfile[it.profile_id] = mAmt;
          if (it.recipient_name) messByName[it.recipient_name.trim().toLowerCase()] = mAmt;
        }
      }
    } catch (e) {
      console.warn('[Finance Audit] Failed to load Tgl 15 / Mess reference:', e.message);
    }

    // Generate date range
    const allDates = [];
    const dayNames = ['Minggu', 'Senin', 'Selasa', 'Rabu', 'Kamis', 'Jumat', 'Sabtu'];
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];
    let curr = new Date(startDate + 'T12:00:00');
    const end = new Date(endDate + 'T12:00:00');
    while (curr <= end) {
      const y = curr.getFullYear();
      const m = String(curr.getMonth() + 1).padStart(2, '0');
      const d = String(curr.getDate()).padStart(2, '0');
      allDates.push({
        dateStr: `${y}-${m}-${d}`,
        dayOfWeek: curr.getDay(),
        shortDate: `${dayNames[curr.getDay()]}, ${parseInt(d, 10)} ${monthNames[curr.getMonth()]}`
      });
      curr.setDate(curr.getDate() + 1);
    }

    const auditResults = [];

    for (const streamer of streamersRes.rows) {
      const sId = streamer.streamer_id;
      
      // Determine Base Salary & Hourly Rate (Default Full 1 Bulan = Rp 3.000.000)
      let baseSalary = 3000000;
      let hourlyRate = rules.hourlyRate || 30000;
      if (periodType === '15th') {
        baseSalary = parseFloat(streamer.salary_15 || rules.baseSalary15th || 1000000);
      } else if (periodType === '1st') {
        baseSalary = parseFloat(streamer.salary_1 || rules.baseSalaryMonthEnd || 2000000);
      } else {
        baseSalary = parseFloat(streamer.salary_15 || 1000000) + parseFloat(streamer.salary_1 || 2000000);
      }

      let totalRawLiveDuration = 0;
      let totalValidLiveHours = 0;
      let liveDaysCount = 0;
      let offDaysCount = 0;
      let excusedDaysCount = 0;
      let autoLateRecapCount = 0;
      let autoNoReportCount = 0;

      const dailyBreakdown = [];
      const under4hDates = [];

      for (const d of allDates) {
        const key = `${sId}_${d.dateStr}`;
        const rep = reportMap[key];
        const isSunday = d.dayOfWeek === 0;

        const isCompensated = rep?.status_izin === 'Kompensasi';
        const isExcused = (rep && (rep.status_izin === 'Izin' || rep.status_izin === 'Kompensasi')) || isSunday;
        const rawDuration = rep 
          ? (rep.reported_live_duration !== null && rep.reported_live_duration !== undefined 
              ? parseFloat(rep.reported_live_duration) 
              : parseFloat(rep.live_duration || 0))
          : 0;
        
        const targetHours = rules.maxDailyValidHours || 4.0;
        const allocatedIn = allocInMap[key] || [];
        const allocatedOut = allocOutMap[key] || [];
        const allocatedInHours = parseFloat(allocatedIn.reduce((s, a) => s + a.hours, 0).toFixed(2));
        const allocatedOutHours = parseFloat(allocatedOut.reduce((s, a) => s + a.hours, 0).toFixed(2));
        const excessHours = Math.max(0, parseFloat((rawDuration - targetHours).toFixed(2)));
        const excessRemaining = Math.max(0, parseFloat((excessHours - allocatedOutHours).toFixed(2)));

        // Capping: Max 4.0 hours per day (including any excess hours allocated from other days)
        const effectiveDuration = parseFloat((rawDuration + allocatedInHours).toFixed(2));
        const validHours = Math.min(targetHours, effectiveDuration);
        const shortageRemaining = isSunday ? 0 : Math.max(0, parseFloat((targetHours - validHours).toFixed(2)));
        const dayEarnings = Math.round(validHours * hourlyRate);

        totalRawLiveDuration += rawDuration;
        totalValidLiveHours += validHours;
        if (rawDuration > 0 || allocatedInHours > 0) liveDaysCount++;

        if (!isSunday && validHours < targetHours) {
          const dateFmt = formatShortDateIndo(d.dateStr);
          const durStr = validHours > 0 ? formatDurationIndo(validHours, true) : '0j';
          const izinStr = rep?.status_izin && rep.status_izin !== 'Normal' ? ` - ${rep.status_izin}` : '';
          under4hDates.push(`${dateFmt} (${durStr}${izinStr})`);
        }

        // Deadline calculation: H+1 at rules.recapDeadlineTime (default '08:00') WIB
        const [deadlineH, deadlineM] = (rules.recapDeadlineTime || '08:00').split(':').map(n => parseInt(n, 10) || 0);
        const parts = d.dateStr.split('-');
        const nextDayUtc = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10) + 1));
        const nextY = nextDayUtc.getUTCFullYear();
        const nextM = String(nextDayUtc.getUTCMonth() + 1).padStart(2, '0');
        const nextD = String(nextDayUtc.getUTCDate()).padStart(2, '0');
        const deadlineStr = `${nextY}-${nextM}-${nextD}T${String(deadlineH).padStart(2, '0')}:${String(deadlineM).padStart(2, '0')}:00+07:00`;
        const deadlineTime = new Date(deadlineStr);
        const now = new Date();

        let submittedTimeWib = null;
        let submittedTimeOnly = null;
        let isLateRecap = false;
        let lateMinutes = 0;
        let lateMinutesText = '';
        let isNoReport = false;

        if (rep?.created_at) {
          const subDate = new Date(rep.created_at);
          submittedTimeWib = subDate.toLocaleString('id-ID', {
            timeZone: 'Asia/Jakarta',
            day: 'numeric',
            month: 'short',
            hour: '2-digit',
            minute: '2-digit'
          }) + ' WIB';
          submittedTimeOnly = subDate.toLocaleString('id-ID', {
            timeZone: 'Asia/Jakarta',
            hour: '2-digit',
            minute: '2-digit'
          }) + ' WIB';

          if (rep.raw_message !== '[Manual Input]') {
            if (subDate > deadlineTime) {
              isLateRecap = true;
              lateMinutes = Math.round((subDate.getTime() - deadlineTime.getTime()) / 60000);
              const lateHours = Math.floor(lateMinutes / 60);
              const remMins = lateMinutes % 60;
              lateMinutesText = lateHours > 0 ? `${lateHours}j ${remMins}m` : `${remMins}m`;
              autoLateRecapCount++;
            }
          }
        } else if (!isSunday && !isExcused) {
          if (now > deadlineTime) {
            isNoReport = true;
            autoNoReportCount++;
          }
        }

        const dayItem = {
          dateStr: d.dateStr,
          shortDate: d.shortDate,
          dayOfWeek: d.dayOfWeek,
          isSunday,
          reportId: rep ? rep.id : null,
          hasReport: !!rep,
          kategori: rep ? rep.kategori : (isSunday ? 'Hari Libur (Minggu)' : 'Tidak Ada Laporan'),
          rawLiveDuration: rawDuration,
          liveDuration: validHours,
          allocatedIn,
          allocatedOut,
          allocatedInHours,
          allocatedOutHours,
          excessHours,
          excessRemaining,
          shortageRemaining,
          dayEarnings,
          submittedAt: rep?.created_at || null,
          submittedTimeWib,
          submittedTimeOnly,
          isLateRecap,
          lateMinutes,
          lateMinutesText,
          isNoReport,
          recapDeadlineWib: `${rules.recapDeadlineTime || '08:00'} WIB`,
          rawMessage: rep?.raw_message || null,
          statusIzin: rep?.status_izin || (isSunday ? 'Izin' : 'Normal'),
          catatanIzin: rep?.catatan_izin || (isSunday ? 'Libur Minggu' : ''),
          isExcused,
          isCompensated,
          shortageHours: 0,
          shortagePenalty: 0,
          noReportPenalty: 0,
          absentPenalty: 0,
          totalDayPenalty: 0,
          statusLabel: rawDuration > 0 
            ? (rawDuration > 4.0 ? `Live ${formatDurationIndo(rawDuration, true)} (Dihitung 4j)` : `Live ${formatDurationIndo(rawDuration, true)}`)
            : (isSunday ? 'Libur Minggu' : (isExcused ? 'Izin' : 'Tidak Live')),
          statusColor: rawDuration >= 4.0 ? 'green' : (rawDuration > 0 ? 'cyan' : (isSunday ? 'amber' : 'slate'))
        };

        if (dayItem.isExcused) {
          excusedDaysCount++;
        } else if (rep && rep.kategori === 'Non Streaming') {
          offDaysCount++;
        }

        dailyBreakdown.push(dayItem);
      }

      // Total earned from valid live hours (capped at baseSalary maximum)
      const earnedFromHours = Math.min(baseSalary, Math.round(totalValidLiveHours * hourlyRate));
      const totalEarnedSalary = Math.round(earnedFromHours / 1000) * 1000;

      // Potongan hanya dieksekusi di akhir bulan (Termin 2 / Full)
      const isMonthEndOrFull = periodType === '1st' || periodType === 'full';
      const adj = adjMap[sId] || { signal_cut_count: 0, signal_cut_amount: 0, custom_bonus: 0, custom_deduction: 0, notes: '' };
      const signalCutCount = parseInt(adj.signal_cut_count || 0, 10);
      const rawSignalCutAmount = parseFloat(adj.signal_cut_amount !== undefined && adj.signal_cut_amount !== null ? adj.signal_cut_amount : (signalCutCount * (rules.signalCutPenaltyPerEvent || 30000)));

      // Denda Telat Rekap
      const lateRecapRate = rules.lateRecapPenaltyPerEvent !== undefined ? parseFloat(rules.lateRecapPenaltyPerEvent) : 20000;
      const lateRecapCount = adj.late_recap_count !== undefined && adj.late_recap_count !== null 
        ? parseInt(adj.late_recap_count, 10) 
        : autoLateRecapCount;
      const rawLateRecapAmount = parseFloat(
        adj.late_recap_amount !== undefined && adj.late_recap_amount !== null 
          ? adj.late_recap_amount 
          : (lateRecapCount * lateRecapRate)
      );
      const lateRecapAmount = isMonthEndOrFull ? rawLateRecapAmount : 0;

      const rawCustomDeduction = Math.round(parseFloat(adj.custom_deduction || 0) / 1000) * 1000;
      const customBonus = Math.round(parseFloat(adj.custom_bonus || 0) / 1000) * 1000;

      // Termin 1 (Tgl 15) tidak terkena potongan. Termin 2 (Akhir Bulan) memotong potongan sinyal/telat rekap/kasbon.
      const signalCutAmount = isMonthEndOrFull ? rawSignalCutAmount : 0;
      const customDeduction = isMonthEndOrFull ? rawCustomDeduction : 0;
      const totalPenalties = signalCutAmount + lateRecapAmount + customDeduction;
      const netSalary = Math.max(0, totalEarnedSalary + customBonus - totalPenalties);

      const sNameKey = streamer.nama.trim().toLowerCase();
      const paidTgl15 =
        streamer.profile_id && paid15ByProfile[streamer.profile_id] !== undefined
          ? paid15ByProfile[streamer.profile_id]
          : paid15ByName[sNameKey] !== undefined
          ? paid15ByName[sNameKey]
          : 0;
      const messDeduction =
        streamer.profile_id && messByProfile[streamer.profile_id] !== undefined
          ? messByProfile[streamer.profile_id]
          : messByName[sNameKey] !== undefined
          ? messByName[sNameKey]
          : parseFloat(streamer.default_mess_deduction || 0);
      const remainingTransferAmount = Math.max(0, netSalary - paidTgl15 - messDeduction);

      auditResults.push({
        streamerId: sId,
        nama: streamer.nama,
        platform: streamer.platform,
        profileId: streamer.profile_id,
        bankName: streamer.bank_name || 'BCA',
        bankAccountNumber: streamer.bank_account_number || '-',
        bankAccountHolder: streamer.bank_account_holder || streamer.nama,
        baseSalary,
        hourlyRate,
        totalRawLiveDuration: parseFloat(totalRawLiveDuration.toFixed(2)),
        totalLiveDuration: parseFloat(totalValidLiveHours.toFixed(2)),
        totalEarnedSalary,
        liveDaysCount,
        under4hCount: under4hDates.length,
        under4hDates,
        totalShortageHours: 0,
        shortagePenalty: 0,
        noReportDaysCount: autoNoReportCount,
        noReportPenalty: 0,
        absentDaysCount: 0,
        absentPenalty: 0,
        offDaysCount,
        excusedDaysCount,
        autoLateRecapCount,
        lateRecapCount,
        lateRecapAmount,
        lateRecapRate,
        signalCutCount,
        signalCutAmount,
        customBonus,
        customDeduction,
        notes: adj.notes || '',
        isVerified: !!adj.is_verified,
        compensationNotes: dailyBreakdown
          .filter((d) => d.isCompensated)
          .map((d) => ({
            date: d.shortDate,
            dateStr: d.dateStr,
            note: d.catatanIzin || 'Hutang Kompensasi Jam'
          })),
        totalPenalties,
        netSalary,
        paidTgl15,
        messDeduction,
        remainingTransferAmount,
        dailyBreakdown
      });
    }

    res.json({
      periodKey: pKey,
      periodType,
      startDate,
      endDate,
      totalStreamers: auditResults.length,
      auditResults
    });
  } catch (err) {
    console.error('[Finance getPenaltyAudit] Error:', err);
    res.status(500).json({ message: 'Gagal melakukan audit denda & gaji streamer' });
  }
};

export const saveSalaryAdjustment = async (req, res) => {
  try {
    const { streamerId, periodKey, signalCutCount, lateRecapCount, customBonus, customDeduction, notes } = req.body;

    if (!streamerId || !periodKey) {
      return res.status(400).json({ message: 'streamerId dan periodKey wajib diisi' });
    }

    let signalRate = DEFAULT_FINANCE_RULES.signalCutPenaltyPerEvent;
    let lateRecapRate = DEFAULT_FINANCE_RULES.lateRecapPenaltyPerEvent || 20000;
    try {
      const rulesRes = await pool.query("SELECT value FROM config WHERE key = 'finance_rules'");
      if (rulesRes.rows.length > 0 && rulesRes.rows[0].value) {
        const parsed = JSON.parse(rulesRes.rows[0].value);
        if (parsed.signalCutPenaltyPerEvent !== undefined) {
          signalRate = parseFloat(parsed.signalCutPenaltyPerEvent);
        }
        if (parsed.lateRecapPenaltyPerEvent !== undefined) {
          lateRecapRate = parseFloat(parsed.lateRecapPenaltyPerEvent);
        }
      }
    } catch (e) {}

    const count = parseInt(signalCutCount || 0, 10);
    const cutAmount = count * signalRate;
    const lateCount = lateRecapCount !== undefined && lateRecapCount !== null ? parseInt(lateRecapCount, 10) : null;
    const lateAmount = lateCount !== null ? lateCount * lateRecapRate : null;
    const bonus = parseFloat(customBonus || 0);
    const deduction = parseFloat(customDeduction || 0);

    const upsertRes = await pool.query(`
      INSERT INTO streamer_salary_adjustments (
        streamer_id, period_key, signal_cut_count, signal_cut_amount,
        late_recap_count, late_recap_amount,
        custom_bonus, custom_deduction, notes, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
      ON CONFLICT (streamer_id, period_key) DO UPDATE SET
        signal_cut_count = EXCLUDED.signal_cut_count,
        signal_cut_amount = EXCLUDED.signal_cut_amount,
        late_recap_count = COALESCE(EXCLUDED.late_recap_count, streamer_salary_adjustments.late_recap_count),
        late_recap_amount = COALESCE(EXCLUDED.late_recap_amount, streamer_salary_adjustments.late_recap_amount),
        custom_bonus = EXCLUDED.custom_bonus,
        custom_deduction = EXCLUDED.custom_deduction,
        notes = EXCLUDED.notes,
        updated_at = NOW()
      RETURNING *
    `, [streamerId, periodKey, count, cutAmount, lateCount, lateAmount, bonus, deduction, notes || '']);

    res.json({ success: true, adjustment: upsertRes.rows[0] });
  } catch (err) {
    console.error('[Finance saveSalaryAdjustment] Error:', err);
    res.status(500).json({ message: 'Gagal menyimpan penyesuaian potongan sinyal' });
  }
};

export const toggleDailyExcusedStatus = async (req, res) => {
  try {
    const { streamerId, tanggal, isExcused, statusIzin, catatan } = req.body;

    if (!streamerId || !tanggal) {
      return res.status(400).json({ message: 'streamerId dan tanggal wajib diisi' });
    }

    const targetStatus = statusIzin || (isExcused ? 'Izin' : 'Normal');
    const noteText = catatan || (targetStatus === 'Kompensasi' ? 'Hutang Kompensasi Jam' : targetStatus === 'Izin' ? 'Dispensasi Izin WA' : '');

    // Check if report exists
    const checkRes = await pool.query(`
      SELECT id FROM daily_reports 
      WHERE streamer_id = $1 AND tanggal = $2
    `, [streamerId, tanggal]);

    if (checkRes.rows.length > 0) {
      await pool.query(`
        UPDATE daily_reports
        SET status_izin = $1, catatan_izin = $2
        WHERE streamer_id = $3 AND tanggal = $4
      `, [targetStatus, noteText, streamerId, tanggal]);
    } else {
      // Insert a placeholder report with kategori Non Streaming / Izin
      await pool.query(`
        INSERT INTO daily_reports (
          streamer_id, tanggal, kategori, status_izin, catatan_izin,
          tiktok_upload, youtube_upload, instagram_upload, facebook_upload,
          live_duration, chat_count, registration_count, ftd_count
        ) VALUES ($1, $2, 'Non Streaming', $3, $4, 0, 0, 0, 0, 0, 0, 0, 0)
        ON CONFLICT (streamer_id, tanggal) DO UPDATE SET
          status_izin = EXCLUDED.status_izin,
          catatan_izin = EXCLUDED.catatan_izin
      `, [streamerId, tanggal, targetStatus, noteText]);
    }

    res.json({
      success: true,
      message: `Status izin tgl ${tanggal} berhasil diubah ke ${targetStatus}`,
      status_izin: targetStatus,
      catatan_izin: noteText
    });
  } catch (err) {
    console.error('[Finance toggleDailyExcusedStatus] Error:', err);
    res.status(500).json({ message: 'Gagal mengubah status izin' });
  }
};

export const updateDailyLiveDuration = async (req, res) => {
  try {
    const { streamerId, tanggal, liveDuration } = req.body;

    if (!streamerId || !tanggal || liveDuration === undefined || liveDuration === null) {
      return res.status(400).json({ message: 'streamerId, tanggal, dan liveDuration wajib diisi' });
    }

    const duration = parseFloat(liveDuration) || 0.0;

    // Check if daily_reports exists for this date and streamer
    const checkRes = await pool.query(`
      SELECT id FROM daily_reports 
      WHERE streamer_id = $1 AND tanggal = $2
    `, [streamerId, tanggal]);

    if (checkRes.rows.length > 0) {
      await pool.query(`
        UPDATE daily_reports
        SET live_duration = $1,
            reported_live_duration = $1,
            kategori = 'Streaming'
        WHERE streamer_id = $2 AND tanggal = $3
      `, [duration, streamerId, tanggal]);
    } else {
      await pool.query(`
        INSERT INTO daily_reports (
          streamer_id, tanggal, kategori, live_duration, reported_live_duration,
          tiktok_upload, youtube_upload, instagram_upload, facebook_upload,
          chat_count, registration_count, ftd_count, raw_message
        ) VALUES ($1, $2, 'Streaming', $3, $3, 0, 0, 0, 0, 0, 0, 0, '[Manual Input]')
        ON CONFLICT (streamer_id, tanggal) DO UPDATE SET
          live_duration = EXCLUDED.live_duration,
          reported_live_duration = EXCLUDED.reported_live_duration,
          kategori = EXCLUDED.kategori
      `, [streamerId, tanggal, duration]);
    }

    res.json({
      success: true,
      message: `Durasi live tgl ${tanggal} berhasil diubah menjadi ${formatDurationIndo(duration)}`,
      live_duration: duration
    });
  } catch (err) {
    console.error('[Finance updateDailyLiveDuration] Error:', err);
    res.status(500).json({ message: 'Gagal mengubah durasi live' });
  }
};

export const toggleStreamerVerification = async (req, res) => {
  try {
    const { streamerId, periodKey, isVerified } = req.body;

    if (!streamerId || !periodKey) {
      return res.status(400).json({ message: 'streamerId dan periodKey wajib diisi' });
    }

    const verified = Boolean(isVerified);

    const upsertRes = await pool.query(`
      INSERT INTO streamer_salary_adjustments (
        streamer_id, period_key, is_verified, updated_at
      ) VALUES ($1, $2, $3, NOW())
      ON CONFLICT (streamer_id, period_key) DO UPDATE SET
        is_verified = EXCLUDED.is_verified,
        updated_at = NOW()
      RETURNING *
    `, [streamerId, periodKey, verified]);

    res.json({
      success: true,
      message: `Status verifikasi streamer berhasil diubah menjadi ${verified ? 'Sudah Diperiksa' : 'Belum Diperiksa'}`,
      is_verified: verified
    });
  } catch (err) {
    console.error('[Finance toggleStreamerVerification] Error:', err);
    res.status(500).json({ message: 'Gagal mengubah status verifikasi streamer' });
  }
};

export const allocateExcessHours = async (req, res) => {
  try {
    await ensureAllocationsTable(pool);
    const { streamerId, sourceDate, targetDate, hours, notes } = req.body;

    if (!streamerId || !sourceDate || !targetDate || !hours) {
      return res.status(400).json({ message: 'streamerId, sourceDate, targetDate, dan hours wajib diisi' });
    }
    if (sourceDate === targetDate) {
      return res.status(400).json({ message: 'Tanggal sumber dan tanggal tujuan tidak boleh sama' });
    }

    const reqHours = parseFloat(parseFloat(hours).toFixed(2));
    if (isNaN(reqHours) || reqHours <= 0) {
      return res.status(400).json({ message: 'Jumlah jam alokasi harus lebih dari 0' });
    }

    // Fetch max daily valid hours rule
    let maxDaily = DEFAULT_FINANCE_RULES.maxDailyValidHours || 4.0;
    try {
      const rulesRes = await pool.query("SELECT value FROM config WHERE key = 'finance_rules'");
      if (rulesRes.rows.length > 0 && rulesRes.rows[0].value) {
        const parsed = JSON.parse(rulesRes.rows[0].value);
        if (parsed.maxDailyValidHours) maxDaily = parseFloat(parsed.maxDailyValidHours);
      }
    } catch (e) {}

    // Validate remaining excess on sourceDate
    const [srcRepRes, srcOutRes, tgtRepRes, tgtInRes] = await Promise.all([
      pool.query(
        `SELECT reported_live_duration, live_duration FROM daily_reports WHERE streamer_id = $1 AND tanggal = $2::date`,
        [streamerId, sourceDate]
      ),
      pool.query(
        `SELECT COALESCE(SUM(hours), 0)::numeric AS used FROM live_hour_allocations WHERE streamer_id = $1 AND source_date = $2::date`,
        [streamerId, sourceDate]
      ),
      pool.query(
        `SELECT reported_live_duration, live_duration FROM daily_reports WHERE streamer_id = $1 AND tanggal = $2::date`,
        [streamerId, targetDate]
      ),
      pool.query(
        `SELECT COALESCE(SUM(hours), 0)::numeric AS received FROM live_hour_allocations WHERE streamer_id = $1 AND target_date = $2::date`,
        [streamerId, targetDate]
      ),
    ]);

    const srcRow = srcRepRes.rows[0];
    const srcRaw = srcRow
      ? (srcRow.reported_live_duration !== null && srcRow.reported_live_duration !== undefined
          ? parseFloat(srcRow.reported_live_duration)
          : parseFloat(srcRow.live_duration || 0))
      : 0;
    const srcUsed = parseFloat(srcOutRes.rows[0]?.used || 0);
    const srcAvailable = Math.max(0, parseFloat((Math.max(0, srcRaw - maxDaily) - srcUsed).toFixed(2)));

    if (reqHours > srcAvailable + 0.01) {
      return res.status(400).json({
        message: `Kelebihan jam tersisa di tgl ${formatShortDateIndo(sourceDate)} hanya ${formatDurationIndo(srcAvailable, true)}.`
      });
    }

    const tgtRow = tgtRepRes.rows[0];
    const tgtRaw = tgtRow
      ? (tgtRow.reported_live_duration !== null && tgtRow.reported_live_duration !== undefined
          ? parseFloat(tgtRow.reported_live_duration)
          : parseFloat(tgtRow.live_duration || 0))
      : 0;
    const tgtReceived = parseFloat(tgtInRes.rows[0]?.received || 0);
    const tgtNeeded = Math.max(0, parseFloat((maxDaily - (tgtRaw + tgtReceived)).toFixed(2)));

    if (reqHours > tgtNeeded + 0.01) {
      return res.status(400).json({
        message: `Tgl ${formatShortDateIndo(targetDate)} hanya membutuhkan maksimal ${formatDurationIndo(tgtNeeded, true)} lagi untuk mencapai ${maxDaily} jam.`
      });
    }

    const finalHours = Math.min(reqHours, srcAvailable, tgtNeeded);
    const insertRes = await pool.query(`
      INSERT INTO live_hour_allocations (streamer_id, source_date, target_date, hours, notes)
      VALUES ($1, $2::date, $3::date, $4, $5)
      RETURNING *
    `, [streamerId, sourceDate, targetDate, finalHours, notes || '']);

    res.status(201).json({
      success: true,
      message: `Berhasil mengalokasikan ${formatDurationIndo(finalHours, true)} dari ${formatShortDateIndo(sourceDate)} ke ${formatShortDateIndo(targetDate)}`,
      allocation: insertRes.rows[0]
    });
  } catch (err) {
    console.error('[Finance allocateExcessHours] Error:', err);
    res.status(500).json({ message: 'Gagal mengalokasikan kelebihan jam live' });
  }
};

export const deleteHourAllocation = async (req, res) => {
  try {
    await ensureAllocationsTable(pool);
    const { id } = req.params;
    const delRes = await pool.query(
      `DELETE FROM live_hour_allocations WHERE id = $1 RETURNING *`,
      [id]
    );
    if (delRes.rows.length === 0) {
      return res.status(404).json({ message: 'Data alokasi tidak ditemukan' });
    }
    res.json({ success: true, message: 'Alokasi jam berhasil dibatalkan' });
  } catch (err) {
    console.error('[Finance deleteHourAllocation] Error:', err);
    res.status(500).json({ message: 'Gagal membatalkan alokasi jam' });
  }
};

export const autoAllocateExcessHours = async (req, res) => {
  const client = await pool.connect();
  try {
    await ensureAllocationsTable(client);
    const { streamerId, startDate, endDate } = req.body;
    if (!streamerId || !startDate || !endDate) {
      return res.status(400).json({ message: 'streamerId, startDate, dan endDate wajib diisi' });
    }

    let maxDaily = DEFAULT_FINANCE_RULES.maxDailyValidHours || 4.0;
    try {
      const rulesRes = await client.query("SELECT value FROM config WHERE key = 'finance_rules'");
      if (rulesRes.rows.length > 0 && rulesRes.rows[0].value) {
        const parsed = JSON.parse(rulesRes.rows[0].value);
        if (parsed.maxDailyValidHours) maxDaily = parseFloat(parsed.maxDailyValidHours);
      }
    } catch (e) {}

    const [reportsRes, allocRes] = await Promise.all([
      client.query(`
        SELECT TO_CHAR(tanggal, 'YYYY-MM-DD') AS tanggal, reported_live_duration, live_duration
        FROM daily_reports
        WHERE streamer_id = $1 AND tanggal >= $2::date AND tanggal <= $3::date
      `, [streamerId, startDate, endDate]),
      client.query(`
        SELECT TO_CHAR(source_date, 'YYYY-MM-DD') AS source_date, TO_CHAR(target_date, 'YYYY-MM-DD') AS target_date, hours
        FROM live_hour_allocations
        WHERE streamer_id = $1
          AND ((source_date >= $2::date AND source_date <= $3::date)
            OR (target_date >= $2::date AND target_date <= $3::date))
      `, [streamerId, startDate, endDate]),
    ]);

    const repMap = {};
    for (const r of reportsRes.rows) {
      repMap[r.tanggal] = r.reported_live_duration !== null && r.reported_live_duration !== undefined
        ? parseFloat(r.reported_live_duration)
        : parseFloat(r.live_duration || 0);
    }

    const usedOut = {};
    const recvIn = {};
    for (const a of allocRes.rows) {
      usedOut[a.source_date] = (usedOut[a.source_date] || 0) + parseFloat(a.hours || 0);
      recvIn[a.target_date] = (recvIn[a.target_date] || 0) + parseFloat(a.hours || 0);
    }

    // Build excess pool (sources) and shortage list (targets, non-Sunday only)
    const sources = [];
    const targets = [];
    let curr = new Date(startDate + 'T12:00:00');
    const end = new Date(endDate + 'T12:00:00');
    while (curr <= end) {
      const y = curr.getFullYear();
      const m = String(curr.getMonth() + 1).padStart(2, '0');
      const d = String(curr.getDate()).padStart(2, '0');
      const dateStr = `${y}-${m}-${d}`;
      const isSunday = curr.getDay() === 0;
      const raw = repMap[dateStr] || 0;

      const excessAvail = parseFloat((Math.max(0, raw - maxDaily) - (usedOut[dateStr] || 0)).toFixed(2));
      if (excessAvail > 0) {
        sources.push({ dateStr, remaining: excessAvail });
      }

      if (!isSunday) {
        const eff = raw + (recvIn[dateStr] || 0);
        const need = parseFloat(Math.max(0, maxDaily - eff).toFixed(2));
        if (need > 0) {
          targets.push({ dateStr, need });
        }
      }
      curr.setDate(curr.getDate() + 1);
    }

    if (sources.length === 0) {
      return res.json({ success: true, createdCount: 0, message: 'Tidak ada sisa kelebihan jam (>4j) untuk dialokasikan.' });
    }
    if (targets.length === 0) {
      return res.json({ success: true, createdCount: 0, message: 'Semua hari kerja sudah memenuhi 4 jam.' });
    }

    await client.query('BEGIN');
    let createdCount = 0;
    let totalAllocated = 0;

    for (const tgt of targets) {
      for (const src of sources) {
        if (tgt.need <= 0) break;
        if (src.remaining <= 0 || src.dateStr === tgt.dateStr) continue;
        const take = parseFloat(Math.min(src.remaining, tgt.need).toFixed(2));
        if (take <= 0) continue;

        await client.query(`
          INSERT INTO live_hour_allocations (streamer_id, source_date, target_date, hours, notes)
          VALUES ($1, $2::date, $3::date, $4, 'Auto-alokasi kelebihan jam')
        `, [streamerId, src.dateStr, tgt.dateStr, take]);

        src.remaining = parseFloat((src.remaining - take).toFixed(2));
        tgt.need = parseFloat((tgt.need - take).toFixed(2));
        createdCount++;
        totalAllocated = parseFloat((totalAllocated + take).toFixed(2));
      }
    }

    await client.query('COMMIT');

    res.json({
      success: true,
      createdCount,
      totalAllocated,
      message: `Berhasil auto-alokasi ${formatDurationIndo(totalAllocated, true)} (${createdCount} alokasi tercatat).`
    });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[Finance autoAllocateExcessHours] Error:', err);
    res.status(500).json({ message: 'Gagal melakukan auto-alokasi kelebihan jam' });
  } finally {
    client.release();
  }
};



