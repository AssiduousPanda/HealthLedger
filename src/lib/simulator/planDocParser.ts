import type { UpsertInsurancePlanInput } from '@/lib/vault/phase3Records';
import type { PlanType } from '@/types/database';

export interface ExtractedPlanDraft extends Partial<UpsertInsurancePlanInput> {
  copayDoctor?: string;
  copaySpecialist?: string;
  copayRx?: string;
  networkName?: string;
  networkNotes?: string;
  primaryCareSummary?: string;
  specialistSummary?: string;
  genericDrugsSummary?: string;
  documentNotes?: string;
  detectedFields: string[];
  missingFields: string[];
}

const KNOWN_CARRIERS: ReadonlyArray<{ pattern: RegExp; canonical: string; shortPrefix: RegExp }> = [
  { pattern: /\bregence\b/i, canonical: 'Regence BlueShield', shortPrefix: /^regence(?:\s+blueshield)?\s+/i },
  { pattern: /\bpremera\b/i, canonical: 'Premera Blue Cross', shortPrefix: /^premera(?:\s+blue\s+cross)?\s+/i },
  { pattern: /\bkaiser\b/i, canonical: 'Kaiser Permanente', shortPrefix: /^kaiser(?:\s+permanente)?\s+/i },
  { pattern: /\bunited\s*healthcare\b|\buhc\b/i, canonical: 'UnitedHealthcare', shortPrefix: /^united\s*healthcare\s+/i },
  { pattern: /\baetna\b/i, canonical: 'Aetna', shortPrefix: /^aetna\s+/i },
  { pattern: /\bcigna\b/i, canonical: 'Cigna', shortPrefix: /^cigna\s+/i },
  { pattern: /\bmolina\b/i, canonical: 'Molina Healthcare', shortPrefix: /^molina(?:\s+healthcare)?\s+/i },
  { pattern: /\bambetter\b/i, canonical: 'Ambetter', shortPrefix: /^ambetter\s+/i },
  { pattern: /\blifewise\b/i, canonical: 'LifeWise', shortPrefix: /^lifewise\s+/i },
  { pattern: /\boscar\b/i, canonical: 'Oscar', shortPrefix: /^oscar\s+/i },
  { pattern: /\bblue\s*cross\s*blue\s*shield\b|\bbcbs\b/i, canonical: 'Blue Cross Blue Shield', shortPrefix: /^bcbs\s+/i },
];

function parseMoney(raw: string | undefined): number | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[$,\s]/g, '');
  const val = Number(cleaned);
  return Number.isFinite(val) && val >= 0 ? Math.round(val * 100) / 100 : null;
}

