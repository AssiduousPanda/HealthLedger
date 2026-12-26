import JSZip from 'jszip';
import { describe, expect, it } from 'vitest';
import {
  AppleHealthXmlStreamParser,
  parseAppleHealthExportFile,
  parseAppleHealthXmlText,
} from '@/lib/health/appleHealthExport';

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<HealthData locale="en_US">
  <Record type="HKQuantityTypeIdentifierRestingHeartRate" unit="count/min" startDate="2026-10-01 07:00:00 -0700" value="58"/>
  <Record type="HKQuantityTypeIdentifierRestingHeartRate" unit="count/min" startDate="2026-10-01 20:00:00 -0700" value="62"/>
  <Record type="HKQuantityTypeIdentifierHeartRateVariabilitySDNN" unit="ms" startDate="2026-10-01 07:05:00 -0700" value="54.3"/>
  <Record type="HKQuantityTypeIdentifierOxygenSaturation" unit="%" startDate="2026-10-01 07:10:00 -0700" value="0.98"/>
  <Record type="HKQuantityTypeIdentifierStepCount" unit="count" startDate="2026-10-01 09:00:00 -0700" value="3200"/>
  <Record type="HKQuantityTypeIdentifierStepCount" unit="count" startDate="2026-10-01 18:00:00 -0700" value="4800"/>
  <Record type="HKQuantityTypeIdentifierRestingHeartRate" unit="count/min" startDate="2024-01-15 07:00:00 -0800" value="65"/>
  <Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="32.4" durationUnit="min" startDate="2026-10-01 08:00:00 -0700"/>
  <Workout workoutActivityType="HKWorkoutActivityTypeFunctionalStrengthTraining" duration="20.1" durationUnit="min" startDate="2026-10-01 17:00:00 -0700"/>
</HealthData>`;

describe('Apple Health export parser', () => {
  it('aggregates daily vitals (avg), steps (sum), SpO2 percentage normalization, and workouts (sum)', () => {
    const res = parseAppleHealthXmlText(SAMPLE_XML, { sinceDate: '2025-01-01' });

    // 2024 record should be excluded by sinceDate
    expect(res.dateRange).toEqual({ min: '2026-10-01', max: '2026-10-01' });
    expect(res.totalRawSamplesMatched).toBe(8);

    const byName = new Map(res.metrics.map((m) => [m.metric_name, m]));
    expect(byName.get('Resting Heart Rate')?.metric_value).toBe(60); // avg(58, 62)
    expect(byName.get('HRV')?.metric_value).toBe(54.3);
    expect(byName.get('Blood Oxygen (SpO2)')?.metric_value).toBe(98); // 0.98 * 100
    expect(byName.get('Daily Steps')?.metric_value).toBe(8000); // sum(3200, 4800)
    expect(byName.get('Workout Minutes')?.metric_value).toBe(52.5); // sum(32.4, 20.1)
    expect(byName.get('Workout Minutes')?.source).toBe('apple_health_workout');
  });

  it('handles arbitrary chunk boundaries splitting inside XML tags', () => {
    const parser = new AppleHealthXmlStreamParser({ sinceDate: '2025-01-01' });
    for (let i = 0; i < SAMPLE_XML.length; i += 17) {
      parser.pushChunk(SAMPLE_XML.slice(i, i + 17));
    }
    const res = parser.finish();
    expect(res.totalRawSamplesMatched).toBe(8);
    expect(res.metrics).toHaveLength(5);
  });

  it('streams and decompresses apple_health_export/export.xml from a deflated export.zip without JSZip loading', async () => {
    const zip = new JSZip();
    zip.file('apple_health_export/export_cda.xml', '<ClinicalDocument/>');
    zip.file('apple_health_export/export.xml', SAMPLE_XML);
    const zipBytes = await zip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
    });

    const file = new File([new Uint8Array(zipBytes)], 'export.zip', {
      type: 'application/zip',
    });
    const res = await parseAppleHealthExportFile(file, { sinceDate: '2025-01-01' });

    expect(res.totalRawSamplesMatched).toBe(8);
    const byName = new Map(res.metrics.map((m) => [m.metric_name, m]));
    expect(byName.get('Resting Heart Rate')?.metric_value).toBe(60);
    expect(byName.get('Workout Minutes')?.metric_value).toBe(52.5);
  });
});
