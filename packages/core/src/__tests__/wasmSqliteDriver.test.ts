import { describe, expect, it } from 'vitest';
import { SCHEMA_USER_VERSION, SQLITE_V2_DDL } from '../index';
import { createWasmSqliteDriverFactory } from '../wasm';

describe('M3a: WasmSqliteDriver (@sqlite.org/sqlite-wasm)', () => {
  it('runs full SQLITE_V2_DDL, FTS5, views, guard triggers, serialize, and resizeable deserialize', async () => {
    const factory = await createWasmSqliteDriverFactory();
    const db = factory();
    try {
      db.exec(SQLITE_V2_DDL);
      const ver = db.queryOne<{ user_version: number }>('PRAGMA user_version');
      expect(Number(ver?.user_version)).toBe(SCHEMA_USER_VERSION);

      const now = '2026-06-01T00:00:00Z';
      db.run(
        `INSERT INTO persons (id, display_name, relationship, tax_qualification_state, created_at) VALUES (?, ?, 'self', 'qualified', ?)`,
        ['p1', 'Alice', now],
      );
      db.run(
        `INSERT INTO hsa_accounts (id, owner_person_id, custodian_name, opened_date, effective_established_date, created_at) VALUES (?, 'p1', 'Fidelity', '2025-01-01', '2025-01-01', ?)`,
        ['h1', now],
      );
      db.run(
        `INSERT INTO expenses (
           id, person_id, plan_year, service_start_date, service_end_date, expense_incurred_date,
           payee_or_provider, expense_kind, category, description, base_obligation_cents, hsa_eligibility, created_at, updated_at
         ) VALUES ('e1', 'p1', 2026, '2026-04-01', '2026-04-01', '2026-04-01', 'Valley Clinic', 'medical_claim', 'doctor_clinic', 'Annual exam', 12000, 'eligible', ?, ?)`,
        [now, now],
      );
      db.run(
        `INSERT INTO payment_transactions (id, payment_date, payee, total_paid_cents, import_source, created_at) VALUES ('pay1', '2026-04-02', 'Valley Clinic', 12000, 'manual', ?)`,
        [now],
      );
      db.run(
        `INSERT INTO payment_allocations (id, payment_id, expense_id, allocation_type, allocated_cents, created_at) VALUES ('al1', 'pay1', 'e1', 'payment', 12000, ?)`,
        [now],
      );
      db.run(
        `INSERT INTO fts_ledger (entity_type, entity_id, title, party, codes, body) VALUES ('expense', 'e1', 'Annual exam', 'Valley Clinic', '99213', 'Wellness')`,
      );

      // Verify derived view
      const sub = db.queryOne<{ available_to_reimburse_cents: number }>(
        'SELECT available_to_reimburse_cents FROM v_expense_substantiation WHERE expense_id = ?',
        ['e1'],
      );
      expect(Number(sub?.available_to_reimburse_cents)).toBe(12000);

      // Verify FTS5
      const fts = db.queryAll<{ entity_id: string }>(
        `SELECT entity_id FROM fts_ledger WHERE fts_ledger MATCH 'Valley'`,
      );
      expect(fts.map((r) => r.entity_id)).toEqual(['e1']);

      // Verify pure-guard trigger aborts invalid allocation
      expect(() =>
        db.run(
          `INSERT INTO payment_allocations (id, payment_id, expense_id, allocation_type, allocated_cents, created_at) VALUES ('al_bad', 'pay1', 'e1', 'payment', 1, ?)`,
          [now],
        ),
      ).toThrow(/ALLOCATION_EXCEEDS_PAYMENT_TOTAL/);

      const exported = db.serialize();
      expect(exported.byteLength).toBeGreaterThan(4096);

      // Deserialize into a fresh instance and insert 300 rows to verify SQLITE_DESERIALIZE_RESIZEABLE
      const db2 = factory(exported);
      try {
        db2.exec('BEGIN');
        for (let i = 0; i < 300; i++) {
          db2.run(
            `INSERT INTO persons (id, display_name, relationship, tax_qualification_state, created_at) VALUES (?, ?, 'dependent', 'qualified', ?)`,
            [`dep_${i}`, `Member ${i} `.repeat(20), now],
          );
        }
        db2.exec('COMMIT');

        const count = db2.queryOne<{ c: number }>('SELECT COUNT(*) AS c FROM persons');
        expect(Number(count?.c)).toBe(301);
        const reExported = db2.serialize();
        expect(reExported.byteLength).toBeGreaterThan(exported.byteLength);
      } finally {
        db2.close();
      }
    } finally {
      db.close();
    }
  });
});