function extractPairAfterKeyword(
  text: string,
  sectionPattern: RegExp,
): { individual: number | null; family: number | null } {
  const globalFlags = sectionPattern.flags.includes('g')
    ? sectionPattern.flags
    : `${sectionPattern.flags}g`;
  const re = new RegExp(sectionPattern.source, globalFlags);

  let bestPartial: { individual: number | null; family: number | null } = {
    individual: null,
    family: null,
  };

  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    const lineRest = text
      .slice(match.index + match[0].length, match.index + match[0].length + 90)
      .split('\n')[0];
    if (/\.{2,}\s*\d+/.test(lineRest)) {
      continue;
    }

    // Never reach back across a newline onto a preceding Deductible row when matching Out-of-Pocket Max
    const lineStart = text.lastIndexOf('\n', Math.max(0, match.index - 1)) + 1;
    const lookback = Math.max(lineStart, match.index - 45);
    const immediateWindow = text.slice(lookback, match.index + 240);
    if (!immediateWindow.includes('$')) {
      continue;
    }
    if (/\b(?:example|for\s+instance|suppose|illustration)\b/i.test(text.slice(Math.max(0, match.index - 180), match.index + 60))) {
      continue;
    }

    const slice = text.slice(lookback, match.index + 320);

    // 1. "$2,500 individual / $5,000 family"
    const slashPair =
      /\$\s*([\d,]+(?:\.\d{2})?)\s*(?:individual|indiv\.?|per\s+insured|person|self)?\s*\/\s*\$\s*([\d,]+(?:\.\d{2})?)\s*(?:family)?/i.exec(
        slice,
      );
    if (slashPair) {
      const ind = parseMoney(slashPair[1]);
      const fam = parseMoney(slashPair[2]);
      if (ind !== null && (fam === null || ind <= fam)) {
        return { individual: ind, family: fam };
      }
    }

    // Prefix table-row form: "Individual deductible   $6,000" or "Individual out-of-pocket maximum   $10,150"
    // Require no intervening newline between the "Individual" / "Family" row label and its dollar value so "Individual OOP $10,150\nFamily OOP" cannot cross rows
    const indivPrefix =
      /(?:^|\n)\s*(?:individual|self-only|single)\b(?![),])[^\n$]{0,65}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(
        slice,
      );

    const famPrefix =
      /(?:^|\n)\s*family\b(?![),])[^\n$]{0,65}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(slice);
    const famSuffix =
      famPrefix
        ? null
        : /\$\s*([\d,]+(?:\.\d{2})?)\s*(?:deductible|out-of-pocket[\s-]+(?:limit|maximum))?\s*\(?(?:per\s+)?family\)?/i.exec(
            slice,
          );
    const indivSuffix =
      indivPrefix
        ? null
        : /\$\s*([\d,]+(?:\.\d{2})?)\s*(?:deductible|out-of-pocket[\s-]+(?:limit|maximum))?\s*\(?(?:individual|per\s+insured|per\s+person|self-only|single)\)?/i.exec(
            slice,
          );

    let individual = parseMoney(indivSuffix?.[1] ?? indivPrefix?.[1]);
    let family = parseMoney(famSuffix?.[1] ?? famPrefix?.[1]);

    if (individual !== null && family !== null && individual > family) {
      const tmp = individual;
      individual = family;
      family = tmp;
    }

    if (individual !== null && family !== null) {
      return { individual, family };
    }

    if (individual === null && family === null) {
      const afterKeyword = text.slice(match.index, match.index + 140);
      const firstDollar = /\$\s*([\d,]+(?:\.\d{2})?)/.exec(afterKeyword);
      const fallbackInd = parseMoney(firstDollar?.[1]);
      if (fallbackInd !== null && bestPartial.individual === null) {
        bestPartial = { individual: fallbackInd, family: null };
      }
    } else if (bestPartial.individual === null) {
      bestPartial = { individual, family };
    }
  }

  return bestPartial;
}

const OTHER_BENEFIT_ROW_BOUNDARY =
  /(?:^\s*preventive\b|\bpreventive\s+care\b|\bdiagnostic\s+test\b|\bimaging\s*\(|\bpreferred\s+brand\s+drugs?\b|^\s*brand\s+drugs?\b|\bspecialty\s+drugs?\b|\bfacility\s+fee\b|\bemergency\s+room\b|\burgent\s+care\b|^coinsurance\b|^deductible\b|^out-of-pocket\b)/i;

function isAnotherRowHeader(line: string, targetCategory: 'pcp' | 'specialist' | 'rx'): boolean {
  if (OTHER_BENEFIT_ROW_BOUNDARY.test(line)) return true;
  if (targetCategory !== 'pcp' && /\bprimary\s+care\b/i.test(line)) return true;
  if (targetCategory !== 'specialist' && /\bspecialist\s+(?:visit|office|copay|care)\b/i.test(line)) {
    return true;
  }
  if (targetCategory !== 'rx' && /\bgeneric\s+drugs?\b/i.test(line)) return true;
  return false;
}

function findRowBoundedBenefitWindow(
  lines: readonly string[],
  labelPattern: RegExp,
  targetCategory: 'pcp' | 'specialist' | 'rx',
): string | null {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!labelPattern.test(line)) continue;
    // Skip Table of Contents dotted leader lines
    if (/\.{2,}\s*\d+$/.test(line)) continue;

    const windowLines: string[] = [];
    const lineHasInlineCost =
      /(?:\$\s*\d|\bno\s+charge\b|\d+\s*%\s*coinsurance)/i.test(line);

    // In 2/3-column SBCs and booklets, the top of the right-hand cost cell (or retail Rx tier above mail-order, interleaved with left-column section labels) often renders 1-6 lines above the row label
    if (!lineHasInlineCost || targetCategory === 'rx') {
      const lookbackRows = targetCategory === 'rx' ? 6 : 2;
      for (let up = i - 1; up >= Math.max(0, i - lookbackRows); up--) {
        const prev = lines[up];
        if (isAnotherRowHeader(prev, targetCategory)) {
          break;
        }
        if (targetCategory !== 'pcp' && /\bfirst\s+(?:two|\d+)\s+visits?\b/i.test(prev)) {
          break;
        }
        if (
          /(?:\$\s*\d|\bretail\b|\bfirst\s+(?:two|\d+)\b|\bdeductible\s+does\s+not\s+apply\b|\bno\s+charge\b)/i.test(
            prev,
          )
        ) {
          windowLines.unshift(prev);
        }
      }
    }

    windowLines.push(line);

    for (let down = i + 1; down <= Math.min(lines.length - 1, i + 3); down++) {
      const next = lines[down];
      if (isAnotherRowHeader(next, targetCategory)) break;
      if (/^page\s+\d+\s+of\s+\d+$/i.test(next)) break;
      windowLines.push(next);
    }

    const joined = windowLines.join(' ');
    if (/(?:\$\s*\d|\bno\s+charge\b|\bcopay|\bcoinsurance\b)/i.test(joined)) {
      return joined;
    }
  }
  return null;
}

