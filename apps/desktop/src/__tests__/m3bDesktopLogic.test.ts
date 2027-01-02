import { describe, expect, it } from 'vitest';
import {
  computeVitalsSnapshotV2,
  evaluateMetricToneV2,
  filterSeriesByTimeframe,
} from '../lib/healthAnalyticsV2';
import {
  bpsToPercentInput,
  centsToDollarsInput,
  formatCents,
  formatGradePillLabel,
  formatShortDate,
  parseDollarsToCentsInput,
  parsePercentToBpsInput,
} from '../lib/money';

describe('M3b desktop money helpers', () => {
  it('parses dollar strings without floating-point drift', () => {
    expect(parseDollarsToCentsInput('$1,234.56')).toBe(123456);
    expect(parseDollarsToCentsInput('19.99')).toBe(1999);
    expect(parseDollarsToCentsInput('0.1')).toBe(10);
    expect(parseDollarsToCentsInput('-25.50', { allowNegative: true })).toBe(-2550);
    expect(parseDollarsToCentsInput('-25.50', { allowNegative: false })).toBeNull();
    expect(parseDollarsToCentsInput('0', { allowZero: false })).toBeNull();
    expect(parseDollarsToCentsInput('12.345')).toBeNull();
    expect(formatCents(123456)).toBe('$1,234.56');
    expect(formatCents(-2550)).toBe('-$25.50');
    expect(centsToDollarsInput(1250)).toBe('12.50');
    expect(parsePercentToBpsInput('20%')).toBe(2000);
    expect(parsePercentToBpsInput('22.5')).toBe(2250);
    expect(bpsToPercentInput(2000)).toBe('20');
    expect(bpsToPercentInput(2250)).toBe('22.5');
    expect(formatShortDate('2026-12-14')).toBe('Dec 14, 2026');
    expect(formatShortDate('2026-01-01T23:59:59Z')).toBe('Jan 01, 2026');
    expect(formatGradePillLabel('A')).toBe('Audit-Ready (A)');
    expect(formatGradePillLabel('B')).toBe('Needs Proof (B)');
    expect(formatGradePillLabel('B_AUTO')).toBe('Auto-Copay (B)');
    expect(formatGradePillLabel('C')).toBe('At Risk (C)');
  });
});

describe('M3b longitudinal health analytics', () => {
  it('pairs blood pressure readings and evaluates clinical tones', () => {
    expect(evaluateMetricToneV2('Resting Heart Rate', 58, null, null).tone).toBe('optimal');
    expect(evaluateMetricToneV2('Resting Heart Rate', 82, null, null).tone).toBe('watch');
    expect(evaluateMetricToneV2('Daily Steps', 16000, null, null).tone).toBe('optimal');

    const rows = [
      {
        id: '1',
        person_id: 'p1',
        recorded_date: '2026-10-01',
        source: 'manual',
        category: 'vital',
        metric_name: 'Blood Pressure (Systolic)',
        metric_value: 118,
        unit: 'mmHg',
        ref_low: null,
        ref_high: null,
      },
      {
        id: '2',
        person_id: 'p1',
        recorded_date: '2026-10-01',
        source: 'manual',
        category: 'vital',
        metric_name: 'Blood Pressure (Diastolic)',
        metric_value: 76,
        unit: 'mmHg',
        ref_low: null,
        ref_high: null,
      },
      {
        id: '3',
        person_id: 'p1',
        recorded_date: '2026-11-01',
        source: 'manual',
        category: 'vital',
        metric_name: 'Resting Heart Rate',
        metric_value: 56,
        unit: 'bpm',
        ref_low: null,
        ref_high: null,
      },
      {
        id: '4',
        person_id: 'p1',
        recorded_date: '2026-11-15',
        source: 'manual',
        category: 'vital',
        metric_name: 'Resting Heart Rate',
        metric_value: 60,
        unit: 'bpm',
        ref_low: null,
        ref_high: null,
      },
    ];

    const snap = computeVitalsSnapshotV2(rows);
    expect(snap[0].metricName).toBe('Blood Pressure');
    expect(snap[0].latestDisplay).toBe('118 / 76');
    expect(snap[0].tone).toBe('optimal');

    const series = filterSeriesByTimeframe(rows, 'Resting Heart Rate', '1M');
    expect(series.length).toBe(2);
    expect(series[1].rollingMean).toBe(58);
  });
});
