export interface SupabaseConfig {
  url: string;
  publishableKey: string;
}

interface RuntimeHealthLedgerConfig {
  supabaseUrl?: string;
  supabasePublishableKey?: string;
}

export function getSupabaseConfig(): SupabaseConfig | null {
  const runtimeCfg = (
    globalThis as typeof globalThis & { __HEALTHLEDGER_CONFIG__?: RuntimeHealthLedgerConfig }
  ).__HEALTHLEDGER_CONFIG__;

  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || runtimeCfg?.supabaseUrl?.trim();
  const publishableKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    runtimeCfg?.supabasePublishableKey?.trim();

  if (!url || !publishableKey) {
    return null;
  }

  return { url, publishableKey };
}

export function isSupabaseConfigured(): boolean {
  return getSupabaseConfig() !== null;
}