function extractCopayFromRowWindow(windowText: string | null): {
  copay?: string;
  summary?: string;
} {
  if (!windowText) return {};

  // Strip trailing out-of-network / limitation noise for cleaner summary
  const cleaned = windowText.replace(/\s+/g, ' ').trim();

  // Tiered primary care: "First two visits: $1 copay ... Additional visits: $30 copay" or "First 2 ... $1 copay, then $40 copay"
  const tieredMatch =
    /(?:additional\s+visits?\s*:\s*|then\s+)\$\s*([\d,]+(?:\.\d{2})?)\s*(?:copay)?/i.exec(cleaned);
  if (tieredMatch) {
    const amt = parseMoney(tieredMatch[1]);
    if (amt !== null) {
      const firstMatch = /first\s+(?:two|\d+)[^$]{0,60}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(cleaned);
      const firstAmt = parseMoney(firstMatch?.[1]);
      const summary =
        firstAmt !== null
          ? `First 2 visits $${firstAmt} copay, then $${amt} copay`
          : `$${amt} copay`;
      return { copay: String(amt), summary };
    }
  }

  // Explicit retail / visit copay (prioritize retail over 90-day mail-order home delivery)
  const retailMatch = /\$\s*([\d,]+(?:\.\d{2})?)\s*copay\s*\/\s*retail/i.exec(cleaned);
  if (retailMatch) {
    const retailAmt = parseMoney(retailMatch[1]);
    const homeMatch = /\$\s*([\d,]+(?:\.\d{2})?)\s*copay\s*\/\s*home\s+delivery/i.exec(cleaned);
    const homeAmt = parseMoney(homeMatch?.[1]);
    if (retailAmt !== null) {
      return {
        copay: String(retailAmt),
        summary:
          homeAmt !== null
            ? `$${retailAmt} retail / $${homeAmt} home delivery`
            : `$${retailAmt} retail copay`,
      };
    }
  }

  const copayMatch =
    /\$\s*([\d,]+(?:\.\d{2})?)\s*(?:copay(?:ment)?(?:\s*\/\s*visit)?|\/\s*visit|per\s+visit)/i.exec(
      cleaned,
    ) ?? /\$\s*([\d,]+(?:\.\d{2})?)/.exec(cleaned);

  if (copayMatch) {
    const amt = parseMoney(copayMatch[1]);
    if (amt !== null) {
      const dedWaived = /deductible\s+(?:does\s+not\s+apply|waived)/i.test(cleaned);
      return {
        copay: String(amt),
        summary: dedWaived ? `$${amt} copay (deductible waived)` : `$${amt} copay`,
      };
    }
  }

  if (/\bno\s+charge\b|\$0\b/i.test(cleaned)) {
    return { copay: '0', summary: 'No charge ($0)' };
  }

  return {};
}

