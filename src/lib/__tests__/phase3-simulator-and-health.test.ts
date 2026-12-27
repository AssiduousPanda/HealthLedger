import { afterEach, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  POST as healthkitPost,
  validateHealthKitPayload,
} from '@/app/api/inbox/healthkit/route';
import { generateRandomDekBytes, importAesGcmKey } from '@/lib/crypto/aes';
import { resetRateLimitsForTesting } from '@/lib/inbox/rateLimit';
import { parsePlanDocumentsText } from '@/lib/simulator/planDocParser';
import {
  computeHistoricalYearBaselines,
  simulatePlanAnnualCost,
} from '@/lib/simulator/planSimulator';
import { buildStructuredHealthBrief } from '@/lib/health/insightFeatures';
import {
  computeMetricSeriesAnalysis,
  computeVitalsSnapshot,
} from '@/lib/health/metricAnalytics';
import { computeWeightBmiBands } from '@/lib/health/metricRanges';
import {
  createEncryptedMetricsBatch,
  listDecryptedMetrics,
} from '@/lib/vault/phase3Records';
import type {
  InsurancePlanRow,
  LongitudinalMetric,
  LongitudinalMetricRow,
} from '@/types/database';

afterEach(() => {
  resetRateLimitsForTesting();
});

function makePlan(overrides: Partial<InsurancePlanRow> = {}): InsurancePlanRow {
  return {
    id: 'plan-1',
    household_id: 'hh-1',
    plan_year: 2026,
    carrier_name: 'Regence',
    plan_name: 'Bronze HSA 3300',
    plan_type: 'HDHP_HSA',
    is_active_plan: true,
    monthly_premium: 500,
    estimated_monthly_aptc: 150,
    employer_hsa_seed: 500,
    annual_deductible_individual: 3300,
    annual_deductible_family: 6600,
    oop_max_individual: 6500,
    oop_max_family: 13000,
    coinsurance_rate: 0.2,
    copay_rules_json: {},
    sbc_storage_path: null,
    sbc_encryption_iv: null,
    benefit_booklet_storage_path: null,
    benefit_booklet_encryption_iv: null,
    created_at: '2026-01-01T00:00:00Z',
    ...overrides,
  };
}

describe('ACA & Employer Plan Simulator', () => {
  it('prices is_preventive=true encounters at $0 pre-deductible and applies APTC + employer HSA seed', () => {
    const hdhp = makePlan();
    const res = simulatePlanAnnualCost(hdhp, [
      {
        id: 'e-prev',
        service_date: '2026-02-01',
        provider: 'Primary Care',
        category: 'doctor_clinic',
        is_preventive: true,
        allowed_amount: 300,
        billed_amount: 400,
        patient_responsibility: 0,
        include_in_plan_simulator: true,
      },
      {
        id: 'e-spec',
        service_date: '2026-03-01',
        provider: 'Ortho',
        category: 'specialist',
        is_preventive: false,
        allowed_amount: 4300,
        billed_amount: 5000,
        patient_responsibility: 3500,
        include_in_plan_simulator: true,
      },
      {
        id: 'e-excluded',
        service_date: '2026-04-01',
        provider: 'Cosmetic',
        category: 'other',
        is_preventive: false,
        allowed_amount: 1000,
        billed_amount: 1000,
        patient_responsibility: 1000,
        include_in_plan_simulator: false,
      },
    ]);

    expect(res.preventiveCount).toBe(1);
    expect(res.preventiveValueSaved).toBe(300);
    // Deductible 3300 + 20% of remaining 1000 = 3500
    expect(res.simulatedClaimsCost).toBe(3500);
    expect(res.deductibleUsed).toBe(3300);
    // 12 * (500 - 150) - 500 + 3500 = 4200 - 500 + 3500 = 7200
    expect(res.annualNetPremiums).toBe(4200);
    expect(res.netAnnualCost).toBe(7200);
    expect(res.lines).toHaveLength(2);
  });

  it('caps member out-of-pocket at oop_max_individual and models PPO copay rules', () => {
    const ppo = makePlan({
      id: 'plan-ppo',
      plan_type: 'PPO',
      monthly_premium: 700,
      estimated_monthly_aptc: 150,
      employer_hsa_seed: 0,
      annual_deductible_individual: 1500,
      oop_max_individual: 4000,
      coinsurance_rate: 0.2,
      copay_rules_json: { doctor_clinic: 30, specialist: 60 },
    });

    const res = simulatePlanAnnualCost(ppo, [
      {
        id: 'e-doc',
        service_date: '2026-01-10',
        provider: 'PCP',
        category: 'doctor_clinic',
        is_preventive: false,
        allowed_amount: 250,
        billed_amount: 300,
        patient_responsibility: 30,
        include_in_plan_simulator: true,
      },
      {
        id: 'e-hosp',
        service_date: '2026-05-01',
        provider: 'Hospital',
        category: 'hospital',
        is_preventive: false,
        allowed_amount: 50000,
        billed_amount: 70000,
        patient_responsibility: 4000,
        include_in_plan_simulator: true,
      },
    ]);

    expect(res.lines[0].appliedRule).toBe('copay');
    expect(res.lines[0].simulatedMemberCost).toBe(30);
    expect(res.oopUsed).toBe(4000);
    expect(res.simulatedClaimsCost).toBe(4000);
  });
});

