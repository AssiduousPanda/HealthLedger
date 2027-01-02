import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import { NodeSqliteDriver } from '../node';
import {
  attachDocumentProof,
  attachVaultWorkerRuntime,
  bootstrapHouseholdLedger,
  buildIrsAuditZipV2,
  computeHistoricalYearBaselinesV2,
  confirmDocumentAmount,
  type ExternalTrustStateV2,
  type ExternalTrustStore,
  type ForkResolutionIntentV2,
  getLedgerSubstantiationView,
  ingestEobExpense,
  type InsurancePlanV2,
  listTailCommandSummaries,
  mergeDuplicatePersons,
  type MessageEndpoint,
  parsePlanCopayRulesCents,
  planHsaReimbursement,
  recordPayment,
  serializePlanCopayRulesCents,
  simulatePlanAnnualCostV2,
  toArrayBuffer,
  utf8ToBytes,
  VaultEngine,
  type VaultStorageAdapter,
  type VaultWorkerRequest,
  type VaultWorkerResponse,
} from '../index';

function createMemoryStorage(): VaultStorageAdapter {
  const files = new Map<string, Uint8Array<ArrayBuffer>>();
  return {
    async readFile(relPath) {
      const f = files.get(relPath);
      return f ? toArrayBuffer(new Uint8Array(f)) : null;
    },
    async writeFileAtomic(relPath, bytes) {
      files.set(relPath, toArrayBuffer(new Uint8Array(bytes)));
    },
    async moveFile(fromRel, toRel) {
      const f = files.get(fromRel);
      if (f) {
        files.set(toRel, f);
        files.delete(fromRel);
      }
    },
    async deleteFile(relPath) {
      files.delete(relPath);
    },
    async listFiles(prefix = '') {
      const keys = [...files.keys()].sort();
      return prefix ? keys.filter((k) => k.startsWith(prefix)) : keys;
    },
    async exists(relPath) {
      return files.has(relPath);
    },
  };
}

function createMemoryTrustStore(): ExternalTrustStore {
  const trust = new Map<string, ExternalTrustStateV2>();
  const intents = new Map<string, ForkResolutionIntentV2>();
  return {
    async readTrustState(hh) {
      return trust.get(hh) ?? null;
    },
    async writeTrustState(st) {
      trust.set(st.householdId, st);
    },
    async readForkIntent(hh) {
      return intents.get(hh) ?? null;
    },
    async writeForkIntent(intent) {
      intents.set(intent.householdId, intent);
    },
    async clearForkIntent(hh) {
      intents.delete(hh);
    },
  };
}

function createInProcessEndpointPair(): { host: MessageEndpoint; worker: MessageEndpoint } {
  const hostListeners = new Set<(e: { data: unknown }) => void>();
  const workerListeners = new Set<(e: { data: unknown }) => void>();
  const host: MessageEndpoint = {
    postMessage(msg) {
      for (const l of workerListeners) l({ data: msg });
    },
    addEventListener(_t, l) {
      hostListeners.add(l);
    },
    removeEventListener(_t, l) {
      hostListeners.delete(l);
    },
  };
  const worker: MessageEndpoint = {
    postMessage(msg) {
      for (const l of hostListeners) l({ data: msg });
    },
    addEventListener(_t, l) {
      workerListeners.add(l);
    },
    removeEventListener(_t, l) {
      workerListeners.delete(l);
    },
  };
  return { host, worker };
}

const createNodeSqliteDriver = (bytes?: Uint8Array) => new NodeSqliteDriver(bytes);
const FAST_ARGON2 = { memoryKiB: 1024, iterations: 1, parallelism: 1 };

