import 'dotenv/config';
import pool from '../config/db.js';

export const ensureRecurringExpensesSchema = async () => {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS recurring_expense_templates (
      id SERIAL PRIMARY KEY,
      nama VARCHAR(150) NOT NULL,
      kategori VARCHAR(100) NOT NULL DEFAULT 'Operasional',
      default_nominal NUMERIC(15, 2) NOT NULL DEFAULT 0,
      due_day INTEGER DEFAULT NULL,
      is_active BOOLEAN NOT NULL DEFAULT true,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );
  `);

  await pool.query(`
    ALTER TABLE cash_transactions
    ADD COLUMN IF NOT EXISTS recurring_template_id INTEGER
    REFERENCES recurring_expense_templates(id) ON DELETE SET NULL;
  `);

  // Seed default mandatory monthly expenses only if table is completely empty
  const { rows } = await pool.query(`SELECT COUNT(*)::int AS cnt FROM recurring_expense_templates`);
  if (rows[0].cnt === 0) {
    await pool.query(`
      INSERT INTO recurring_expense_templates (nama, kategori, default_nominal, due_day, sort_order)
      VALUES
        ('Biaya Listrik', 'Operasional', 0, 5, 1),
        ('Biaya WiFi / Internet', 'Operasional', 0, 10, 2),
        ('Air & Kebersihan', 'Operasional', 0, 10, 3),
        ('Sewa Kantor / Mess', 'Operasional', 0, 1, 4);
    `);
    console.log('[Migration] Seeded 4 default recurring_expense_templates.');
  }
};

// Allow standalone execution
if (process.argv[1] && process.argv[1].endsWith('migrate_recurring_expenses.js')) {
  ensureRecurringExpensesSchema()
    .then(() => {
      console.log('[Migration] recurring_expense_templates & cash_transactions.recurring_template_id ready.');
      return pool.end();
    })
    .catch((err) => {
      console.error('[Migration] Error:', err);
      process.exit(1);
    });
}