describe('/api/inbox/healthkit Validation & Security Guards', () => {
  it('validates HealthKit payloads and rejects invalid dates or sources', () => {
    const valid = validateHealthKitPayload({
      metrics: [
        {
          recorded_date: '2026-12-16',
          source: 'apple_health_vitals',
          category: 'vitals',
          metric_name: 'HRV',
          metric_value: 58,
          unit: 'ms',
        },
      ],
    });
    expect(valid).toHaveLength(1);

    expect(() =>
      validateHealthKitPayload({
        metrics: [
          {
            recorded_date: 'not-a-date',
            source: 'apple_health_vitals',
            category: 'vitals',
            metric_name: 'HRV',
            metric_value: 58,
            unit: 'ms',
          },
        ],
      }),
    ).toThrow(/recorded_date/i);

    expect(() =>
      validateHealthKitPayload({
        metrics: [
          {
            recorded_date: '2026-12-16',
            source: 'evil_source',
            category: 'vitals',
            metric_name: 'HRV',
            metric_value: 58,
            unit: 'ms',
          },
        ],
      }),
    ).toThrow(/invalid source/i);
  });

  it('enforces 401 auth, 413 body size limit, 400 validation, and 429 rate limit', async () => {
    const res401 = await healthkitPost(
      new Request('https://vault.example.com/api/inbox/healthkit', {
        method: 'POST',
        headers: { 'x-forwarded-for': '10.1.0.1' },
      }),
    );
    expect(res401.status).toBe(401);

    const token = 'hl_inbox_healthkit_test_token_123456';
    const bigBody = 'x'.repeat(512 * 1024 + 50);
    const res413 = await healthkitPost(
      new Request('https://vault.example.com/api/inbox/healthkit', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.1.0.2',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: bigBody,
      }),
    );
    expect(res413.status).toBe(413);

    const res400 = await healthkitPost(
      new Request('https://vault.example.com/api/inbox/healthkit', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.1.0.3',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ metrics: [] }),
      }),
    );
    expect(res400.status).toBe(400);

    for (let i = 0; i < 28; i++) {
      await healthkitPost(
        new Request('https://vault.example.com/api/inbox/healthkit', {
          method: 'POST',
          headers: {
            'x-forwarded-for': '10.1.0.4',
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({ metrics: [] }),
        }),
      );
    }

    const res429 = await healthkitPost(
      new Request('https://vault.example.com/api/inbox/healthkit', {
        method: 'POST',
        headers: {
          'x-forwarded-for': '10.1.0.4',
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ metrics: [] }),
      }),
    );
    expect(res429.status).toBe(429);
    expect(res429.headers.get('Retry-After')).toBeTruthy();
  });
});

