'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Shield } from 'lucide-react';
import { useVault } from '@/components/vault/VaultProvider';
import { getSupabaseBrowserClient } from '@/lib/supabase/client';

export default function LoginPage() {
  const router = useRouter();
  const { status, refreshAccountState } = useVault();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const supabase = getSupabaseBrowserClient();
      const { error: signInErr } = await supabase.auth.signInWithPassword({
        email: email.trim(),
        password,
      });
      if (signInErr) {
        setError(signInErr.message);
        return;
      }
      await refreshAccountState();
      router.replace('/');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in');
    } finally {
      setBusy(false);
    }
  }

  if (status === 'unconfigured') {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-[#F7F8F9] px-4">
        <div className="max-w-md rounded-xl border border-[#E2E6EC] bg-white p-7">
          <h1 className="text-xl font-semibold text-[#0F172A]">Supabase not configured</h1>
          <p className="mt-2 text-sm text-[#475569]">
            Add <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">NEXT_PUBLIC_SUPABASE_URL</code>{' '}
            and{' '}
            <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">
              NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY
            </code>{' '}
            to <code className="rounded bg-[#EEF1F4] px-1.5 py-0.5">.env.local</code> to enable
            authentication.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[#F7F8F9] px-4 py-12">
      <div className="w-full max-w-md rounded-xl border border-[#E2E6EC] bg-white p-7">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-[#0F5132] text-white">
            <Shield className="h-5 w-5" />
          </div>
          <div>
            <h1 className="text-xl font-semibold text-[#0F172A]">HealthLedger Vault</h1>
            <p className="text-sm text-[#475569]">Invite-only encrypted household vault</p>
          </div>
        </div>

        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <div>
            <label htmlFor="login-email" className="block text-sm font-medium text-[#0F172A]">
              Email address
            </label>
            <input
              id="login-email"
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              autoComplete="email"
              required
              className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2.5 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
            />
          </div>

          <div>
            <label htmlFor="login-password" className="block text-sm font-medium text-[#0F172A]">
              Account password
            </label>
            <input
              id="login-password"
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              autoComplete="current-password"
              required
              className="mt-1.5 w-full rounded-lg border border-[#E2E6EC] bg-white px-3.5 py-2.5 text-sm text-[#0F172A] focus:border-[#0F5132] focus:outline-none"
            />
          </div>

          {error && (
            <div className="rounded-lg border border-[#FECACA] bg-[#FEF2F2] px-3.5 py-2.5 text-sm text-[#B91C1C]">
              {error}
            </div>
          )}

          <button
            type="submit"
            disabled={busy}
            className="hl-transition w-full rounded-lg bg-[#0F5132] px-4 py-2.5 text-sm font-medium text-white hover:bg-[#0B3D26] disabled:opacity-50"
          >
            {busy ? 'Signing in...' : 'Sign in'}
          </button>
        </form>

        <p className="mt-5 text-xs leading-relaxed text-[#475569]">
          Public signups are disabled by policy. Accounts are provisioned in Supabase Auth by the
          household administrator, and all PHI decryption happens locally in your browser.
        </p>
      </div>
    </div>
  );
}
