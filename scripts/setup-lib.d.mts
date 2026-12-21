export const REQUIRED_ENV_KEYS: readonly string[];
export const OPTIONAL_ENV_KEYS: readonly string[];

export interface EnvValidationResult {
  ok: boolean;
  present: string[];
  missing: string[];
  optionalPresent: string[];
  optionalMissing: string[];
  warnings: string[];
}

export function isPlaceholderOrEmpty(value: string | undefined | null): boolean;
export function parseEnvFile(content: string): Map<string, string>;
export function upsertEnvContent(
  existingContent: string,
  updates: Record<string, string | undefined>,
): string;
export function generateCronSecret(): string;
export function validateEnvMap(envMap: Map<string, string>): EnvValidationResult;