describe('Plan Benefit Document & Premium Statement Parser', () => {
  it('extracts carrier, HDHP/HSA type, deductibles, OOP max, and coinsurance from SBC text', () => {
    const sbc = `
      Summary of Benefits and Coverage: What this Plan Covers & What You Pay For Covered Services
      Regence BlueShield Bronze HDHP 3300 HSA
      Coverage Period: 01/01/2026 - 12/31/2026
      Plan Type: HDHP
      What is the overall deductible? $3,300 Individual / $6,600 Family
      What is the out-of-pocket limit for this plan? $6,500 Individual / $13,000 Family
      After the deductible is met, you pay 20% coinsurance for in-network services.
    `;

    const parsed = parsePlanDocumentsText(sbc, ['regence-sbc-2026.pdf']);
    expect(parsed.plan_year).toBe(2026);
    expect(parsed.carrier_name).toBe('Regence BlueShield');
    expect(parsed.plan_type).toBe('HDHP_HSA');
    expect(parsed.annual_deductible_individual).toBe(3300);
    expect(parsed.annual_deductible_family).toBe(6600);
    expect(parsed.oop_max_individual).toBe(6500);
    expect(parsed.oop_max_family).toBe(13000);
    expect(parsed.coinsurance_rate).toBe(0.2);
    expect(parsed.missingFields).toContain('Monthly premium');
  });

  it('extracts PPO premiums, APTC, copays, and employer HSA seed from combined statements', () => {
    const combined = `
      Premera Blue Cross
      Plan Name: Heritage Signature Silver PPO
      Plan Year: 2026
      Gross Monthly Premium: $612.50
      Advance Premium Tax Credit: $145.00
      Employer HSA Contribution: $500.00
      Annual Deductible: $1,500 Individual / $3,000 Family
      Out-of-Pocket Maximum: $5,000 Individual / $10,000 Family
      20% coinsurance after deductible
      Primary care visit: $30 copay
      Specialist visit: $60 copay
      Generic drugs: $15 copay
    `;

    const parsed = parsePlanDocumentsText(combined, ['premera-sbc.pdf', 'rate-statement.pdf']);
    expect(parsed.carrier_name).toBe('Premera Blue Cross');
    expect(parsed.plan_type).toBe('PPO');
    expect(parsed.plan_name).toBe('Heritage Signature Silver PPO');
    expect(parsed.monthly_premium).toBe(612.5);
    expect(parsed.estimated_monthly_aptc).toBe(145);
    expect(parsed.employer_hsa_seed).toBe(500);
    expect(parsed.annual_deductible_individual).toBe(1500);
    expect(parsed.oop_max_individual).toBe(5000);
    expect(parsed.copayDoctor).toBe('30');
    expect(parsed.copaySpecialist).toBe('60');
    expect(parsed.copayRx).toBe('15');
    expect(parsed.primaryCareSummary).toContain('$30');
    expect(parsed.specialistSummary).toContain('$60');
    expect(parsed.genericDrugsSummary).toContain('$15');
    expect(parsed.documentNotes).toContain('premera-sbc.pdf');
    expect(parsed.missingFields).toEqual([]);
  });

  it('computes lastYear, worstYear, and bestYear baselines while ignoring premiums & excluded encounters', () => {
    const baselines = computeHistoricalYearBaselines([
      {
        plan_year: 2024,
        category: 'doctor_clinic',
        allowed_amount: 600,
        billed_amount: 800,
        patient_responsibility: 100,
        include_in_plan_simulator: true,
      },
      {
        plan_year: 2025,
        category: 'hospital',
        allowed_amount: 14500,
        billed_amount: 21000,
        patient_responsibility: 4200,
        include_in_plan_simulator: true,
      },
      {
        plan_year: 2026,
        category: 'specialist',
        allowed_amount: 2200,
        billed_amount: 2900,
        patient_responsibility: 500,
        include_in_plan_simulator: true,
      },
      {
        plan_year: 2026,
        category: 'premium',
        allowed_amount: 9000,
        billed_amount: 9000,
        patient_responsibility: 9000,
        include_in_plan_simulator: true,
      },
      {
        plan_year: 2026,
        category: 'other',
        allowed_amount: 5000,
        billed_amount: 5000,
        patient_responsibility: 5000,
        include_in_plan_simulator: false,
      },
    ]);

    expect(baselines.lastYear?.year).toBe(2026);
    expect(baselines.lastYear?.totalAllowed).toBe(2200);
    expect(baselines.worstYear?.year).toBe(2025);
    expect(baselines.worstYear?.totalAllowed).toBe(14500);
    expect(baselines.bestYear?.year).toBe(2024);
    expect(baselines.bestYear?.totalAllowed).toBe(600);
  });

  it('ignores benefit_details metadata on copay_rules_json while pricing numeric copays', () => {
    const plan = makePlan({
      plan_type: 'EPO',
      copay_rules_json: {
        doctor_clinic: 40,
        benefit_details: {
          network_name: 'Individual Signature',
          primary_care_summary: 'First 2 visits $1, then $40',
        },
      },
    });

    const res = simulatePlanAnnualCost(plan, [
      {
        id: 'e-1',
        service_date: '2026-02-01',
        provider: 'PCP',
        category: 'doctor_clinic',
        is_preventive: false,
        allowed_amount: 250,
        billed_amount: 300,
        patient_responsibility: 40,
        include_in_plan_simulator: true,
      },
    ]);

    expect(res.simulatedClaimsCost).toBe(40);
    expect(res.lines[0].appliedRule).toBe('copay');
  });

  it('extracts multi-page Premera Benefit Booklet fields accurately despite TOC and 20% examples', () => {
    const bookletText = `
      Premera Blue Cross
      Cascade Bronze
      49831WA1940007 (01-2026)
      Individual Signature Network

      Table of Contents
      Deductible ............................................. 9
      Out-of-Pocket Maximum .................................. 9
      Primary care visit .................................... 10

      Summary of Cost-Shares (In-Network)
      Individual deductible $6,000
      Family deductible (embedded) $12,000
      Individual out-of-pocket maximum $10,150
      Family out-of-pocket maximum $20,300
      Coinsurance 40%
      Primary care visit
      First 2 visits $1 copay, then $40
      Specialist visit $100 copay
      Preferred generic drugs $32 copay

      How Coinsurance Works
      Example: Suppose your coinsurance is 20% after you meet your deductible.
    `;

    const parsed = parsePlanDocumentsText(bookletText, ['Premera_Bronze_Benefits.pdf']);
    expect(parsed.plan_year).toBe(2026);
    expect(parsed.carrier_name).toBe('Premera Blue Cross');
    expect(parsed.plan_name).toBe('Cascade Bronze');
    expect(parsed.networkName).toBe('Individual Signature');
    expect(parsed.annual_deductible_individual).toBe(6000);
    expect(parsed.annual_deductible_family).toBe(12000);
    expect(parsed.oop_max_individual).toBe(10150);
    expect(parsed.oop_max_family).toBe(20300);
    expect(parsed.coinsurance_rate).toBe(0.4);
    expect(parsed.copayDoctor).toBe('40');
    expect(parsed.primaryCareSummary).toContain('First 2 visits $1 copay, then $40');
    expect(parsed.copaySpecialist).toBe('100');
    expect(parsed.copayRx).toBe('32');
  });
});

