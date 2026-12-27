export type MetricPolarity = 'higher_better' | 'lower_better' | 'target_band';

export interface ClinicalMetricRange {
  metricName: string;
  polarity: MetricPolarity;
  healthyLow: number | null;
  healthyHigh: number | null;
  cautionLow?: number | null;
  cautionHigh?: number | null;
  sourceLabel: string;
  guidance: string;
}

export interface CustomMetricRangeOverride {
  low: number | null;
  high: number | null;
}

export interface HealthProfilePreferences {
  heightInches: number | null;
  customRanges: Record<string, CustomMetricRangeOverride>;
  birthYear?: number | null;
  biologicalSex?: 'female' | 'male' | 'other' | null;
  healthGoals?: string;
  medicationsNotes?: string;
}

const STORAGE_KEY_HEALTH_PROFILE = 'hl_health_profile_v1';

export function loadHealthProfilePreferences(): HealthProfilePreferences {
  if (typeof window === 'undefined') {
    return { heightInches: null, customRanges: {} };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY_HEALTH_PROFILE);
    if (!raw) return { heightInches: null, customRanges: {} };
    const parsed = JSON.parse(raw) as Partial<HealthProfilePreferences>;
    return {
      heightInches:
        typeof parsed.heightInches === 'number' &&
        Number.isFinite(parsed.heightInches) &&
        parsed.heightInches >= 36 &&
        parsed.heightInches <= 96
          ? parsed.heightInches
          : null,
      customRanges:
        parsed.customRanges && typeof parsed.customRanges === 'object'
          ? parsed.customRanges
          : {},
      birthYear:
        typeof parsed.birthYear === 'number' &&
        Number.isFinite(parsed.birthYear) &&
        parsed.birthYear >= 1900 &&
        parsed.birthYear <= new Date().getFullYear()
          ? parsed.birthYear
          : null,
      biologicalSex:
        parsed.biologicalSex === 'female' ||
        parsed.biologicalSex === 'male' ||
        parsed.biologicalSex === 'other'
          ? parsed.biologicalSex
          : null,
      healthGoals: typeof parsed.healthGoals === 'string' ? parsed.healthGoals.slice(0, 500) : '',
      medicationsNotes:
        typeof parsed.medicationsNotes === 'string' ? parsed.medicationsNotes.slice(0, 500) : '',
    };
  } catch {
    return { heightInches: null, customRanges: {} };
  }
}

export function saveHealthProfilePreferences(
  prefs: HealthProfilePreferences,
): HealthProfilePreferences {
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY_HEALTH_PROFILE, JSON.stringify(prefs));
    } catch {
      // Ignore storage quota errors
    }
  }
  return prefs;
}

/**
 * Converts weight + height (inches) into BMI and clinical healthy/overweight weight bounds.
 * Clinical standard (CDC/WHO): Healthy BMI 18.5–24.9, Overweight 25.0–29.9, Obesity >= 30.0.
 */
export function computeWeightBmiBands(
  weightValue: number,
  unit: string,
  heightInches: number,
): {
  bmi: number;
  bmiCategory: 'Underweight' | 'Healthy' | 'Overweight' | 'Obesity';
  healthyLow: number;
  healthyHigh: number;
  overweightHigh: number;
} {
  const isKg = unit.toLowerCase().includes('kg');
  const weightLb = isKg ? weightValue * 2.2046226218 : weightValue;
  const bmi = Math.round(((weightLb * 703) / (heightInches * heightInches)) * 10) / 10;

  let bmiCategory: 'Underweight' | 'Healthy' | 'Overweight' | 'Obesity' = 'Healthy';
  if (bmi < 18.5) bmiCategory = 'Underweight';
  else if (bmi < 25) bmiCategory = 'Healthy';
  else if (bmi < 30) bmiCategory = 'Overweight';
  else bmiCategory = 'Obesity';

  const lbPerBmi = (heightInches * heightInches) / 703;
  const convert = (lb: number) =>
    Math.round((isKg ? lb / 2.2046226218 : lb) * 10) / 10;

  return {
    bmi,
    bmiCategory,
    healthyLow: convert(18.5 * lbPerBmi),
    healthyHigh: convert(24.9 * lbPerBmi),
    overweightHigh: convert(29.9 * lbPerBmi),
  };
}