describe('M3b core features', () => {
  it('merges duplicate persons atomically, preserves aliases, handles tax rel collisions, and supports >100-row chunked merge', async () => {
    const storage = createMemoryStorage();
    const trustStore = createMemoryTrustStore();
    const { engine } = await VaultEngine.createNew({
      storage,
      trustStore,
      sqliteFactory: createNodeSqliteDriver,
      deviceId: 'test-win',
      householdName: 'Test HH',
      passphrase: 'strong-passphrase-123',
      argon2: FAST_ARGON2,
    });

    try {
      await bootstrapHouseholdLedger(engine, {
        personId: 'p_keep',
        displayName: 'Alex Smith',
        hsaAccountId: 'hsa_1',
        custodianName: 'Fidelity',
        hsaOpenedDate: '2024-01-01',
      });

      // Add 2 duplicate 'self' members + HSA account + tax relationship collisions
      await engine.commitCommand({
        commandType: 'SeedDuplicates',
        writeSet: [
          {
            op: 'insert',
            table: 'persons',
            pk: { id: 'p_dup1' },
            after: {
              id: 'p_dup1',
              display_name: 'A. Smith',
              relationship: 'self',
              tax_qualification_state: 'qualified',
              aliases_json: JSON.stringify(['Alex S.']),
              created_at: '2025-01-01T00:00:00Z',
            },
          },
          {
            op: 'insert',
            table: 'persons',
            pk: { id: 'p_dup2' },
            after: {
              id: 'p_dup2',
              display_name: 'ALEX SMITH JR',
              relationship: 'self',
              tax_qualification_state: 'qualified',
              aliases_json: JSON.stringify([]),
              created_at: '2025-01-01T00:00:00Z',
            },
          },
          {
            op: 'insert',
            table: 'hsa_accounts',
            pk: { id: 'hsa_dup1' },
            after: {
              id: 'hsa_dup1',
              owner_person_id: 'p_dup1',
              custodian_name: 'Lively',
              opened_date: '2023-01-01',
              effective_established_date: '2023-01-01',
              created_at: '2025-01-01T00:00:00Z',
            },
          },
          // Self-referencing after merge -> should be deleted
          {
            op: 'insert',
            table: 'person_tax_relationships',
            pk: { id: 'ptr_self' },
            after: {
              id: 'ptr_self',
              owner_person_id: 'p_keep',
              patient_person_id: 'p_dup1',
              tax_year: 2025,
              is_qualifying_individual: 1,
            },
          },
          // Colliding with existing (p_keep, p_dup2, 2025) -> should deduplicate cleanly
          {
            op: 'insert',
            table: 'person_tax_relationships',
            pk: { id: 'ptr_existing' },
            after: {
              id: 'ptr_existing',
              owner_person_id: 'p_keep',
              patient_person_id: 'p_dup2',
              tax_year: 2025,
              is_qualifying_individual: 1,
            },
          },
          {
            op: 'insert',
            table: 'person_tax_relationships',
            pk: { id: 'ptr_dup' },
            after: {
              id: 'ptr_dup',
              owner_person_id: 'p_dup1',
              patient_person_id: 'p_dup2',
              tax_year: 2025,
              is_qualifying_individual: 1,
            },
          },
        ],
      });

      await ingestEobExpense(engine, {
        expenseId: 'e_dup1',
        personId: 'p_dup1',
        provider: 'Clinic A',
        description: 'Visit',
        serviceDate: '2025-03-01',
        planYear: 2025,
        billedCents: 20000,
        allowedCents: 12000,
        patientRespCents: 5000,
      });

      const beforeView = getLedgerSubstantiationView(engine);
      const merge1 = await mergeDuplicatePersons(engine, {
        sourcePersonId: 'p_dup1',
        targetPersonId: 'p_keep',
      });
      expect(merge1.mergedAliases).toEqual(['A. Smith', 'Alex S.']);
      expect(merge1.rePointedCount).toBeGreaterThanOrEqual(2);

      // Verify undo reverses single-chunk merge cleanly
      const tail = listTailCommandSummaries(engine, 5);
      expect(tail[0].commandType).toBe('MergeDuplicatePersons');
      await engine.undoCommand(tail[0].commandId);
      const restoredDup1 = engine.db.queryOne<{ deleted_at: string | null }>(
        'SELECT deleted_at FROM persons WHERE id = ?',
        ['p_dup1'],
      );
      expect(restoredDup1?.deleted_at).toBeNull();

      // Re-run merge1 forward
      await mergeDuplicatePersons(engine, { sourcePersonId: 'p_dup1', targetPersonId: 'p_keep' });
      const afterView = getLedgerSubstantiationView(engine);
      expect(afterView).toEqual(beforeView);

      // Seed 105 longitudinal_metrics on p_dup2 to exercise chunked merge (>100 mutations)
      const bulkMetrics = Array.from({ length: 105 }, (_, i) => ({
        op: 'insert' as const,
        table: 'longitudinal_metrics',
        pk: { id: `m_${i}` },
        after: {
          id: `m_${i}`,
          person_id: 'p_dup2',
          recorded_date: '2025-02-01',
          source: 'manual',
          category: 'vital',
          metric_name: 'Resting Heart Rate',
          metric_value: 58,
          unit: 'bpm',
          created_at: '2025-02-01T00:00:00Z',
        },
      }));
      await engine.commitChunkedWriteSet({
        commandType: 'SeedBulkMetrics',
        batchId: 'batch_bulk_metrics',
        writeSet: bulkMetrics,
      });

      const merge2 = await mergeDuplicatePersons(engine, {
        sourcePersonId: 'p_dup2',
        targetPersonId: 'p_keep',
      });
      expect(merge2.mergedAliases).toEqual(['A. Smith', 'Alex S.', 'ALEX SMITH JR']);
      const metricCount = engine.db.queryOne<{ c: number }>(
        'SELECT COUNT(*) AS c FROM longitudinal_metrics WHERE person_id = ?',
        ['p_keep'],
      );
      expect(Number(metricCount?.c)).toBe(105);
    } finally {
      engine.close();
    }
  });

  it('upgrades Grade B to Grade A via confirmDocumentAmount, plans FIFO HSA draws, and exports IRS audit zip', async () => {
    const storage = createMemoryStorage();
    const trustStore = createMemoryTrustStore();
    const { engine } = await VaultEngine.createNew({
      storage,
      trustStore,
      sqliteFactory: createNodeSqliteDriver,
      deviceId: 'test-win',
      householdName: 'Audit HH',
      passphrase: 'strong-passphrase-123',
      argon2: FAST_ARGON2,
    });

    try {
      await bootstrapHouseholdLedger(engine, {
        personId: 'p1',
        displayName: '=Jordan Formula',
        hsaAccountId: 'hsa1',
        custodianName: 'HealthEquity',
        hsaOpenedDate: '2024-01-01',
      });
      await ingestEobExpense(engine, {
        expenseId: 'e1',
        personId: 'p1',
        provider: 'Lab Corp',
        description: 'Blood panel',
        serviceDate: '2025-02-10',
        planYear: 2025,
        billedCents: 20000,
        allowedCents: 10000,
        patientRespCents: 10000,
        eobBlobBytes: utf8ToBytes('%PDF-1.4 mock-eob'),
        eobFilename: 'eob-lab.pdf',
      });
      await recordPayment(engine, {
        paymentId: 'pay1',
        expenseId: 'e1',
        payee: 'Lab Corp',
        paymentDate: '2025-02-15',
        amountCents: 10000,
      });
      // Attach payment proof with NULL documented_amount_cents -> capped at Grade B
      await attachDocumentProof(engine, {
        documentId: 'doc_proof_1',
        targetType: 'payment',
        targetId: 'pay1',
        docType: 'payment_proof',
        filename: 'receipt.pdf',
        mimeType: 'application/pdf',
        bytes: utf8ToBytes('%PDF-1.4 mock-receipt'),
      });
      expect(getLedgerSubstantiationView(engine)[0].substantiation_grade).toBe('B');

      await confirmDocumentAmount(engine, {
        documentId: 'doc_proof_1',
        documentedAmountCents: 10000,
      });
      expect(getLedgerSubstantiationView(engine)[0].substantiation_grade).toBe('A');

      // Test negative canonical refund row in audit zip
      await engine.commitCommand({
        commandType: 'RecordRefund',
        writeSet: [
          {
            op: 'insert',
            table: 'payment_transactions',
            pk: { id: 'pay1_ref' },
            after: {
              id: 'pay1_ref',
              payment_date: '2025-02-20',
              payee: 'Lab Corp',
              total_paid_cents: -2000,
              payment_status: 'paid',
              refund_of_payment_id: 'pay1',
              import_source: 'manual',
              created_at: '2025-02-20T00:00:00Z',
            },
          },
          {
            op: 'insert',
            table: 'payment_allocations',
            pk: { id: 'alloc_ref' },
            after: {
              id: 'alloc_ref',
              payment_id: 'pay1_ref',
              expense_id: 'e1',
              allocation_type: 'refund',
              allocated_cents: -2000,
              created_at: '2025-02-20T00:00:00Z',
            },
          },
        ],
      });

      const planned = planHsaReimbursement(
        [
          {
            expenseId: 'e_b',
            serviceDate: '2025-01-01',
            incurredDate: '2025-01-01',
            provider: 'Older B',
            personName: 'Jordan',
            availableFromAccountCents: 5000,
            substantiationGrade: 'B',
          },
          {
            expenseId: 'e_a2',
            serviceDate: '2025-03-01',
            incurredDate: '2025-03-01',
            provider: 'Newer A',
            personName: 'Jordan',
            availableFromAccountCents: 6000,
            substantiationGrade: 'A',
          },
          {
            expenseId: 'e_a1',
            serviceDate: '2025-02-01',
            incurredDate: '2025-02-01',
            provider: 'Older A',
            personName: 'Jordan',
            availableFromAccountCents: 4000,
            substantiationGrade: 'A',
          },
          {
            expenseId: 'e_c',
            serviceDate: '2024-01-01',
            incurredDate: '2024-01-01',
            provider: 'Excluded C',
            personName: 'Jordan',
            availableFromAccountCents: 9000,
            substantiationGrade: 'C',
          },
        ],
        { targetCents: 7500, includeGradeB: true },
      );
      expect(planned.lines.map((l) => [l.expenseId, l.plannedCents])).toEqual([
        ['e_a1', 4000],
        ['e_a2', 3500],
      ]);
      expect(planned.totalPlannedCents).toBe(7500);
      expect(planned.shortfallCents).toBe(0);

      const built = await buildIrsAuditZipV2(engine, { taxYear: 2025 });
      expect(built.expenseCount).toBe(1);
      expect(built.documentCount).toBe(2);

      const zip = await JSZip.loadAsync(built.zipBytes);
      const expCsv = await zip.file('audit_expenses.csv')!.async('string');
      // Formula injection escaped with leading apostrophe
      expect(expCsv).toContain("'=Jordan Formula");
      // Refund lowered net_paid from 100.00 to 80.00
      expect(expCsv).toContain('80.00');
      const eobBytes = await zip.file('documents/eob-lab.pdf')!.async('uint8array');
      expect(new TextDecoder().decode(eobBytes)).toContain('%PDF-1.4 mock-eob');
    } finally {
      engine.close();
    }
  });

  it('simulates HDHP vs PPO plans in integer cents and supports migrated v1 dollar copay JSON', () => {
    expect(parsePlanCopayRulesCents(JSON.stringify({ doctor_clinic: 35, specialist: 60 }))).toEqual({
      doctor_clinic: 3500,
      specialist: 6000,
    });
    const encoded = serializePlanCopayRulesCents({ doctor_clinic: 2500 });
    expect(parsePlanCopayRulesCents(encoded)).toEqual({ doctor_clinic: 2500 });

    const expenses = [
      {
        id: 'x1',
        plan_year: 2025,
        service_start_date: '2025-01-10',
        payee_or_provider: 'PCP',
        category: 'doctor_clinic',
        is_preventive: 1,
        billed_cents: 30000,
        allowed_cents: 25000,
        effective_obligation_cents: 0,
        include_in_plan_simulator: 1,
      },
      {
        id: 'x2',
        plan_year: 2025,
        service_start_date: '2025-03-10',
        payee_or_provider: 'Clinic',
        category: 'doctor_clinic',
        is_preventive: 0,
        billed_cents: 50000,
        allowed_cents: 30000,
        effective_obligation_cents: 30000,
        include_in_plan_simulator: 1,
      },
      {
        id: 'x3',
        plan_year: 2024,
        service_start_date: '2024-06-01',
        payee_or_provider: 'Hospital',
        category: 'hospital',
        is_preventive: 0,
        billed_cents: 900000,
        allowed_cents: 600000,
        effective_obligation_cents: 200000,
        include_in_plan_simulator: 1,
      },
    ];

    const hdhp: InsurancePlanV2 = {
      id: 'hdhp',
      plan_year: 2026,
      carrier_name: 'Premera',
      plan_name: 'HDHP 3300',
      plan_type: 'HDHP_HSA',
      is_active_plan: 1,
      active_months_mask: 4095,
      monthly_premium_cents: 20000,
      estimated_monthly_aptc_cents: 0,
      employer_hsa_seed_cents: 50000,
      annual_deductible_ind_cents: 200000,
      annual_deductible_fam_cents: null,
      oop_max_ind_cents: 400000,
      oop_max_fam_cents: null,
      coinsurance_bps: 2000,
      copay_rules_json: '{}',
    };

    const ppo: InsurancePlanV2 = {
      ...hdhp,
      id: 'ppo',
      plan_name: 'PPO Copay',
      plan_type: 'PPO',
      monthly_premium_cents: 35000,
      employer_hsa_seed_cents: 0,
      copay_rules_json: JSON.stringify({ doctor_clinic: 30 }),
    };

    const hdhpRes = simulatePlanAnnualCostV2(hdhp, expenses.filter((e) => e.plan_year === 2025), {
      marginalTaxBps: 2200,
      plannedHsaContributionCents: 400000,
    });
    expect(hdhpRes.preventiveCount).toBe(1);
    expect(hdhpRes.simulatedClaimsCostCents).toBe(30000);
    expect(hdhpRes.hsaTaxSavingsCents).toBe(88000);

    const ppoRes = simulatePlanAnnualCostV2(ppo, expenses.filter((e) => e.plan_year === 2025));
    expect(ppoRes.simulatedClaimsCostCents).toBe(3000);

    const baselines = computeHistoricalYearBaselinesV2(expenses);
    expect(baselines.lastYear?.year).toBe(2025);
    expect(baselines.worstYear?.year).toBe(2024);
    expect(baselines.bestYear?.year).toBe(2025);
  });

  it('dispatches M3b Worker RPC operations cleanly', async () => {
    const storage = createMemoryStorage();
    const trustStore = createMemoryTrustStore();
    const pair = createInProcessEndpointPair();
    const detach = attachVaultWorkerRuntime({
      endpoint: pair.worker,
      getSqliteFactory: async () => createNodeSqliteDriver,
      storage,
      trustStore,
    });

    const call = (req: VaultWorkerRequest) =>
      new Promise<VaultWorkerResponse>((resolve) => {
        const listener = (e: { data: unknown }) => {
          const r = e.data as VaultWorkerResponse & { kind?: string };
          if (r.kind === 'vault_res' && r.id === req.id) {
            pair.host.removeEventListener('message', listener);
            resolve(r);
          }
        };
        pair.host.addEventListener('message', listener);
        pair.host.postMessage(req);
      });

    try {
      const created = await call({
        id: '1',
        op: 'create_vault',
        deviceId: 'win-1',
        householdName: 'RPC HH',
        primaryPersonName: 'Owner',
        passphrase: 'strong-passphrase-123',
        argon2: FAST_ARGON2,
      });
      expect(created.ok).toBe(true);

      const tail = await call({ id: '2', op: 'list_tail_commands', limit: 10 });
      expect(tail.ok).toBe(true);
      if (tail.ok && tail.op === 'list_tail_commands') {
        expect(tail.commands.length).toBeGreaterThanOrEqual(1);
      }

      const zipRes = await call({ id: '3', op: 'export_irs_audit_zip', taxYear: 'all' });
      expect(zipRes.ok).toBe(true);
      if (zipRes.ok && zipRes.op === 'export_irs_audit_zip') {
        expect(zipRes.zipBytes.byteLength).toBeGreaterThan(50);
      }
    } finally {
      detach();
    }
  });
});
