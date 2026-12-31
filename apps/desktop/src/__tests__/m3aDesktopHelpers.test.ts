import { describe, expect, it } from 'vitest';
import {
  pickRecoveryQuizChallenge,
  splitRecoveryKeyGroups,
  verifyRecoveryQuizAnswers,
} from '../lib/recoveryQuiz';
import { isValidThemeId, THEME_OPTIONS } from '../lib/theme';

const SAMPLE_KEY = 'AAAAAAAA-BBBBBBBB-CCCCCCCC-DDDDDDDD-EEEEEEEE-FFFFFFFF-11111111-22222222';

describe('M3a Desktop helpers', () => {
  it('splits, picks distinct indices, and validates 64-hex recovery key quiz answers', () => {
    const groups = splitRecoveryKeyGroups(SAMPLE_KEY);
    expect(groups).toHaveLength(8);
    expect(groups[0]).toBe('AAAAAAAA');
    expect(groups[7]).toBe('22222222');

    const challenge = pickRecoveryQuizChallenge(() => 0.5);
    expect(challenge.groupIndices[0]).not.toBe(challenge.groupIndices[1]);

    const [a, b] = challenge.groupIndices;
    expect(
      verifyRecoveryQuizAnswers(SAMPLE_KEY, challenge, [groups[a].toLowerCase(), groups[b]]),
    ).toBe(true);
    expect(verifyRecoveryQuizAnswers(SAMPLE_KEY, challenge, ['00000000', groups[b]])).toBe(false);
    expect(() => splitRecoveryKeyGroups('too-short')).toThrow(/64 hexadecimal/);
  });

  it('exposes the 3 supported desktop themes', () => {
    expect(THEME_OPTIONS.map((t) => t.id)).toEqual(['stone', 'spruce', 'editorial']);
    expect(isValidThemeId('stone')).toBe(true);
    expect(isValidThemeId('spruce')).toBe(true);
    expect(isValidThemeId('editorial')).toBe(true);
    expect(isValidThemeId('neon')).toBe(false);
  });
});