const STANDARD_CLINICAL_RANGES: Record<string, ClinicalMetricRange> = {
  'Resting Heart Rate': {
    metricName: 'Resting Heart Rate',
    polarity: 'lower_better',
    healthyLow: 45,
    healthyHigh: 75,
    cautionLow: 40,
    cautionHigh: 90,
    sourceLabel: 'AHA adult resting range',
    guidance: 'Lower resting heart rate generally reflects stronger cardiovascular fitness; sustained spikes (>5 bpm above baseline) can signal stress, illness, or poor recovery.',
  },
  HRV: {
    metricName: 'HRV',
    polarity: 'higher_better',
    healthyLow: null,
    healthyHigh: null,
    sourceLabel: 'Personal 30-day baseline',
    guidance: 'Heart Rate Variability (SDNN) is highly individual. Track deviations against your 30-day rolling baseline rather than population averages.',
  },
  'VO2 Max': {
    metricName: 'VO2 Max',
    polarity: 'higher_better',
    healthyLow: 38,
    healthyHigh: 60,
    cautionLow: 30,
    sourceLabel: 'Cardiorespiratory fitness band',
    guidance: 'Higher VO2 Max is strongly correlated with long-term cardiovascular longevity.',
  },
  'Blood Pressure (Systolic)': {
    metricName: 'Blood Pressure (Systolic)',
    polarity: 'lower_better',
    healthyLow: 90,
    healthyHigh: 120,
    cautionLow: 85,
    cautionHigh: 130,
    sourceLabel: 'ACC/AHA normal <120 mmHg',
    guidance: 'Normal systolic pressure is below 120 mmHg; 120–129 is elevated, and 130+ is Stage 1 hypertension.',
  },
  'Blood Pressure (Diastolic)': {
    metricName: 'Blood Pressure (Diastolic)',
    polarity: 'lower_better',
    healthyLow: 60,
    healthyHigh: 80,
    cautionLow: 55,
    cautionHigh: 85,
    sourceLabel: 'ACC/AHA normal <80 mmHg',
    guidance: 'Normal diastolic pressure is below 80 mmHg; 80–89 is Stage 1 hypertension.',
  },
  'Blood Oxygen (SpO2)': {
    metricName: 'Blood Oxygen (SpO2)',
    polarity: 'higher_better',
    healthyLow: 95,
    healthyHigh: 100,
    cautionLow: 92,
    sourceLabel: 'Normal 95–100%',
    guidance: 'Healthy resting blood oxygen saturation is 95–100% at sea level.',
  },
  'Respiratory Rate': {
    metricName: 'Respiratory Rate',
    polarity: 'target_band',
    healthyLow: 12,
    healthyHigh: 20,
    cautionLow: 10,
    cautionHigh: 22,
    sourceLabel: 'Adult normal 12–20 breaths/min',
    guidance: 'Sudden upward shifts in resting respiratory rate often precede respiratory illness.',
  },
  'Daily Steps': {
    metricName: 'Daily Steps',
    polarity: 'higher_better',
    healthyLow: 7500,
    healthyHigh: 15000,
    cautionLow: 5000,
    sourceLabel: 'Evidence-based 7.5k–15k target',
    guidance: 'All-cause mortality risk drops steeply between 4,000 and 8,000–10,000 daily steps.',
  },
  'Active Energy': {
    metricName: 'Active Energy',
    polarity: 'higher_better',
    healthyLow: 350,
    healthyHigh: 900,
    cautionLow: 200,
    sourceLabel: 'Daily movement target',
    guidance: 'Active kilocalories burned through movement and exercise.',
  },
  'Workout Minutes': {
    metricName: 'Workout Minutes',
    polarity: 'higher_better',
    healthyLow: 22,
    healthyHigh: 90,
    sourceLabel: 'AHA 150 min/wk (~22 min/day)',
    guidance: 'AHA recommends at least 150 minutes of moderate aerobic activity per week.',
  },
  Weight: {
    metricName: 'Weight',
    polarity: 'target_band',
    healthyLow: null,
    healthyHigh: null,
    sourceLabel: 'Set height for BMI 18.5–24.9',
    guidance: 'Enter your height or a custom target range to overlay your healthy weight zone and BMI.',
  },
};

