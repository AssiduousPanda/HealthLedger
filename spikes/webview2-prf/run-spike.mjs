import http from 'node:http';

const PORT = Number(process.env.PORT || 45821);

const HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>HealthLedger v2 — Windows Hello WebAuthn PRF Spike</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 720px; margin: 2rem auto; padding: 0 1rem; line-height: 1.5; }
    button { padding: 0.6rem 1rem; margin: 0.25rem 0.5rem 0.25rem 0; font-size: 0.95rem; cursor: pointer; }
    pre { background: #f4f4f5; padding: 1rem; border-radius: 8px; overflow-x: auto; font-size: 0.85rem; }
  </style>
</head>
<body>
  <h1>Windows Hello WebAuthn PRF (<code>hmac-secret</code>) Spike</h1>
  <p>Run on <code>http://localhost:${PORT}</code> (never <code>127.0.0.1</code>) or packaged Tauri v2 <code>https://tauri.localhost</code>.</p>
  <div>
    <button id="enrollBtn">1. Enroll Passkey &amp; Wrap Test HMK</button>
    <button id="unlockBtn" disabled>2. Unlock &amp; Verify Deterministic PRF</button>
    <button id="clearBtn">Clear Local Record</button>
  </div>
  <pre id="log">Ready.\n</pre>
  <script type="module">
    const STORAGE_KEY = 'hlv2_prf_spike_record';
    const logEl = document.getElementById('log');
    const enrollBtn = document.getElementById('enrollBtn');
    const unlockBtn = document.getElementById('unlockBtn');
    const clearBtn = document.getElementById('clearBtn');

    const log = (msg) => { logEl.textContent += msg + '\\n'; };
    const toB64 = (u8) => btoa(String.fromCharCode(...u8));
    const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const toB64Url = (u8) => toB64(u8).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
    const fromB64Url = (s) => {
      const p = s.replaceAll('-', '+').replaceAll('_', '/');
      return fromB64(p + '='.repeat((4 - (p.length % 4)) % 4));
    };
    const toHex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');

    async function deriveKek(prfBytes, saltBytes) {
      const base = await crypto.subtle.importKey('raw', prfBytes, 'HKDF', false, ['deriveKey']);
      return crypto.subtle.deriveKey(
        { name: 'HKDF', hash: 'SHA-256', salt: saltBytes, info: new TextEncoder().encode('hl-v2:prf-kek') },
        base,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt', 'decrypt'],
      );
    }

    function refreshButtons() {
      unlockBtn.disabled = !localStorage.getItem(STORAGE_KEY);
    }

    log('Origin: ' + window.location.origin);
    log('Hostname / rpId: ' + window.location.hostname);
    log('isSecureContext: ' + window.isSecureContext);
    log('PublicKeyCredential available: ' + (typeof window.PublicKeyCredential !== 'undefined'));
    if (window.PublicKeyCredential?.isUserVerifyingPlatformAuthenticatorAvailable) {
      log('Platform authenticator available: ' + await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable());
    }
    refreshButtons();

    enrollBtn.onclick = async () => {
      try {
        const rpId = window.location.hostname;
        const prfSalt = crypto.getRandomValues(new Uint8Array(32));
        const fakeHmk = crypto.getRandomValues(new Uint8Array(32));
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const userId = crypto.getRandomValues(new Uint8Array(16));

        const cred = await navigator.credentials.create({
          publicKey: {
            rp: { id: rpId, name: 'HealthLedger v2 PRF Spike' },
            user: { id: userId, name: 'spike@local', displayName: 'PRF Spike' },
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'preferred', userVerification: 'required' },
            extensions: { prf: { eval: { first: prfSalt } } },
          },
        });
        const ext = cred.getClientExtensionResults();
        log('create() prf result: ' + JSON.stringify({ enabled: ext.prf?.enabled, hasFirst: Boolean(ext.prf?.results?.first) }));

        let prfFirst = ext.prf?.results?.first ? new Uint8Array(ext.prf.results.first) : null;
        if (!prfFirst && ext.prf?.enabled) {
          const assertion = await navigator.credentials.get({
            publicKey: {
              rpId,
              challenge: crypto.getRandomValues(new Uint8Array(32)),
              allowCredentials: [{ type: 'public-key', id: new Uint8Array(cred.rawId) }],
              userVerification: 'required',
              extensions: { prf: { eval: { first: prfSalt } } },
            },
          });
          prfFirst = new Uint8Array(assertion.getClientExtensionResults().prf.results.first);
        }
        if (!prfFirst) throw new Error('Authenticator did NOT return PRF output — fall back to DPAPI/Passphrase.');

        const kek = await deriveKek(prfFirst, prfSalt);
        const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kek, fakeHmk));
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          rpId,
          credentialIdB64Url: toB64Url(new Uint8Array(cred.rawId)),
          prfSaltB64: toB64(prfSalt),
          ivB64: toB64(iv),
          ctB64: toB64(ct),
          expectedHmkHex: toHex(fakeHmk),
        }));
        log('PASS: Enrolled & wrapped synthetic HMK (' + toHex(fakeHmk).slice(0, 12) + '...)');
        refreshButtons();
      } catch (err) {
        log('FAIL enroll: ' + err.name + ': ' + err.message);
      }
    };

    unlockBtn.onclick = async () => {
      try {
        const rec = JSON.parse(localStorage.getItem(STORAGE_KEY));
        const prfSalt = fromB64(rec.prfSaltB64);
        const assertion = await navigator.credentials.get({
          publicKey: {
            rpId: rec.rpId,
            challenge: crypto.getRandomValues(new Uint8Array(32)),
            allowCredentials: [{ type: 'public-key', id: fromB64Url(rec.credentialIdB64Url) }],
            userVerification: 'required',
            extensions: { prf: { eval: { first: prfSalt } } },
          },
        });
        const prfFirst = assertion.getClientExtensionResults().prf?.results?.first;
        if (!prfFirst) throw new Error('Missing PRF output on get()');
        const kek = await deriveKek(new Uint8Array(prfFirst), prfSalt);
        const pt = new Uint8Array(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromB64(rec.ivB64) },
          kek,
          fromB64(rec.ctB64),
        ));
        const match = toHex(pt) === rec.expectedHmkHex;
        log(match ? 'PASS: Unwrapped HMK matches identically across Windows Hello assertion!' : 'FAIL: Unwrapped HMK mismatch!');
      } catch (err) {
        log('FAIL unlock: ' + err.name + ': ' + err.message);
      }
    };

    clearBtn.onclick = () => {
      localStorage.removeItem(STORAGE_KEY);
      refreshButtons();
      log('Cleared local spike record.');
    };
  </script>
</body>
</html>`;

http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(HTML);
}).listen(PORT, 'localhost', () => {
  console.log(`HealthLedger v2 WebAuthn PRF spike running at http://localhost:${PORT}`);
  console.log('Open that URL in Microsoft Edge (WebView2 engine) on Windows 11 to test Windows Hello PRF.');
});