describe('Longitudinal Metrics Bulk Upsert & Pagination', () => {
  it('batches encrypted metrics with idempotent upsert and retries transient failures', async () => {
    const dek = await importAesGcmKey(generateRandomDekBytes());
    const storedById = new Map<string, LongitudinalMetricRow>();
    const upsertCalls: Array<{ count: number; options: unknown }> = [];
    let failOnce = true;

    const fakeSupabase = {
      from: (table: string) => {
        expect(table).toBe('longitudinal_metrics');
        return {
          upsert: async (
            rows: Array<Omit<LongitudinalMetricRow, 'created_at'>>,
            options: { onConflict?: string; ignoreDuplicates?: boolean },
          ) => {
            upsertCalls.push({ count: rows.length, options });
            // Simulate a transient network error AFTER the server already wrote the rows
            for (const row of rows) {
              if (!storedById.has(row.id)) {
                storedById.set(row.id, { ...row, created_at: '2026-12-26T00:00:00Z' });
              }
            }
            if (failOnce) {
              failOnce = false;
              return { error: { message: 'TypeError: Failed to fetch (connection reset)' } };
            }
            return { error: null };
          },
          select: () => {
            const chain = {
              eq: () => chain,
              order: () => chain,
              range: async (from: number, to: number) => {
                const all = Array.from(storedById.values()).sort(
                  (a, b) =>
                    b.recorded_date.localeCompare(a.recorded_date) ||
                    a.id.localeCompare(b.id),
                );
                return { data: all.slice(from, to + 1), error: null };
              },
            };
            return chain;
          },
        };
      },
    } as unknown as SupabaseClient;

    const progressUpdates: Array<{ done: number; total: number }> = [];
    const inputs = Array.from({ length: 5 }, (_, idx) => ({
      recorded_date: `2026-12-${String(20 + idx).padStart(2, '0')}`,
      source: 'apple_health_vitals' as const,
      category: 'vitals',
      metric_name: 'Resting Heart Rate',
      metric_value: 55 + idx,
      unit: 'bpm',
      ref_low: null,
      ref_high: null,
    }));

    const inserted = await createEncryptedMetricsBatch(
      fakeSupabase,
      'hh-1',
      'user-1',
      dek,
      inputs,
      {
        batchSize: 2,
        retryDelayMs: 0,
        onProgress: (done, total) => progressUpdates.push({ done, total }),
      },
    );

    expect(inserted).toBe(5);
    expect(storedById.size).toBe(5);
    // 3 batches (2 + 2 + 1) + 1 retry on batch 1 = 4 upsert calls
    expect(upsertCalls).toHaveLength(4);
    expect(upsertCalls[0].options).toEqual({ onConflict: 'id', ignoreDuplicates: true });
    expect(progressUpdates).toEqual([
      { done: 2, total: 5 },
      { done: 4, total: 5 },
      { done: 5, total: 5 },
    ]);

    const decrypted = await listDecryptedMetrics(fakeSupabase, 'hh-1', dek);
    expect(decrypted).toHaveLength(5);
    expect(decrypted[0].metric_name).toBe('Resting Heart Rate');
  });

  it('paginates listDecryptedMetrics beyond the 1,000-row PostgREST page limit', async () => {
    const dek = await importAesGcmKey(generateRandomDekBytes());
    const storedRows: LongitudinalMetricRow[] = [];
    const rangeCalls: Array<[number, number]> = [];

    const fakeSupabase = {
      from: () => ({
        upsert: async (rows: Array<Omit<LongitudinalMetricRow, 'created_at'>>) => {
          for (const row of rows) {
            storedRows.push({ ...row, created_at: '2026-12-26T00:00:00Z' });
          }
          return { error: null };
        },
        select: () => {
          const chain = {
            eq: () => chain,
            order: () => chain,
            range: async (from: number, to: number) => {
              rangeCalls.push([from, to]);
              return { data: storedRows.slice(from, to + 1), error: null };
            },
          };
          return chain;
        },
      }),
    } as unknown as SupabaseClient;

    const inputs = Array.from({ length: 1005 }, (_, idx) => ({
      recorded_date: '2026-12-26',
      source: 'apple_health_vitals' as const,
      category: 'vitals',
      metric_name: 'Daily Steps',
      metric_value: 5000 + idx,
      unit: 'steps',
      ref_low: null,
      ref_high: null,
    }));

    await createEncryptedMetricsBatch(fakeSupabase, 'hh-1', 'user-1', dek, inputs, {
      batchSize: 500,
    });

    const decrypted = await listDecryptedMetrics(fakeSupabase, 'hh-1', dek);
    expect(decrypted).toHaveLength(1005);
    expect(rangeCalls).toEqual([
      [0, 999],
      [1000, 1999],
    ]);
  });
});

