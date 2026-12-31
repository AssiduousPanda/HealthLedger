/**
 * Pure helpers for the mandatory 64-hex Recovery Key quiz (`M3a`).
 */

export interface RecoveryQuizChallenge {
  groupIndices: [number, number]; // 0-based indices into the 8 groups
}

export function splitRecoveryKeyGroups(formattedKey: string): string[] {
  const cleaned = formattedKey.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  if (cleaned.length !== 64) {
    throw new Error('Recovery key must contain exactly 64 hexadecimal characters');
  }
  const groups: string[] = [];
  for (let i = 0; i < 64; i += 8) {
    groups.push(cleaned.slice(i, i + 8));
  }
  return groups;
}

export function pickRecoveryQuizChallenge(randomFn: () => number = Math.random): RecoveryQuizChallenge {
  const first = Math.floor(randomFn() * 8) % 8;
  let second = Math.floor(randomFn() * 7) % 7;
  if (second >= first) second += 1;
  const pair: [number, number] = first < second ? [first, second] : [second, first];
  return { groupIndices: pair };
}

export function verifyRecoveryQuizAnswers(
  formattedKey: string,
  challenge: RecoveryQuizChallenge,
  answers: [string, string],
): boolean {
  const groups = splitRecoveryKeyGroups(formattedKey);
  const [i1, i2] = challenge.groupIndices;
  const norm = (val: string) => val.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return norm(answers[0]) === groups[i1] && norm(answers[1]) === groups[i2];
}
