# Windows 11 WebView2 `WebAuthn PRF` (`hmac-secret`) Spike

Verifies the `M0` Windows Hello biometric unlock contract from `SPEC-v2.md` §3.2 & §4.2 before building the Tauri v2 desktop shell (`M1`).

## Run the Interactive Browser / WebView2 Test
```powershell
node spikes/webview2-prf/run-spike.mjs
```
Open **`http://localhost:45821`** (never `127.0.0.1`) in **Microsoft Edge** (same Chromium/WebView2 engine and Windows Hello Win32 broker used by Tauri v2 on Windows 11), then click:
1. **Enroll Passkey & Wrap Test HMK** (triggers Windows Hello PIN/biometric prompt).
2. **Unlock & Verify Deterministic PRF** (confirms `hmac-secret` returns identical 32-byte PRF output across assertions and unwraps the synthetic `HMK`).

## Tauri v2 Windows Configuration Contract (`M1`)
* Set `"useHttpsScheme": true` in `src-tauri/tauri.conf.json` so packaged WebView2 runs on **`https://tauri.localhost`** (`isSecureContext === true`).
* Resolve `rp.id` via `resolveWebAuthnRpId(window.location.hostname)` from `packages/core/src/crypto/prfWrap.ts`:
  * Dev server: `"localhost"`
  * Packaged Tauri v2: `"tauri.localhost"`
  * Static iPhone PWA (`iOS 18+`): deployed hostname (e.g. `"my-vault.vercel.app"`)
* Store `LocalDevicePrfRecord` **locally only** (never in synced `keys/keyring.json`).

## Fallback Matrix (`classifyWebAuthnPrfError`)
| Condition | Behavior |
|---|---|
| RDP / VDI / no TPM / older WebView2 | `NotAllowedError` / `PrfUnsupportedError` → cleanly fall back to Master Passphrase (or optional Windows DPAPI wrapper in `M1`). |
| Windows Hello PIN reset / account migration | `InvalidStateError` → prompt Master Passphrase unlock and offer one-click local PRF re-enrollment. |
| User cancels prompt | Return to lock screen with zero state mutation. |