describe('Health Analytics & Clinical Ranges', () => {
  it('computes BMI and healthy/overweight weight bounds from height', () => {
    // 5'10" (70 in), 160 lb -> BMI ~23.0 (Healthy)
    const bmi = computeWeightBmiBands(160, 'lb', 70);
    expect(bmi.bmi).toBe(23);
    expect(bmi.bmiCategory).toBe('Healthy');
    expect(bmi.healthyLow).toBeGreaterThan(125);
    expect(bmi.healthyHigh).toBeLessThan(178);
    expect(bmi.overweightHigh).toBeGreaterThan(205);
  });

  it('computes 30-day rolling baseline and downsamples multi-year series to monthly buckets', () => {
    const start = new Date('2023-01-01T00:00:00Z');
    const metrics: LongitudinalMetric[] = Array.from({ length: 600 }, (_, i) => {
      const d = new Date(start.getTime() + i * 86400000);
      return {
        id: `m-${i}`,
        household_id: 'hh-1',
        user_id: 'u-1',
        recorded_date: d.toISOString().slice(0, 10),
        source: 'apple_health_vitals',
        category: 'vitals',
        encounter_id: null,
        created_at: d.toISOString(),
        metric_name: 'Resting Heart Rate',
        metric_value: i === 599 ? 74 : 58 + (i % 5),
        unit: 'bpm',
        ref_low: null,
        ref_high: null,
      };
    });

    const analysis = computeMetricSeriesAnalysis(metrics, 'ALL', {
      heightInches: null,
      customRanges: {},
    });
    expect(analysis).not.toBeNull();
    expect(analysis!.granularity).toBe('monthly');
    expect(analysis!.points.length).toBeLessThan(30);
    expect(analysis!.latestValue).toBe(74);
    expect(analysis!.baselineMean30d).toBeCloseTo(60.5, 0);
    expect(analysis!.inRangePct).toBe(100);
  });

  it('detects correlated multi-metric shifts when 2+ metrics diverge from baseline', () => {
    const baseMetrics: LongitudinalMetric[] = [];
    for (let i = 0; i < 30; i++) {
      const date = `2026-11-${String(i + 1).padStart(2, '0')}`;
      baseMetrics.push(
        {
          id: `rhr-${i}`,
          household_id: 'hh-1',
          user_id: 'u-1',
          recorded_date: date,
          source: 'apple_health_vitals',
          category: 'vitals',
          encounter_id: null,
          created_at: date,
          metric_name: 'Resting Heart Rate',
          metric_value: i === 29 ? 88 : 56 + (i % 2),
          unit: 'bpm',
          ref_low: null,
          ref_high: null,
        },
        {
          id: `hrv-${i}`,
          household_id: 'hh-1',
          user_id: 'u-1',
          recorded_date: date,
          source: 'apple_health_vitals',
          category: 'vitals',
          encounter_id: null,
          created_at: date,
          metric_name: 'HRV',
          metric_value: i === 29 ? 18 : 55 + (i % 3),
          unit: 'ms',
          ref_low: null,
          ref_high: null,
        },
      );
    }

    const snapshot = computeVitalsSnapshot(baseMetrics, {
      heightInches: null,
      customRanges: {},
    });
    expect(snapshot.cards).toHaveLength(2);
    expect(snapshot.hasCorrelatedShift).toBe(true);
    expect(snapshot.outlierCards).toHaveLength(2);
  });

  it('builds a structured statistical brief with personal context, slopes, and Pearson correlations', () => {
    const metrics: LongitudinalMetric[] = [];
    for (let i = 0; i < 20; i++) {
      const date = `2026-12-${String(i + 1).padStart(2, '0')}`;
      // Strong inverse correlation: higher Workout Minutes -> lower Resting Heart Rate
      const workoutMin = 10 + i * 3;
      const rhr = 70 - i * 0.5;
      metrics.push(
        {
          id: `w-${i}`,
          household_id: 'hh-1',
          user_id: 'u-1',
          recorded_date: date,
          source: 'apple_health_workout',
          category: 'workouts',
          encounter_id: null,
          created_at: date,
          metric_name: 'Workout Minutes',
          metric_value: workoutMin,
          unit: 'min',
          ref_low: null,
          ref_high: null,
        },
        {
          id: `r-${i}`,
          household_id: 'hh-1',
          user_id: 'u-1',
          recorded_date: date,
          source: 'apple_health_vitals',
          category: 'vitals',
          encounter_id: null,
          created_at: date,
          metric_name: 'Resting Heart Rate',
          metric_value: rhr,
          unit: 'bpm',
          ref_low: null,
          ref_high: null,
        },
        {
          id: `wt-${i}`,
          household_id: 'hh-1',
          user_id: 'u-1',
          recorded_date: date,
          source: 'apple_health_vitals',
          category: 'vitals',
          encounter_id: null,
          created_at: date,
          metric_name: 'Weight',
          metric_value: 160,
          unit: 'lb',
          ref_low: null,
          ref_high: null,
        },
      );
    }

    const brief = buildStructuredHealthBrief(
      metrics,
      [],
      {
        heightInches: 70,
        customRanges: {},
        birthYear: 1988,
        biologicalSex: 'male',
        healthGoals: 'Improve cardio fitness',
      },
      30,
    );

    expect(brief.personalContextText).toContain('Current BMI: 23');
    expect(brief.personalContextText).toContain('Improve cardio fitness');
    expect(brief.correlations.some((c) => c.pearsonR <= -0.9)).toBe(true);
    expect(brief.briefMarkdown).toContain('Cross-Metric Correlations (Pearson r):');
    expect(brief.briefMarkdown).toContain('Resting Heart Rate');
  });
});