export function resolveMetricRange(
  metricName: string,
  unit: string,
  prefs: HealthProfilePreferences,
  sampleWeightValue?: number,
  recordRefLow?: number | null,
  recordRefHigh?: number | null,
): ClinicalMetricRange {
  const base = STANDARD_CLINICAL_RANGES[metricName] ?? {
    metricName,
    polarity: 'target_band' as const,
    healthyLow: recordRefLow ?? null,
    healthyHigh: recordRefHigh ?? null,
    sourceLabel:
      recordRefLow !== null || recordRefHigh !== null
        ? 'Lab reference range'
        : 'Personal baseline',
    guidance: 'Tracked against your rolling 30-day personal baseline.',
  };

  const custom = prefs.customRanges[metricName];
  if (custom && (custom.low !== null || custom.high !== null)) {
    return {
      ...base,
      healthyLow: custom.low,
      healthyHigh: custom.high,
      sourceLabel: 'Custom target range',
    };
  }

  if (metricName === 'Weight' && prefs.heightInches && sampleWeightValue !== undefined) {
    const bmiBands = computeWeightBmiBands(sampleWeightValue, unit, prefs.heightInches);
    return {
      ...base,
      healthyLow: bmiBands.healthyLow,
      healthyHigh: bmiBands.healthyHigh,
      cautionHigh: bmiBands.overweightHigh,
      sourceLabel: `Healthy BMI 18.5–24.9 (${Math.floor(prefs.heightInches / 12)}'${prefs.heightInches % 12}")`,
      guidance: `Healthy weight for ${Math.floor(prefs.heightInches / 12)}'${prefs.heightInches % 12}" is ${bmiBands.healthyLow}–${bmiBands.healthyHigh} ${unit}. Above ${bmiBands.overweightHigh} ${unit} corresponds to BMI ≥ 30.`,
    };
  }

  if (recordRefLow !== undefined && recordRefLow !== null) {
    return {
      ...base,
      healthyLow: base.healthyLow ?? recordRefLow,
      healthyHigh: base.healthyHigh ?? recordRefHigh ?? null,
    };
  }

  return base;
}

export type MetricStatusTone = 'optimal' | 'watch' | 'alert' | 'neutral';

export interface MetricStatusEvaluation {
  tone: MetricStatusTone;
  label: string;
}

export function evaluateMetricValue(
  value: number,
  range: ClinicalMetricRange,
  baselineMean30d: number | null,
  baselineSd30d: number | null,
): MetricStatusEvaluation {
  const hasRange = range.healthyLow !== null || range.healthyHigh !== null;

  if (hasRange) {
    const belowHealthy = range.healthyLow !== null && value < range.healthyLow;
    const aboveHealthy = range.healthyHigh !== null && value > range.healthyHigh;

    if (!belowHealthy && !aboveHealthy) {
      return { tone: 'optimal', label: 'In healthy range' };
    }

    // Check caution bounds if defined
    const belowCaution =
      range.cautionLow !== undefined &&
      range.cautionLow !== null &&
      value < range.cautionLow;
    const aboveCaution =
      range.cautionHigh !== undefined &&
      range.cautionHigh !== null &&
      value > range.cautionHigh;

    if (belowCaution || aboveCaution) {
      return {
        tone: 'alert',
        label: belowCaution ? 'Well below range' : 'Well above range',
      };
    }

    // If higher_better and above healthyHigh (e.g., 16,000 steps or VO2 Max 62), that's still optimal!
    if (range.polarity === 'higher_better' && aboveHealthy) {
      return { tone: 'optimal', label: 'Above target' };
    }
    if (range.polarity === 'lower_better' && belowHealthy) {
      return { tone: 'optimal', label: 'Optimal' };
    }

    return {
      tone: 'watch',
      label: belowHealthy ? 'Below range' : 'Above range',
    };
  }

  // Personal baseline fallback (e.g., HRV)
  if (baselineMean30d !== null && baselineSd30d !== null && baselineSd30d > 0) {
    const z = (value - baselineMean30d) / baselineSd30d;
    if (Math.abs(z) <= 1.0) {
      return { tone: 'optimal', label: 'Within baseline' };
    }
    if (range.polarity === 'higher_better') {
      return z > 1
        ? { tone: 'optimal', label: 'Above baseline' }
        : z < -1.5
          ? { tone: 'alert', label: 'Suppressed' }
          : { tone: 'watch', label: 'Below baseline' };
    }
    if (range.polarity === 'lower_better') {
      return z < -1
        ? { tone: 'optimal', label: 'Below baseline' }
        : z > 1.5
          ? { tone: 'alert', label: 'Elevated' }
          : { tone: 'watch', label: 'Above baseline' };
    }
    return Math.abs(z) > 1.5
      ? { tone: 'alert', label: 'Outside baseline' }
      : { tone: 'watch', label: 'Shifting' };
  }

  return { tone: 'neutral', label: 'Recorded' };
}