export function normalizePlanTitle(rawName: string, carrierCanonical?: string): string {
  let cleaned = rawName
    .replace(/\s*\|\s*Plan\s+Type.*$/i, '')
    .replace(/\s*Coverage\s+for\s*:.*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (carrierCanonical) {
    const carrierEntry = KNOWN_CARRIERS.find((c) => c.canonical === carrierCanonical);
    if (carrierEntry) {
      const stripped = cleaned.replace(carrierEntry.shortPrefix, '').trim();
      if (stripped.length >= 4) {
        cleaned = stripped;
      }
    }
  }

  return cleaned;
}

export function parsePlanDocumentsText(
  rawText: string,
  fileNames: readonly string[] = [],
): ExtractedPlanDraft {
  const text = rawText.replace(/\r/g, '');
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const combinedHintText = `${fileNames.join(' ')}\n${text}`;
  const detectedFields: string[] = [];
  const missingFields: string[] = [];

  const result: ExtractedPlanDraft = {
    detectedFields,
    missingFields,
  };

  // 1. Plan year (coverage period, form codes like (01-2026) or 01012025, title year)
  const coverageYear =
    /(?:coverage\s+period|plan\s+year|effective(?:\s+date)?|benefit\s+year)[^\n]{0,60}\b(202[4-9]|203\d)\b/i.exec(
      combinedHintText,
    ) ??
    /\b(202[4-9]|203\d)\s+Medical\s+Benefits\b/i.exec(combinedHintText) ??
    /\b\d{5}[A-Z]{2}\d{7}\s*\(\d{2}-(202[4-9]|203\d)\)/i.exec(combinedHintText) ??
    /\(\d{2}-(202[4-9]|203\d)\)/.exec(combinedHintText) ??
    /\b(202[4-9]|203\d)\b/.exec(fileNames.join(' ')) ??
    /\b(202[5-9]|203\d)\b/.exec(text.slice(0, 2000));
  if (coverageYear) {
    result.plan_year = Number(coverageYear[1]);
    detectedFields.push('Plan year');
  }

  // 2. Carrier
  for (const entry of KNOWN_CARRIERS) {
    if (entry.pattern.test(`${fileNames.join(' ')}\n${text.slice(0, 6000)}`)) {
      result.carrier_name = entry.canonical;
      detectedFields.push('Carrier');
      break;
    }
  }

  // 3. Plan name (SBC Carrier: Plan header, Schedule of Benefits title, Booklet cover, or named metal tier)
  const sbcCarrierColonPlan =
    /(?:Regence\s+BlueShield|Premera\s+Blue\s+Cross|Kaiser\s+Permanente|UnitedHealthcare|Aetna|Cigna|Molina\s+Healthcare|Ambetter|LifeWise)\s*:\s*([A-Za-z0-9][^\n|]{3,70}?)(?=\s{2,}Coverage\s+for|\s*\||\n)/i.exec(
      text.slice(0, 2500),
    )?.[1];

  const scheduleOfBenefitsPlan =
    /SCHEDULE\s+OF\s+BENEFITS\s*\n+\s*([A-Za-z0-9][^\n]{3,70})/i.exec(text)?.[1];

  const carrierNextLine =
    /(?:^|\n)\s*(?:Premera\s+Blue\s+Cross|Regence\s+BlueShield|Kaiser\s+Permanente|UnitedHealthcare|Aetna|Cigna)\s*\n+\s*([^\n]{4,70})/i.exec(
      text.slice(0, 1500),
    )?.[1];
  const cleanedCarrierNextLine =
    carrierNextLine &&
    !/^(?:benefit\s+booklet|for\s+individuals|individual\s+group|member|table\s+of\s+contents|summary\s+of|www\.|\d{5}[A-Z]{2})/i.test(
      carrierNextLine.trim(),
    )
      ? carrierNextLine
      : undefined;

  const explicitPlanLabel = /\bplan\s*name\s*[:\-]\s*([^\n|]{4,80})/i.exec(text)?.[1];
  const namedMetalPlan = /\b(Cascade\s+(?:Bronze|Silver|Gold|Platinum)(?:\s+HDHP)?)\b/i.exec(
    combinedHintText,
  )?.[1];

  const rawPlanName =
    sbcCarrierColonPlan ??
    scheduleOfBenefitsPlan ??
    explicitPlanLabel ??
    cleanedCarrierNextLine ??
    namedMetalPlan;

  if (rawPlanName) {
    result.plan_name = normalizePlanTitle(rawPlanName, result.carrier_name);
    detectedFields.push('Plan name');
  } else if (fileNames.length > 0) {
    const cleaned = fileNames[0]
      .replace(/\.[^.]+$/, '')
      .replace(/[_-]+/g, ' ')
      .trim();
    if (cleaned.length >= 3) {
      result.plan_name = normalizePlanTitle(cleaned, result.carrier_name);
      detectedFields.push('Plan name (from file)');
    }
  }

  // 4. Plan type (explicit Plan Type header, full organization name, policy code, or HDHP title)
  const titleHint = `${result.plan_name ?? ''} ${fileNames.join(' ')}`;
  const explicitPlanTypeHeader = /\bPlan\s+Type\s*:\s*(EPO|PPO|HMO|POS|HDHP)\b/i.exec(
    text.slice(0, 4000),
  )?.[1];

  const pickPlanType = (): PlanType | undefined => {
    if (/\b(?:hdhp|high\s+deductible|hsa[\s-]*eligible)\b/i.test(titleHint)) return 'HDHP_HSA';
    if (explicitPlanTypeHeader) {
      const upper = explicitPlanTypeHeader.toUpperCase();
      if (upper === 'HDHP') return 'HDHP_HSA';
      if (upper === 'POS' || upper === 'PPO') return 'PPO';
      if (upper === 'EPO') return 'EPO';
      if (upper === 'HMO') return 'HMO';
    }
    if (/\bexclusive\s+provider\s+organization\b|\(\s*EPO\s*\)|\bWW\d{4}[A-Z]*EPO[A-Z]*\b/i.test(text)) {
      return 'EPO';
    }
    if (/\bpreferred\s+provider\s+organization\b|\(\s*PPO\s*\)/i.test(text)) return 'PPO';
    if (/\bhealth\s+maintenance\s+organization\b|\(\s*HMO\s*\)/i.test(text)) return 'HMO';
    if (/\b(?:hdhp|high\s+deductible\s+health\s+plan|hsa[\s-]*qualified)\b/i.test(text)) {
      return 'HDHP_HSA';
    }
    if (/\bepo\b/i.test(combinedHintText)) return 'EPO';
    if (/\bppo\b/i.test(combinedHintText)) return 'PPO';
    if (/\bhmo\b/i.test(combinedHintText)) return 'HMO';
    if (/\bIn-Network\s+Provider\s+Only\b/i.test(text)) return 'EPO';
    return undefined;
  };

  const detectedType = pickPlanType();
  if (detectedType) {
    result.plan_type = detectedType;
    detectedFields.push('Plan type');
  }

  // 5. Deductibles (Individual & Family)
  const ded = extractPairAfterKeyword(
    text,
    /(?:what\s+is\s+the\s+overall\s+deductible|deductible\s+per\s+calendar\s+year|overall\s+deductible|annual\s+deductible|in-network\s+deductible|individual\s+deductible|\bdeductible\b)/i,
  );
  if (ded.individual !== null) {
    result.annual_deductible_individual = ded.individual;
    detectedFields.push('Individual deductible');
  } else {
    missingFields.push('Individual deductible');
  }
  if (ded.family !== null) {
    result.annual_deductible_family = ded.family;
    detectedFields.push('Family deductible');
  }

  // 6. Out-of-pocket max
  const oop = extractPairAfterKeyword(
    text,
    /(?:what\s+is\s+the\s+out-of-pocket\s+limit|out-of-pocket[\s-]+(?:limit|max(?:imum)?)(?:\s+per\s+calendar\s+year)?|individual\s+out-of-pocket\s+maximum|annual\s+oop[\s-]+max(?:imum)?)/i,
  );
  if (oop.individual !== null) {
    result.oop_max_individual = oop.individual;
    detectedFields.push('Individual OOP max');
  } else {
    missingFields.push('Individual OOP max');
  }
  if (oop.family !== null) {
    result.oop_max_family = oop.family;
    detectedFields.push('Family OOP max');
  }

  // 7. Coinsurance (support multi-line Schedule/Overview tables & SBC cells, excluding educational "Example:" sections)
  const coinsCandidates: RegExp[] = [
    /(?:^|\n)\s*Coinsurance\s+(?:In-Network\s+Providers?(?:\s+Out-of-Network\s+Providers?)?\s*\n\s*)?(\d{1,2})\s*%/gi,
    /\bcoinsurance\b(?:\s*\([^)]*\))?[^\n%]{0,40}?\b(\d{1,2})\s*%/gi,
    /\b(\d{1,2})\s*%\s*coinsurance\b/gi,
    /after\s+deductible[^\n%]{0,40}?(?:you\s+pay\s*)?\b(\d{1,2})\s*%/gi,
  ];
  let chosenCoinsPct: number | null = null;
  for (const candRe of coinsCandidates) {
    let cm: RegExpExecArray | null;
    while ((cm = candRe.exec(text)) !== null) {
      const contextStart = Math.max(0, cm.index - 260);
      const contextWindow = text.slice(contextStart, cm.index + 90);
      if (/\b(?:example\s*:|for\s+instance|suppose|illustration|0%\s*coinsurance)\b/i.test(contextWindow)) {
        continue;
      }
      const pct = Number(cm[1]);
      if (Number.isFinite(pct) && pct > 0 && pct <= 100) {
        chosenCoinsPct = pct;
        break;
      }
    }
    if (chosenCoinsPct !== null) break;
  }
  if (chosenCoinsPct !== null) {
    result.coinsurance_rate = Math.round(chosenCoinsPct) / 100;
    detectedFields.push('Coinsurance rate');
  }

  // 8. Monthly premium, APTC subsidy, and Employer HSA seed
  const premMatch =
    /(?:gross\s+monthly\s+premium|total\s+monthly\s+premium|monthly\s+premium|your\s+monthly\s+(?:rate|cost)|employee\s+monthly\s+contribution|monthly\s+plan\s+cost)[^\d$\n]{0,30}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(
      text,
    );
  const perPayMatch =
    /(?:bi-?weekly\s+(?:premium|deduction|cost)|per\s+pay\s+period)[^\d$\n]{0,30}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(
      text,
    );

  if (premMatch) {
    const amt = parseMoney(premMatch[1]);
    if (amt !== null) {
      result.monthly_premium = amt;
      detectedFields.push('Monthly premium');
    }
  } else if (perPayMatch) {
    const perPay = parseMoney(perPayMatch[1]);
    if (perPay !== null) {
      result.monthly_premium = Math.round(((perPay * 26) / 12) * 100) / 100;
      detectedFields.push('Monthly premium (converted from biweekly)');
    }
  } else {
    missingFields.push('Monthly premium');
  }

  const aptcMatch =
    /(?:aptc|advance\s+premium\s+tax\s+credit|monthly\s+tax\s+credit|premium\s+tax\s+credit|financial\s+help|monthly\s+subsidy)[^\d$\n]{0,30}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(
      text,
    );
  if (aptcMatch) {
    const amt = parseMoney(aptcMatch[1]);
    if (amt !== null) {
      result.estimated_monthly_aptc = amt;
      detectedFields.push('Monthly APTC tax credit');
    }
  }

  const hsaSeedMatch =
    /(?:employer\s+hsa(?:\s+(?:seed|contribution|match))?|company\s+hsa\s+contribution|annual\s+hsa\s+employer)[^\d$\n]{0,30}\$\s*([\d,]+(?:\.\d{2})?)/i.exec(
      text,
    );
  if (hsaSeedMatch) {
    const amt = parseMoney(hsaSeedMatch[1]);
    if (amt !== null) {
      result.employer_hsa_seed = amt;
      detectedFields.push('Employer HSA seed');
    }
  }

  // 9. Row-bounded Copays & human-readable benefit summaries
  const docLabel =
    /(?:primary\s+care\s+(?:visit|provider\s+copay|office(?:\s+visit)?|services?)|pcp\s+visit)/i;
  const pcpExtracted = extractCopayFromRowWindow(
    findRowBoundedBenefitWindow(lines, docLabel, 'pcp'),
  );
  if (pcpExtracted.copay !== undefined) {
    result.copayDoctor = pcpExtracted.copay;
    result.primaryCareSummary = pcpExtracted.summary;
    detectedFields.push('Primary care copay');
  }

  const specLabel = /\bspecialist\s+(?:visit|copay|office(?:\s+visit)?|care|services?)\b/i;
  const specExtracted = extractCopayFromRowWindow(
    findRowBoundedBenefitWindow(lines, specLabel, 'specialist'),
  );
  if (specExtracted.copay !== undefined) {
    result.copaySpecialist = specExtracted.copay;
    result.specialistSummary = specExtracted.summary;
    detectedFields.push('Specialist copay');
  }

  const rxLabel =
    /(?:^\s*generic\s+drugs?\b|\bpreferred\s+generic\s+drugs?\b|\btier\s*1\s+(?:drugs?|rx|prescription)\b)/i;
  const rxExtracted = extractCopayFromRowWindow(
    findRowBoundedBenefitWindow(lines, rxLabel, 'rx'),
  );
  if (rxExtracted.copay !== undefined) {
    result.copayRx = rxExtracted.copay;
    result.genericDrugsSummary = rxExtracted.summary;
    detectedFields.push('Rx copay');
  }

  // 10. Network name & document provenance notes
  const networkMatch =
    /(?:network\s*name|network)\s*[:\-]\s*([^\n]{3,60})/i.exec(text) ??
    /\b(Individual\s+and\s+Family\s+Network|Individual\s+Signature|Individual\s+Connect|Preferred\s+Provider\s+Network)\b/i.exec(
      text,
    );
  if (networkMatch?.[1]) {
    result.networkName = networkMatch[1].replace(/\s+/g, ' ').trim();
    detectedFields.push('Network name');
  }

  if (fileNames.length > 0) {
    result.documentNotes = `Document: ${fileNames.join(', ')}`;
  }

  return result;
}
