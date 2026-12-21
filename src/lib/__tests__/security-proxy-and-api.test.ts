import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { GET as keepaliveGet } from '@/app/api/health/keepalive/route';
import { buildCspHeader, proxy } from '@/proxy';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('CSP & Security Headers (src/proxy.ts)', () => {
  it('enforces strict nonce-based CSP in production without unsafe-inline scripts or unsafe-eval', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const csp = buildCspHeader('test-nonce-123', 'https://myvault.supabase.co');

    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("'nonce-test-nonce-123'");
    expect(csp).toContain("'strict-dynamic'");
    expect(csp).toContain("'wasm-unsafe-eval'");
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('upgrade-insecure-requests');
    expect(csp).toContain('https://myvault.supabase.co');
    expect(csp).toContain('wss://myvault.supabase.co');
    expect(csp).toContain('http://localhost:11434');
    expect(csp).toContain('http://127.0.0.1:11434');

    // Verify script-src specifically never permits 'unsafe-inline'
    const scriptDirective = csp
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith('script-src '));
    expect(scriptDirective).toBeDefined();
    expect(scriptDirective).not.toContain("'unsafe-inline'");
  });

  it('generates distinct nonces per request and never leaks x-nonce on response headers', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_URL', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', '');
    vi.stubEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY', '');

    const req1 = new NextRequest('https://vault.example.com/login');
    const req2 = new NextRequest('https://vault.example.com/login');

    const res1 = await proxy(req1);
    const res2 = await proxy(req2);

    const csp1 = res1.headers.get('Content-Security-Policy') ?? '';
    const csp2 = res2.headers.get('Content-Security-Policy') ?? '';

    expect(csp1).toContain("'nonce-");
    expect(csp1).not.toBe(csp2);

    // Response must NOT leak x-nonce header to client JS / network observers
    expect(res1.headers.get('x-nonce')).toBeNull();
    expect(res1.headers.get('X-Frame-Options')).toBe('DENY');
    expect(res1.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(res1.headers.get('Referrer-Policy')).toBe('strict-origin-when-cross-origin');
    expect(res1.headers.get('Permissions-Policy')).toBe(
      'camera=(), microphone=(), geolocation=()',
    );
    expect(res1.headers.get('Strict-Transport-Security')).toContain('max-age=63072000');
  });
});

describe('Keepalive Endpoint Auth & Timing Safety', () => {
  it('returns 500 when CRON_SECRET is missing or shorter than 16 chars', async () => {
    vi.stubEnv('CRON_SECRET', '');
    const resEmpty = await keepaliveGet(
      new Request('https://vault.example.com/api/health/keepalive'),
    );
    expect(resEmpty.status).toBe(500);

    vi.stubEnv('CRON_SECRET', 'too-short');
    const resShort = await keepaliveGet(
      new Request('https://vault.example.com/api/health/keepalive', {
        headers: { authorization: 'Bearer too-short' },
      }),
    );
    expect(resShort.status).toBe(500);
  });

  it('returns 401 for missing, wrong, or prefix-matching Bearer tokens', async () => {
    vi.stubEnv('CRON_SECRET', 'super-strong-cron-secret-123456');

    const resNoHeader = await keepaliveGet(
      new Request('https://vault.example.com/api/health/keepalive'),
    );
    expect(resNoHeader.status).toBe(401);

    const resWrong = await keepaliveGet(
      new Request('https://vault.example.com/api/health/keepalive', {
        headers: { authorization: 'Bearer wrong-token' },
      }),
    );
    expect(resWrong.status).toBe(401);

    const resPrefix = await keepaliveGet(
      new Request('https://vault.example.com/api/health/keepalive', {
        headers: { authorization: 'Bearer super-strong-cron-secret-12345' },
      }),
    );
    expect(resPrefix.status).toBe(401);
  });
});
