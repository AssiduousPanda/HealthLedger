# HealthLedger Vault — Architecture & Migration Specification (`SPEC-v2.md`, Rev 9 — `M0 FROZEN`)

> **Status:** Revision 9 — **`M0 FROZEN`** (Closes ChatGPT Rounds 1–3 + Claude Rounds 1–5; **56/56 SQLite Verified** in `node:sqlite` + **44/44 PostgreSQL 16.16 Assertions Verified** across `PG1`–`PG7`)  
> **Baseline:** `v1` (`v0.1.24`, documented in [SPEC.md](./SPEC.md))  
> **Audience:** Project maintainer, external reviewers (Claude, ChatGPT), and future self-hosting contributors  
> **Security Rule:** Zero secrets, passwords, tokens, or real patient PHI appear in this document. All examples are synthetic.

---

## 1. Executive Summary, Scope Boundaries & Revision 9 (`M0 FROZEN`) Changelog

### 1.1 What HealthLedger Vault Is
**HealthLedger Vault** is a local-first, client-side encrypted healthcare financial ledger and longitudinal health record built for one household (and forkable by technical peers like "Friend Todd"):

1. **20-Year IRS Publication 969 HSA "Shoebox" Vault:** Substantiate qualified medical expenses paid out-of-pocket, link them to immutable proof (`EOB`, itemized receipts, payment confirmations, Letters of Medical Necessity), reconcile partial/lump-sum distributions, reallocations, and mistaken-distribution repayments years later, and export audit-ready ZIP binders — potentially **15–20 years** later.
2. **Deterministic + Local-AI Document Ingestion Workstation:** Parse rotated multi-page EOBs, annual claim summaries, 6+ portal/POS receipt templates, provider statements, insurance SBC/Policy Booklets, premium notices, historical HSA "Save-It" spreadsheets, CSVs, and Apple Health XML exports into exact integer-cent accounting records.
3. **Plan Simulator & Longitudinal Clinical Companion:** Replay actual household history across insurance plans (Last / Worst / Best / Selected year) and track labs, vitals, and workouts alongside optional desktop SMART on FHIR R4 portal sync.

### 1.2 Explicit Non-Goals
* **Not multi-tenant SaaS:** One household = one vault = one Supabase login = (optionally) one free-tier Supabase project (with public signups disabled!) + one static web host (Vercel Static / CF Pages / Netlify).
* **Not TurboTax / automated tax adjudication:** Tracks `persons`, individual `hsa_accounts`, establishment dates, per-owner relationships, evidence, and informational annual notes, without hardcoding Form 8889 annual *contribution* limit engines.
* **Not a distributed multi-master database:** Desktop is the authoritative local-first writer. Cloud provides blind ciphertext replication, server-verified Hash-CAS append enforcement, and a mail-slot capture dropzone — **zero Edge Functions or API routes**.

### 1.3 Revision 8 → Revision 9 (`M0 FROZEN`) Changelog

| Review Finding | Fix in Rev 9 |
|---|---|
| **R4-B1:** `reallocate_out` counted against distribution correction cap, blocking later repayments/reallocations | Excluded `correction_type = 'reallocate_out'` from `trg_hsa_corr_cap_ins` & `_upd` distribution cap; enforced per-line allocation via `hsa_correction_allocations` (`R4_1`). |
| **R4-B2:** Returning unlinked `$400` of a `$500` draw auto-prorated onto linked `$100` expense (double reimbursement!) | **Deleted implicit `prorated_corrs` CTE completely**; added explicit `applies_to_unlinked_balance` flag with guard cap `<= total_cents - net_allocated_lines_cents`; updated line caps & `v_hsa_distribution_audit` (`R4_2`). |
| **R4-B3:** `ResolveVaultFork` couldn't pick local branch over append-only cloud; losing checkpoints left unquarantined | With cloud sync enabled, **Cloud always wins** (local edits re-entered on top); local `commands/`, `heads/`, **AND checkpoints `seq > fork_ancestor_seq`** are quarantined (§6.1, §6.4). |
| **R4-B4:** Large `CompensateImportBatch` could exceed 512 KiB | Defined **multi-part chunked `CompensateImportBatch`** (`partIndex 1..K`, `≤100` mutations/chunk; only final part sets `import_batches.reverted_at`) (§6.2). |
| **Denial Flag Split & 3 Edge Cases** | Split `is_duplicate_or_denied` into **`is_duplicate_submission`** and **`is_denied`** (`R4_3`); required `expense_id` + per-allocation cap for `hsa_card_payment_id` corrections (`R4_4`, `R4_5`); added `trg_payment_soft_delete_guard` (`R4_6`). |
| **Pre-Freeze Trigger & Allocation Hardening** | Enforced `CHECK (distribution_id IS NULL OR expense_id IS NULL)` on `hsa_distribution_corrections` and removed `explicit_corr_expense` (`R4_7`); added matching `BEFORE UPDATE` / soft-delete / cross-distribution guards (`R4_8`). |
| **ChatGPT R3-P0-1 (`R5_1`, `R5_3`):** Parent `distribution_id` updates broke cross-distribution invariant | Added bidirectional parent-update & retraction guards on `hsa_distribution_corrections`, `hsa_distribution_lines`, `hsa_correction_allocations`, `payment_allocations`, and `expense_items`. |
| **ChatGPT R3-P0-2 (`R5_2`):** Setting `expenses.base_obligation_cents = 0` bypassed `expense_items` cap | Added nonnegative `CHECK` constraints (`base_obligation_cents >= 0`, `reimbursed_elsewhere_cents >= 0`, `itemized_deducted_cents >= 0`, `patient_responsibility_cents >= 0`) and removed `base_obligation_cents > 0` exemptions. |
| **ChatGPT R3 Bonus (`R5_4`, `PG1`–`PG7`):** Refund floor; strict 1-household-per-project RPC; `M0` PG gate | Added `PAYMENT_TOTAL_BELOW_ACTIVE_REFUNDS`; tightened `bootstrap_household()` to enforce 1 household per Supabase project; **Claude executed 44/44 PostgreSQL 16.16 assertions (`PG1`–`PG7`)**. |
| **Claude R5 Final Freeze Fix (`R6_1`, `R6_2`):** Orphaned HSA-card correction could hide a second uncorrected card swipe; ambiguous revert order; lost-phone project rollover wording | Added `trg_card_corr_alloc_guard` + `trg_card_corr_flag_guard` + `pt.payment_status = 'paid'` defense-in-depth in `CARD_CORRECTION_MISSING_ALLOCATION` and `card_corrections` CTE (`R6_1`); replaced `"children-first"` in §6.2 & `trg_batch_revert_soft_delete` with explicit **dependency-safe topological revert order** (`R6_2`); updated §4.1.1 lost-phone remediation to create a **new Supabase project** and delete the old project. |
| **M2 Pre-Sync Addendum (Claude R6 Review):** Remove `pgcrypto` dependency; crash-safe Storage UUID cast; Free-Tier pause-slot cutover & dynamic PWA URL | Replaced `extensions.digest(v_raw, 'sha256')` + `pgcrypto` in §6.5 with built-in `pg_catalog.sha256(v_raw)` + explicit `grant usage on schema public`; wrapped `storage.objects` `phi_member_all` UUID cast in a crash-safe `CASE WHEN` regex guard (+ malformed-path check in `PG7` & `PUBLIC` execute revocation check in `PG1`); documented runtime QR `syncUrl` + `connect-src https://*.supabase.co` CSP in §3.3; updated §4.1.1 lost-phone rollover and §10/§12 cutover to use **Supabase Free-Tier pause-slot replacement** (keeping unprefixed `public.*` + `'phi-vault'` canonical across all installs). |

---

## 2. Retrospective on `v1` (`v0.1.24`): What We Keep vs. Why We Pivot

* **Keep & Port Directly (~60% of `src/lib/`):** Phase 5 deterministic-first document pipeline (`E1`–`E7`, `L1`–`L3`), `pdfjs-dist` `<canvas>` `<DocumentPreview>`, 3 CSS themes (`stone`, `spruce`, `editorial`), Plan Simulator baseline/cost math, Apple Health XML parser & lab ranges, and local Ollama prompt templates.
* **Why Pivot (`R1`–`R8`):** Eliminates Electron's ~132 MB embedded Next.js Node server, `7 × N` (`3,500` decrypts for 500 claims) per-tab re-decryption storms, plaintext metadata columns on Supabase, non-atomic multi-request client commits, `1 Visit == 1 Claim` flattening + float money, `hlvault.ts` >1,000-row truncation & omitted Phase 3/4 tables, 3,200–3,700 LOC monoliths, and Vercel's 4 MB plaintext Shortcut upload path.

---

## 3. System Topology: Desktop Writer + Static iPhone Companion PWA

```
+-----------------------------------------------------------------------+
|  SHARED DOMAIN CORE (packages/core — Pure TypeScript in Web Worker)   |
|   - sqlite-wasm (in-memory DB + FTS5 + views + pure-guard triggers)   |
|   - HLV2 Crypto (Argon2id, HKDF, AES-256-GCM, HMAC, X25519)           |
|   - Ledger Command Engine (<=512 KiB chunking, writeSet, undo)        |
|   - Document Parser Registry, Reconciler, Plan Simulator, Audit ZIP   |
|   - FhirTransport interface (Model B seam)                            |
+------------------------+-------------------------+--------------------+
                         |                         |
      (same account,     |                         | (same account,
       HMK + K_sec)      |                         |  HMK via local PRF +
                         v                         v  pinned inbox_pk)
+----------------------------------+   +--------------------------------+
| WINDOWS DESKTOP (Tauri v2, ~15MB)|   | iPHONE COMPANION PWA (Model A) |
| Sole Authoritative Writer        |   | Pure Static Vite Build (dist/) |
| Thin Rust Host (~600-800 LOC):   |   | Hosted on Vercel Static / CF   |
|  - Atomic VaultDirectory I/O     |   | Pages / Netlify (own origin!)  |
|  - Local OS trust_state.json     |   | Home-Screen Installed Only     |
|  - WebView2 WebAuthn PRF Hello   |   |  - iOS 17+: locked capture     |
|  - Windows.Media.Ocr (+ opt ONNX)|   |  - iOS 18+: WebAuthn PRF read  |
|  - Loopback Ollama bridge        |   |  - Local-only PRF wrap         |
|  - TauriRustFhirTransport (M6)   |   |  - Reads standard checkpoint + |
|  - Opt. System Tray + Watch Dir  |   |    tail commands into SQLite   |
|  - Signed Tauri updater          |   |  - On-demand PDF viewing       |
+----------------+-----------------+   |  - Locked X25519 camera outbox |
                 |                     +---------------+----------------+
     Local VaultDirectory                              |
     (OneDrive/NAS safe,               HTTPS (opaque envelopes only)
      immutable heads/)                                |
                 |                                     v
                 +--- SyncAdapter->+------------------------------------+
                                   | SUPABASE (Optional Free Project)   |
                                   | Public signups DISABLED!           |
                                   | Pure Postgres + Storage (5 tables, |
                                   | ZERO Edge Functions!)              |
                                   |  - households (RPC-only writes!)   |
                                   |  - household_members (RPC-only!)   |
                                   |  - vault_commands (Hash-CAS +      |
                                   |    server SHA-256/header check)    |
                                   |  - vault_checkpoints (rolling 3)   |
                                   |  - pending_inbox (X25519 sealed)   |
                                   |  - phi-vault (private Storage)     |
                                   +------------------------------------+
```

### 3.1 Shared `sqlite-wasm` Worker & Honest Lifecycle Guarantees
* Identical TypeScript + `sqlite-wasm` Web Worker on Desktop and iPhone.
* **Hard 16 KiB SQLite Blob Ban:** Worker asserts no raw XML, OCR JSON, PDF, or image >16 KiB enters SQLite tables; bulk payloads live in `blobs/`.
* **Honest Lock Lifecycle:** Overwrite mutable key `Uint8Array`s with `0x00`, close SQLite, drop refs, terminate Worker (no false physical-RAM erasure claims).
* **Measurable SLOs:** Shell paint `<400 ms` desktop / `<500 ms` cached PWA; unwrap `~200–900 ms`; first SQLite query `<15 ms`; iPhone hydration benchmarked on device in `M5`.

### 3.2 Thin Windows Desktop Host (Tauri v2)
* Atomic disk I/O (`.tmp` → `fsync` → rename).
* **Windows Hello Biometric Unlock:** **WebView2 `WebAuthn PRF` (`hmac-secret`)** verified in an `M0` Windows 11 spike (with DPAPI/passphrase fallback).
* **External High-Water Mark:** Stores `trust_state.json` (`highest_seen_seq`, `highest_seen_hash`, `min_keyring_version`) in `%LOCALAPPDATA%\HealthLedger\` — **outside** the OneDrive-synced `VaultDirectory` so rolling back the cloud folder cannot roll back the high-water mark!
* **Optional System Tray Idle Sync**, **Optional Plaintext Shortcut Watch Folder** (explicit cloud-drive plaintext warning), and **Direct Rust HTTP FHIR (`TauriRustFhirTransport`)**.

### 3.3 Static iPhone Companion PWA (`Vercel Static` Primary)
* **Stack & Hosting:** Standard **Vite + React 19 + TypeScript + Tailwind + `sqlite-wasm`** compiled to static `dist/` (zero server runtime, zero API routes, zero secrets on web host). Deployed to **Vercel Static (`outputDirectory: "dist"` → `*.vercel.app`)** — or drop-in Cloudflare Pages / Netlify — giving isolated per-project HTTPS origin (avoiding shared `<user>.github.io`).
* **Why Supabase (not Neon):** 1 free Supabase project bundles Postgres + Private Storage (`phi-vault`) + Auth (Neon is Postgres-only).
* **Platform Compatibility:** **iOS 17.0+** for `X25519` locked capture / passphrase unlock; **iOS 18.0+** required for WebAuthn PRF biometric unlock (probed before enrollment). Home-Screen install gate (`display-mode: standalone`) + `navigator.storage.persist()`.
* **1-QR Setup:** Copies `{ syncUrl, publishableKey, householdId, inboxPubKeyX25519B64 }` and pins `inbox_pk` locally. User signs in once with the same Supabase account, enters Master Passphrase once to unwrap `HMK`, verifies `keyring.json` `HMAC`, and saves their device PRF wrap **locally on the phone only** (never writing back to `keyring.json`!). Both `syncUrl` and `publishableKey` come strictly from runtime QR/setup state (zero build-time hardcoded project URL), and the static PWA's Content-Security-Policy uses `connect-src https://*.supabase.co` so rolling over to a new Supabase project URL requires zero code changes or PWA rebuilds.

---

## 4. Clean Cryptographic Protocol Specification (`HLV2` Rev 7)

> **Terminology:** **"Opaque-Envelope / Zero-PHI Sync"** — adversaries can observe counts, `created_at` timestamps, and bucketed size tiers, never PHI, providers, service dates, categories, claim IDs, or exact amounts.

### 4.1 Single-Epoch Key Hierarchy & ADR
* **`HMK`:** 32 random CSPRNG bytes generated once at vault creation (passphrase change re-wraps `HMK`; key compromise = roll over to fresh vault).
* **`vault_hkdf_salt`:** 32 random CSPRNG bytes stored in `manifest.json` and `keys/keyring.json`.
* **4 `HKDF-SHA256` Subkeys (32 bytes each):**
  * `K_enc` (`"hl-v2:subkey:enc"`): commands, checkpoints, key wraps, `desktop_secrets.enc`
  * `K_blob` (`"hl-v2:subkey:blob"`): padded document blobs
  * `K_hmac` (`"hl-v2:subkey:hmac"`): invariant dedup & file HMACs
  * `K_meta_mac` (`"hl-v2:subkey:meta-mac"`): `HMAC-SHA256` over RFC 8785 JCS canonical `keyring.json`, `manifest.json`, `heads/*.json`, and `.hlvault2.zip` manifests

#### 4.1.1 ADR — 1Password-Style Single-Account / Single-`HMK` Boundary & Lost-Phone Action
We intentionally use **1 Supabase login + 1 `HMK` + 1 `X25519` mail-slot keypair** (rather than 2 email accounts, 4 asymmetric keypairs, and duplicate mobile blob trees) to avoid 20-year PKI lockout risk and self-hosting complexity. Cloud breaches reveal zero PHI identically; `pending_inbox` requires human `/import` review; `inbox_pk` is pinned by QR / `HMAC`-verified `keyring.json`.
* **Lost / Stolen Phone Remediation (Explicit — Free-Tier Pause-Slot Rollover):** Even while locked, a lost phone's saved Supabase session holds account privileges on Storage/tables until revoked. Execute in order:
  1. Use Supabase **Sign Out All Other Sessions** and **rotate the Supabase account password**.
  2. Verify the local Desktop `VaultDirectory` (including all document blobs); if device unlock compromise is suspected, re-encrypt locally into a **fresh vault** (`new household_id`, `new HMK`, `new Recovery Key`).
  3. **Pause** the compromised Supabase project (immediately taking its API/tokens offline and freeing an active Free-Tier slot, since paused projects do not count toward Supabase's 2-active-free-projects limit).
  4. Create a **new Supabase project** (fresh URL, API keys, and JWT signing secret), apply `0001_v2_sync.sql` verbatim, bootstrap with the new `household_id` and `HMK`, push, and verify from a clean second read.
  5. Delete the paused old Supabase project and clear the PWA origin's site data on any controlled device before scanning the new 1-QR setup code.

### 4.2 Single-Writer `keys/keyring.json` (Desktop Writes Only!)
```json
{
  "format": "HLV2-KEYRING",
  "version": 6,
  "keyringVersion": 1,
  "prevKeyringHash": "<SHA-256 hex of prior canonical keyring JSON or 'GENESIS:<hhId>'>",
  "householdId": "uuid-v4",
  "vaultHkdfSaltB64": "<32 bytes>",
  "inboxPubKeyX25519B64": "<32 bytes raw X25519 pubkey>",
  "passphraseWrap": {
    "kdf": "argon2id", "memoryKiB": 65536, "iterations": 3, "parallelism": 1,
    "saltB64": "<16 bytes>", "envelopeB64": "<HLV2 Kind=5 wrapping 32B HMK>"
  },
  "recoveryWrap": {
    "kdf": "hkdf-sha256", "saltB64": "<32 bytes>",
    "info": "hl-v2:recovery-kek", "envelopeB64": "<HLV2 Kind=5 wrapping 32B HMK>"
  },
  "keyringHmacB64": "<HMAC-SHA256(K_meta_mac, RFC8785_JCS(object without keyringHmacB64))>"
}
```
* **No `devicePrfWraps` in `keyring.json`:** Each device stores its own WebAuthn PRF `HMK` wrap strictly in local storage (Windows app-data / iPhone IndexedDB), making **Desktop the sole writer** of `keyring.json` (updated only on bootstrap, passphrase change, or `inbox_pk` regeneration via `update_keyring()` RPC).
* **Recovery Key:** 256 random bits formatted as `64` uppercase hex chars (`8x8`).

### 4.3 Self-Authenticating `HLV2` Binary Headers (52B Standard / 84B Mail-Slot)
* **Standard (`Kind ∈ {1, 2, 3, 5, 6}`):** `[0..3] "HLV2"` | `[4] 0x02` | `[5] Kind` | `[6..7] Flags` (`bit 0 = RFC 1950 zlib`) | `[8..23] household_id` | `[24..39] object_id` | `[40..51] 12B CSPRNG iv` | `ciphertext || 16B GCM tag`. `AAD = header[0..51]`.
* **Mail-Slot (`Kind = 4`):** `[0..51] standard header (sender-generated inbox_id)` | `[52..83] epk_x25519` | `ciphertext || 16B GCM tag`. Reject all-zero `X25519` shared secret; `k_msg = HKDF-SHA256(shared, epk_pk || inbox_pk, "hl-v2:inbox-msg" || header[0..39])`. `AAD = header[0..83]`.

### 4.4 Deterministic Padding, Compression Guard & Vectors
Plaintext frame: `[0..3] uint32 BE unpadded_len (U)` || `payload[0..U-1]` || `0x00 * (P - (4 + U))`. Decompress **RFC 1950 `zlib`** strictly post-GCM (`MAX_DECOMPRESSED_BYTES = 64 MiB`, max `50x` ratio for `>1 MiB`).

```ts
export function paddedFrameLength(unpaddedBytes: number, kind: number): number {
  if (!Number.isInteger(unpaddedBytes) || unpaddedBytes < 0 || unpaddedBytes > 67_108_864) {
    throw new RangeError('Payload length out of bounds (0..64 MiB)');
  }
  const needed = 4 + unpaddedBytes;
  if (kind === 1 || kind === 5 || kind === 6) {
    for (const bucket of [512, 2048, 8192, 32768, 65536]) {
      if (needed <= bucket) return bucket;
    }
    return Math.ceil(needed / 65536) * 65536;
  }
  if (needed <= 1_048_576) return Math.max(65536, Math.ceil(needed / 65536) * 65536);
  if (needed <= 8_388_608) return Math.ceil(needed / 262_144) * 262_144;
  return Math.ceil(needed / 1_048_576) * 1_048_576;
}
```
Mandatory `M0` vectors: `Kind ∈ {1,5,6}` (`U = 0, 507..509, 2043..2045, 8187..8189, 32763..32765, 65531..65533, 131067..131069`); `Kind ∈ {2,3,4}` (`U = 0, 65531..65533, 1048571..1048573, 1310715..1310717, 8388603..8388605, 9437179..9437181, 67108864`, plus `67108865` reject).

---

## 5. Audit-Grade Local SQLite Schema (`v2` Rev 9 — Pure-Guard Triggers & 56/56 Verified)

### 5.1 Design Rules
* **Pure-Guard Triggers Only (Zero Domain Mutation `AFTER` Triggers):** `claim_revisions` obligation resolution is computed **directly inside `v_expense_substantiation`**, eliminating hidden row mutations during `writeSet` replay! Only `trg_batch_revert_soft_delete` (`AND deleted_at IS NULL` idempotent) remains as a safety cascade for raw SQL reverts.
* **Canonical Refunds:** `payment_transactions.payment_status IN ('paid','pending','voided')` — `'refunded'` status removed; every refund is a signed negative `'paid'` row (`refund_of_payment_id`).
* **Unified Precedence Across Both Views:** Both `v_expense_substantiation` and `v_hsa_account_reimbursable` apply identical override-first per-owner `person_tax_relationships` logic.
* **Complete Unlinked & HSA-Card Auditing:** `v_hsa_distribution_audit` catches unlinked `$500` draws; `hsa_distribution_corrections` accepts either `distribution_id` **or** `hsa_card_payment_id`; `v_household_hsa_summary` rolls up every actionable bucket without cancellation.

### 5.2 Complete SQLite DDL (`PRAGMA user_version = 207`)

```sql
PRAGMA foreign_keys = ON;
PRAGMA user_version = 207;

-- ============================================================
-- 1. HOUSEHOLD CONFIG, PERSONS, HSA ACCOUNTS & BATCHES
-- ============================================================
CREATE TABLE household_config (
  household_id        TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  last_backup_at      TEXT,
  last_command_seq    INTEGER NOT NULL DEFAULT 0,
  last_command_hash   TEXT NOT NULL,
  min_keyring_version INTEGER NOT NULL DEFAULT 1,
  updated_at          TEXT NOT NULL
);

CREATE TABLE persons (
  id                      TEXT PRIMARY KEY,
  display_name            TEXT NOT NULL,
  relationship            TEXT NOT NULL CHECK (relationship IN ('self','spouse','dependent','other')),
  birth_year              INTEGER,
  tax_qualification_state TEXT NOT NULL DEFAULT 'unknown' CHECK (
    (relationship = 'other' AND tax_qualification_state IN ('not_qualified','unknown')) OR
    (relationship IN ('self','spouse','dependent') AND tax_qualification_state IN ('qualified','not_qualified','unknown'))
  ),
  aliases_json            TEXT NOT NULL DEFAULT '[]',
  created_at              TEXT NOT NULL,
  deleted_at              TEXT
);

CREATE TABLE person_tax_relationships (
  id                       TEXT PRIMARY KEY,
  owner_person_id          TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  patient_person_id        TEXT NOT NULL REFERENCES persons(id) ON DELETE CASCADE,
  tax_year                 INTEGER NOT NULL,
  is_qualifying_individual INTEGER NOT NULL CHECK (is_qualifying_individual IN (0,1)),
  notes                    TEXT,
  deleted_at               TEXT,
  UNIQUE (owner_person_id, patient_person_id, tax_year)
);

CREATE TABLE hsa_accounts (
  id                         TEXT PRIMARY KEY,
  owner_person_id            TEXT NOT NULL REFERENCES persons(id),
  custodian_name             TEXT NOT NULL,
  opened_date                TEXT NOT NULL,
  effective_established_date TEXT NOT NULL,
  closed_date                TEXT,
  account_last4              TEXT,
  annual_notes_json          TEXT NOT NULL DEFAULT '{}',
  created_at                 TEXT NOT NULL,
  deleted_at                 TEXT
);

CREATE TABLE import_batches (
  id                     TEXT PRIMARY KEY,
  source_type            TEXT NOT NULL,
  description            TEXT NOT NULL,
  item_count             INTEGER NOT NULL DEFAULT 0,
  parser_version         TEXT,
  ocr_engine_version     TEXT,
  created_at             TEXT NOT NULL,
  reverted_by_command_id TEXT,
  reverted_at            TEXT
);

-- ============================================================
-- 2. CARE EPISODES, EXPENSES, ITEMS, ADJUSTMENTS & REIMBURSEMENTS
-- ============================================================
CREATE TABLE care_episodes (
  id                TEXT PRIMARY KEY,
  person_id         TEXT NOT NULL REFERENCES persons(id),
  start_date        TEXT NOT NULL,
  end_date          TEXT NOT NULL,
  primary_provider  TEXT NOT NULL,
  category          TEXT NOT NULL CHECK (category IN (
    'doctor_clinic','specialist','pt_rehab','hospital',
    'lab_imaging','rx','dental_vision','mental_health','premium','other'
  )),
  is_preventive     INTEGER NOT NULL DEFAULT 0 CHECK (is_preventive IN (0,1)),
  visit_summary     TEXT,
  clinical_notes    TEXT,
  fhir_encounter_id TEXT,
  import_batch_id   TEXT REFERENCES import_batches(id),
  created_at        TEXT NOT NULL,
  deleted_at        TEXT
);

CREATE TABLE expenses (
  id                         TEXT PRIMARY KEY,
  episode_id                 TEXT REFERENCES care_episodes(id) ON DELETE SET NULL,
  person_id                  TEXT NOT NULL REFERENCES persons(id),
  plan_year                  INTEGER NOT NULL,
  service_start_date         TEXT NOT NULL,
  service_end_date           TEXT NOT NULL,
  expense_incurred_date      TEXT NOT NULL,
  payee_or_provider          TEXT NOT NULL,
  provider_address           TEXT,
  expense_kind               TEXT NOT NULL DEFAULT 'medical_claim' CHECK (expense_kind IN (
    'medical_claim','dental_vision_direct','rx_direct','otc_item','mileage',
    'dpc_membership','premium_cobra','premium_unemployment','premium_ltc_qualified',
    'premium_medicare_65plus','premium_standard_ineligible','other'
  )),
  category                   TEXT NOT NULL CHECK (category IN (
    'doctor_clinic','specialist','pt_rehab','hospital',
    'lab_imaging','rx','dental_vision','mental_health','premium','other'
  )),
  is_preventive              INTEGER NOT NULL DEFAULT 0 CHECK (is_preventive IN (0,1)),
  description                TEXT NOT NULL,
  canonical_claim_number     TEXT,
  payer_eob_fhir_id          TEXT,
  clinical_portal_id         TEXT,
  payer_portal_id            TEXT,
  billed_cents               INTEGER,
  allowed_cents              INTEGER,
  insurance_paid_cents       INTEGER,
  deductible_cents           INTEGER,
  coinsurance_cents          INTEGER,
  copay_cents                INTEGER,
  base_obligation_cents      INTEGER NOT NULL CHECK (base_obligation_cents >= 0), -- 0 valid only when no active expense_items exist
  hsa_eligibility            TEXT NOT NULL DEFAULT 'unknown' CHECK (
    hsa_eligibility IN ('eligible','ineligible','conditional_lmn','unknown')
  ),
  reimbursed_elsewhere_cents INTEGER NOT NULL DEFAULT 0 CHECK (reimbursed_elsewhere_cents >= 0),
  other_reimbursement_source TEXT,
  itemized_deducted_cents    INTEGER NOT NULL DEFAULT 0 CHECK (itemized_deducted_cents >= 0),
  itemized_tax_year          INTEGER,
  lmn_required               TEXT NOT NULL DEFAULT 'no' CHECK (lmn_required IN ('yes','no','unknown')),
  manual_status_override     TEXT CHECK (manual_status_override IN ('scheduled','disputed')),
  is_historical_backfill     INTEGER NOT NULL DEFAULT 0 CHECK (is_historical_backfill IN (0,1)),
  include_in_plan_simulator  INTEGER NOT NULL DEFAULT 1 CHECK (include_in_plan_simulator IN (0,1)),
  dedup_hmac                 TEXT,
  provenance_json            TEXT,
  import_batch_id            TEXT REFERENCES import_batches(id),
  created_at                 TEXT NOT NULL,
  updated_at                 TEXT NOT NULL,
  deleted_at                 TEXT
);

CREATE TABLE expense_items (
  id                 TEXT PRIMARY KEY,
  expense_id         TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  line_index         INTEGER NOT NULL,
  description        TEXT NOT NULL,
  amount_cents       INTEGER NOT NULL CHECK (amount_cents >= 0),
  hsa_eligibility    TEXT NOT NULL CHECK (
    hsa_eligibility IN ('eligible','ineligible','conditional_lmn','unknown')
  ),
  eligibility_reason TEXT,
  import_batch_id    TEXT REFERENCES import_batches(id),
  deleted_at         TEXT,
  UNIQUE (expense_id, line_index)
);

CREATE TABLE obligation_adjustments (
  id                 TEXT PRIMARY KEY,
  expense_id         TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  adjustment_type    TEXT NOT NULL CHECK (adjustment_type IN (
    'charity_writeoff','prompt_pay_discount','provider_courtesy','balance_bill_addition','other'
  )),
  delta_cents        INTEGER NOT NULL,
  effective_date     TEXT NOT NULL,
  notes              TEXT,
  source_document_id TEXT,
  import_batch_id    TEXT REFERENCES import_batches(id),
  created_at         TEXT NOT NULL,
  deleted_at         TEXT
);

CREATE TABLE expense_reimbursements (
  id                     TEXT PRIMARY KEY,
  expense_id             TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  expense_item_id        TEXT REFERENCES expense_items(id) ON DELETE SET NULL,
  source_type            TEXT NOT NULL CHECK (source_type IN ('fsa','lpfsa','hra','secondary_payer_check','auto_med_pay','other')),
  payer_name             TEXT NOT NULL,
  amount_cents           INTEGER NOT NULL,
  reimbursed_date        TEXT NOT NULL,
  status                 TEXT NOT NULL DEFAULT 'settled' CHECK (status IN ('settled','pending','reversed')),
  confirmation_ref       TEXT,
  supporting_document_id TEXT,
  import_batch_id        TEXT REFERENCES import_batches(id),
  created_at             TEXT NOT NULL,
  deleted_at             TEXT
);

CREATE TABLE claim_revisions (
  id                           TEXT PRIMARY KEY,
  expense_id                   TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  payer_rank                   TEXT NOT NULL DEFAULT 'primary' CHECK (payer_rank IN ('primary','secondary')),
  revision_number              INTEGER NOT NULL,
  raw_claim_id                 TEXT,
  superseded_by_revision_id    TEXT REFERENCES claim_revisions(id),
  based_on_primary_revision_id TEXT REFERENCES claim_revisions(id), -- detects stale secondary COB!
  source_document_id           TEXT,
  billed_cents                 INTEGER,
  allowed_cents                INTEGER,
  insurance_paid_cents         INTEGER,
  deductible_cents             INTEGER,
  coinsurance_cents            INTEGER,
  copay_cents                  INTEGER,
  patient_responsibility_cents INTEGER NOT NULL CHECK (patient_responsibility_cents >= 0),
  remark_codes_json            TEXT NOT NULL DEFAULT '[]',
  is_duplicate_submission      INTEGER NOT NULL DEFAULT 0 CHECK (is_duplicate_submission IN (0,1)),
  is_denied                    INTEGER NOT NULL DEFAULT 0 CHECK (is_denied IN (0,1)),
  recorded_at                  TEXT NOT NULL,
  import_batch_id              TEXT REFERENCES import_batches(id),
  deleted_at                   TEXT,
  UNIQUE (expense_id, payer_rank, revision_number)
);

CREATE TABLE claim_line_items (
  id                   TEXT PRIMARY KEY,
  claim_revision_id    TEXT NOT NULL REFERENCES claim_revisions(id) ON DELETE CASCADE,
  line_index           INTEGER NOT NULL,
  service_date         TEXT,
  cpt_code             TEXT,
  diagnosis_codes      TEXT,
  description          TEXT NOT NULL,
  billed_cents         INTEGER,
  discount_cents       INTEGER,
  allowed_cents        INTEGER,
  not_covered_cents    INTEGER,
  deductible_cents     INTEGER,
  coinsurance_cents    INTEGER,
  copay_cents          INTEGER,
  plan_paid_cents      INTEGER,
  patient_resp_cents   INTEGER,
  remark_code          TEXT,
  bbox_provenance_json TEXT,
  UNIQUE (claim_revision_id, line_index)
);

-- ============================================================
-- 3. PAYMENTS, CANONICAL REFUNDS, HSA DISTRIBUTIONS & CORRECTIONS
-- ============================================================
CREATE TABLE payment_transactions (
  id                     TEXT PRIMARY KEY,
  payment_date           TEXT NOT NULL,
  payee                  TEXT NOT NULL,
  total_paid_cents       INTEGER NOT NULL,
  payment_method         TEXT,
  card_last4             TEXT,
  paid_directly_with_hsa INTEGER NOT NULL DEFAULT 0 CHECK (paid_directly_with_hsa IN (0,1)),
  hsa_account_id         TEXT REFERENCES hsa_accounts(id),
  receipt_serial         TEXT,
  is_auto_copay          INTEGER NOT NULL DEFAULT 0 CHECK (is_auto_copay IN (0,1)),
  -- Canonical refunds: NO 'refunded' status; use signed negative 'paid' row referencing refund_of_payment_id!
  payment_status         TEXT NOT NULL DEFAULT 'paid' CHECK (payment_status IN ('paid','pending','voided')),
  refund_of_payment_id   TEXT REFERENCES payment_transactions(id),
  installment_plan_note  TEXT,
  import_source          TEXT NOT NULL,
  notes                  TEXT,
  dedup_hmac             TEXT,
  provenance_json        TEXT,
  import_batch_id        TEXT REFERENCES import_batches(id),
  created_at             TEXT NOT NULL,
  deleted_at             TEXT
);

CREATE TABLE payment_allocations (
  id              TEXT PRIMARY KEY,
  payment_id      TEXT NOT NULL REFERENCES payment_transactions(id) ON DELETE CASCADE,
  expense_id      TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  expense_item_id TEXT REFERENCES expense_items(id) ON DELETE SET NULL,
  allocation_type TEXT NOT NULL CHECK (allocation_type IN ('payment','refund')),
  allocated_cents INTEGER NOT NULL CHECK (
    (allocation_type = 'payment' AND allocated_cents > 0) OR
    (allocation_type = 'refund'  AND allocated_cents < 0)
  ),
  import_batch_id TEXT REFERENCES import_batches(id),
  created_at      TEXT NOT NULL,
  deleted_at      TEXT
);

CREATE TABLE hsa_distributions (
  id                  TEXT PRIMARY KEY,
  hsa_account_id      TEXT NOT NULL REFERENCES hsa_accounts(id),
  tax_year            INTEGER NOT NULL,
  distribution_date   TEXT NOT NULL,
  total_cents         INTEGER NOT NULL CHECK (total_cents > 0),
  form_1099sa_code    TEXT,
  confirmation_number TEXT,
  notes               TEXT,
  import_batch_id     TEXT REFERENCES import_batches(id),
  created_at          TEXT NOT NULL,
  deleted_at          TEXT
);

CREATE TABLE hsa_distribution_lines (
  id              TEXT PRIMARY KEY,
  distribution_id TEXT NOT NULL REFERENCES hsa_distributions(id) ON DELETE CASCADE,
  expense_id      TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
  expense_item_id TEXT REFERENCES expense_items(id) ON DELETE SET NULL,
  allocation_id   TEXT REFERENCES payment_allocations(id) ON DELETE SET NULL,
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  import_batch_id TEXT REFERENCES import_batches(id),
  created_at      TEXT NOT NULL,
  deleted_at      TEXT
);

-- Supports distribution corrections (linked or explicitly unlinked) AND direct HSA card corrections
CREATE TABLE hsa_distribution_corrections (
  id                          TEXT PRIMARY KEY,
  distribution_id             TEXT REFERENCES hsa_distributions(id) ON DELETE CASCADE,
  hsa_card_payment_id         TEXT REFERENCES payment_transactions(id) ON DELETE CASCADE,
  expense_id                  TEXT REFERENCES expenses(id) ON DELETE SET NULL,
  applies_to_unlinked_balance INTEGER NOT NULL DEFAULT 0 CHECK (applies_to_unlinked_balance IN (0,1)),
  correction_type             TEXT NOT NULL CHECK (correction_type IN (
    'mistaken_dist_repayment','nonqualified_taxable','reallocate_out'
  )),
  amount_cents                INTEGER NOT NULL CHECK (amount_cents > 0),
  correction_date             TEXT NOT NULL,
  irs_deadline_date           TEXT,
  custodian_status            TEXT NOT NULL DEFAULT 'pending' CHECK (
    custodian_status IN ('pending','accepted_mistaken_return','rejected')
  ),
  confirmation_number         TEXT,
  supporting_document_id      TEXT,
  notes                       TEXT,
  import_batch_id             TEXT REFERENCES import_batches(id),
  created_at                  TEXT NOT NULL,
  deleted_at                  TEXT,
  CHECK ((distribution_id IS NOT NULL AND hsa_card_payment_id IS NULL) OR
         (distribution_id IS NULL AND hsa_card_payment_id IS NOT NULL)),
  -- Card swipe corrections must identify the specific expense (fixes R4_4!)
  CHECK (hsa_card_payment_id IS NULL OR expense_id IS NOT NULL),
  -- Distribution-draw corrections never set expense_id directly (use hsa_correction_allocations for linked lines or applies_to_unlinked_balance=1 — R4_7!)
  CHECK (distribution_id IS NULL OR expense_id IS NULL),
  -- reallocate_out always targets explicit source line(s) via hsa_correction_allocations (R4_1!)
  CHECK (correction_type <> 'reallocate_out' OR (hsa_card_payment_id IS NULL AND expense_id IS NULL AND applies_to_unlinked_balance = 0)),
  -- Explicit unlinked-balance corrections apply only to a distribution's unlinked portion (R4_2!)
  CHECK (applies_to_unlinked_balance = 0 OR (distribution_id IS NOT NULL AND expense_id IS NULL AND correction_type <> 'reallocate_out'))
);

CREATE TABLE hsa_correction_allocations (
  id                   TEXT PRIMARY KEY,
  correction_id        TEXT NOT NULL REFERENCES hsa_distribution_corrections(id) ON DELETE CASCADE,
  distribution_line_id TEXT NOT NULL REFERENCES hsa_distribution_lines(id) ON DELETE CASCADE,
  amount_cents         INTEGER NOT NULL CHECK (amount_cents > 0),
  import_batch_id      TEXT REFERENCES import_batches(id),
  created_at           TEXT NOT NULL,
  deleted_at           TEXT
);

-- ============================================================
-- 4. DOCUMENTS, LINKS, PLANS, METRICS & PORTALS
-- ============================================================
CREATE TABLE documents (
  id                      TEXT PRIMARY KEY,
  blob_id                 TEXT NOT NULL UNIQUE,
  file_hmac               TEXT NOT NULL,
  doc_type                TEXT NOT NULL CHECK (doc_type IN (
    'itemized_receipt','eob','payment_proof','lmn','avs_summary',
    'lab_report','sbc','benefit_booklet','premium_notice','other'
  )),
  standardized_filename   TEXT NOT NULL,
  original_filename       TEXT NOT NULL,
  mime_type               TEXT NOT NULL,
  documented_amount_cents INTEGER,
  cache_offline_mobile    INTEGER NOT NULL DEFAULT 0 CHECK (cache_offline_mobile IN (0,1)),
  page_count              INTEGER,
  byte_size               INTEGER NOT NULL,
  padded_byte_size        INTEGER NOT NULL,
  ocr_status              TEXT NOT NULL DEFAULT 'none',
  ocr_engine_version      TEXT,
  ocr_tokens_blob_id      TEXT,
  import_batch_id         TEXT REFERENCES import_batches(id),
  created_at              TEXT NOT NULL,
  deleted_at              TEXT
);

CREATE TABLE document_links (
  id              TEXT PRIMARY KEY,
  document_id     TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  target_type     TEXT NOT NULL CHECK (
    target_type IN ('expense','episode','payment','plan','distribution','correction')
  ),
  target_id       TEXT NOT NULL,
  page_range      TEXT,
  import_batch_id TEXT REFERENCES import_batches(id),
  deleted_at      TEXT
);

CREATE TABLE insurance_plans (
  id                           TEXT PRIMARY KEY,
  plan_year                    INTEGER NOT NULL,
  carrier_name                 TEXT NOT NULL,
  plan_name                    TEXT NOT NULL,
  plan_type                    TEXT NOT NULL CHECK (plan_type IN ('HDHP_HSA','PPO','EPO','HMO')),
  is_active_plan               INTEGER NOT NULL DEFAULT 0 CHECK (is_active_plan IN (0,1)),
  active_months_mask           INTEGER NOT NULL DEFAULT 4095,
  monthly_premium_cents        INTEGER NOT NULL,
  estimated_monthly_aptc_cents INTEGER NOT NULL DEFAULT 0,
  employer_hsa_seed_cents      INTEGER NOT NULL DEFAULT 0,
  annual_deductible_ind_cents  INTEGER NOT NULL,
  annual_deductible_fam_cents  INTEGER,
  oop_max_ind_cents            INTEGER NOT NULL,
  oop_max_fam_cents            INTEGER,
  coinsurance_bps              INTEGER NOT NULL CHECK (coinsurance_bps BETWEEN 0 AND 10000),
  copay_rules_json             TEXT NOT NULL,
  created_at                   TEXT NOT NULL,
  deleted_at                   TEXT
);

CREATE TABLE longitudinal_metrics (
  id            TEXT PRIMARY KEY,
  person_id     TEXT NOT NULL REFERENCES persons(id),
  recorded_date TEXT NOT NULL,
  source        TEXT NOT NULL,
  category      TEXT NOT NULL,
  metric_name   TEXT NOT NULL,
  metric_value  REAL,
  unit          TEXT,
  ref_low       REAL,
  ref_high      REAL,
  expense_id    TEXT REFERENCES expenses(id) ON DELETE SET NULL,
  created_at    TEXT NOT NULL,
  deleted_at    TEXT
);

CREATE TABLE metric_monthly_rollups (
  id           TEXT PRIMARY KEY,
  person_id    TEXT NOT NULL REFERENCES persons(id),
  year_month   TEXT NOT NULL,
  source       TEXT NOT NULL,
  metric_name  TEXT NOT NULL,
  unit         TEXT,
  samples_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE local_ai_insights (
  id               TEXT PRIMARY KEY,
  generated_at     TEXT NOT NULL,
  model_name       TEXT NOT NULL,
  time_window_days INTEGER NOT NULL,
  prompt_focus     TEXT NOT NULL,
  insight_markdown TEXT NOT NULL,
  deleted_at       TEXT
);

CREATE TABLE connected_portals (
  id                TEXT PRIMARY KEY,
  portal_type       TEXT NOT NULL CHECK (portal_type IN ('ehr_clinical','payer_eob')),
  organization_name TEXT NOT NULL,
  fhir_base_url     TEXT NOT NULL,
  client_id         TEXT NOT NULL,
  last_sync_at      TEXT,
  created_at        TEXT NOT NULL,
  deleted_at        TEXT
);

-- ============================================================
-- 5. INDEXES, FTS5 & PURE-GUARD TRIGGERS
-- ============================================================
CREATE UNIQUE INDEX idx_expenses_dedup_active
  ON expenses(dedup_hmac) WHERE deleted_at IS NULL AND dedup_hmac IS NOT NULL;
CREATE UNIQUE INDEX idx_payments_dedup_active
  ON payment_transactions(dedup_hmac) WHERE deleted_at IS NULL AND dedup_hmac IS NOT NULL;
CREATE UNIQUE INDEX idx_doc_links_active_unique
  ON document_links(document_id, target_type, target_id) WHERE deleted_at IS NULL;

CREATE INDEX idx_expenses_person_date    ON expenses(person_id, expense_incurred_date DESC);
CREATE INDEX idx_expenses_plan_year      ON expenses(plan_year, service_start_date DESC);
CREATE INDEX idx_expenses_batch          ON expenses(import_batch_id);
CREATE INDEX idx_adjustments_expense     ON obligation_adjustments(expense_id);
CREATE INDEX idx_reimbursements_expense  ON expense_reimbursements(expense_id);
CREATE INDEX idx_items_expense           ON expense_items(expense_id);
CREATE INDEX idx_revisions_expense       ON claim_revisions(expense_id, payer_rank, revision_number);
CREATE INDEX idx_allocs_expense          ON payment_allocations(expense_id);
CREATE INDEX idx_allocs_payment          ON payment_allocations(payment_id);
CREATE INDEX idx_dist_lines_expense      ON hsa_distribution_lines(expense_id);
CREATE INDEX idx_dist_lines_distribution ON hsa_distribution_lines(distribution_id);
CREATE INDEX idx_corrections_dist        ON hsa_distribution_corrections(distribution_id);
CREATE INDEX idx_corrections_card        ON hsa_distribution_corrections(hsa_card_payment_id);
CREATE INDEX idx_corr_allocs_corr        ON hsa_correction_allocations(correction_id);
CREATE INDEX idx_doc_links_target        ON document_links(target_type, target_id);
CREATE INDEX idx_doc_links_doc           ON document_links(document_id);

CREATE VIRTUAL TABLE fts_ledger USING fts5(
  entity_type, entity_id UNINDEXED, title, party, codes, body,
  tokenize = 'porter unicode61'
);

-- Payment total & allocation guards (prevents lowering total_paid_cents below active allocations — R3_10!)
CREATE TRIGGER trg_payment_total_upd BEFORE UPDATE OF total_paid_cents, payment_status ON payment_transactions
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'PAYMENT_TOTAL_BELOW_ALLOCATIONS')
  WHERE ABS(COALESCE((SELECT SUM(pa.allocated_cents) FROM payment_allocations pa
                      WHERE pa.payment_id = NEW.id AND pa.deleted_at IS NULL), 0)) > ABS(NEW.total_paid_cents);
  SELECT RAISE(ABORT, 'CANNOT_VOID_PAYMENT_WITH_ACTIVE_REFUNDS')
  WHERE NEW.payment_status = 'voided' AND EXISTS (
    SELECT 1 FROM payment_transactions r WHERE r.refund_of_payment_id = NEW.id AND r.deleted_at IS NULL AND r.payment_status = 'paid'
  );
  SELECT RAISE(ABORT, 'PAYMENT_TOTAL_BELOW_ACTIVE_REFUNDS')
  WHERE EXISTS (
    SELECT 1 FROM payment_transactions r
    WHERE r.refund_of_payment_id = NEW.id AND r.deleted_at IS NULL AND r.payment_status = 'paid'
  ) AND (
    NEW.total_paid_cents <= 0 OR
    ABS(COALESCE((SELECT SUM(r.total_paid_cents) FROM payment_transactions r
                  WHERE r.refund_of_payment_id = NEW.id AND r.deleted_at IS NULL AND r.payment_status = 'paid'), 0)) > NEW.total_paid_cents
  );
END;

CREATE TRIGGER trg_refund_parent_ins BEFORE INSERT ON payment_transactions
WHEN NEW.refund_of_payment_id IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'REFUND_PARENT_INVALID')
  WHERE NEW.total_paid_cents >= 0 OR NOT EXISTS (
    SELECT 1 FROM payment_transactions p WHERE p.id = NEW.refund_of_payment_id AND p.deleted_at IS NULL AND p.payment_status = 'paid' AND p.total_paid_cents > 0
  );
  SELECT RAISE(ABORT, 'REFUND_EXCEEDS_ORIGINAL_PAYMENT')
  WHERE ABS(COALESCE((SELECT SUM(r.total_paid_cents) FROM payment_transactions r
                      WHERE r.refund_of_payment_id = NEW.refund_of_payment_id AND r.deleted_at IS NULL AND r.payment_status = 'paid'), 0) + NEW.total_paid_cents)
        > (SELECT p.total_paid_cents FROM payment_transactions p WHERE p.id = NEW.refund_of_payment_id);
END;

CREATE TRIGGER trg_refund_parent_upd BEFORE UPDATE OF total_paid_cents, refund_of_payment_id, payment_status, deleted_at ON payment_transactions
WHEN NEW.refund_of_payment_id IS NOT NULL AND NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'REFUND_PARENT_INVALID')
  WHERE NEW.total_paid_cents >= 0 OR NOT EXISTS (
    SELECT 1 FROM payment_transactions p WHERE p.id = NEW.refund_of_payment_id AND p.deleted_at IS NULL AND p.payment_status = 'paid' AND p.total_paid_cents > 0
  );
  SELECT RAISE(ABORT, 'REFUND_EXCEEDS_ORIGINAL_PAYMENT')
  WHERE NEW.payment_status = 'paid' AND ABS(COALESCE((SELECT SUM(r.total_paid_cents) FROM payment_transactions r
                      WHERE r.refund_of_payment_id = NEW.refund_of_payment_id AND r.deleted_at IS NULL AND r.payment_status = 'paid' AND r.id <> NEW.id), 0) + NEW.total_paid_cents)
        > (SELECT p.total_paid_cents FROM payment_transactions p WHERE p.id = NEW.refund_of_payment_id);
END;

CREATE TRIGGER trg_payment_alloc_cap_ins BEFORE INSERT ON payment_allocations WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ALLOCATION_EXCEEDS_PAYMENT_TOTAL') WHERE EXISTS (
    SELECT 1 FROM payment_transactions pt WHERE pt.id = NEW.payment_id AND (
      pt.deleted_at IS NOT NULL OR
      (pt.total_paid_cents >= 0 AND NEW.allocated_cents < 0) OR
      (pt.total_paid_cents < 0  AND NEW.allocated_cents > 0) OR
      ABS(COALESCE((SELECT SUM(pa.allocated_cents) FROM payment_allocations pa WHERE pa.payment_id = NEW.payment_id AND pa.deleted_at IS NULL), 0) + NEW.allocated_cents) > ABS(pt.total_paid_cents)
    )
  );
  SELECT RAISE(ABORT, 'ALLOCATION_ITEM_EXPENSE_MISMATCH') WHERE NEW.expense_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM expense_items ei WHERE ei.id = NEW.expense_item_id AND ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL
  );
END;

CREATE TRIGGER trg_payment_alloc_cap_upd BEFORE UPDATE OF allocated_cents, payment_id, expense_id, expense_item_id, deleted_at ON payment_allocations WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ALLOCATION_EXCEEDS_PAYMENT_TOTAL') WHERE EXISTS (
    SELECT 1 FROM payment_transactions pt WHERE pt.id = NEW.payment_id AND (
      pt.deleted_at IS NOT NULL OR
      (pt.total_paid_cents >= 0 AND NEW.allocated_cents < 0) OR
      (pt.total_paid_cents < 0  AND NEW.allocated_cents > 0) OR
      ABS(COALESCE((SELECT SUM(pa.allocated_cents) FROM payment_allocations pa WHERE pa.payment_id = NEW.payment_id AND pa.deleted_at IS NULL AND pa.id <> NEW.id), 0) + NEW.allocated_cents) > ABS(pt.total_paid_cents)
    )
  );
  SELECT RAISE(ABORT, 'ALLOCATION_ITEM_EXPENSE_MISMATCH') WHERE NEW.expense_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM expense_items ei WHERE ei.id = NEW.expense_item_id AND ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DIST_LINE_ALLOCATION_MISMATCH') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_lines hdl
    WHERE hdl.allocation_id = NEW.id AND hdl.deleted_at IS NULL AND hdl.expense_id <> NEW.expense_id
  );
END;

CREATE TRIGGER trg_payment_alloc_soft_delete_guard BEFORE UPDATE OF deleted_at ON payment_allocations
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_DELETE_ALLOCATION_WITH_ACTIVE_DIST_LINES')
  WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_lines hdl
    WHERE hdl.allocation_id = NEW.id AND hdl.deleted_at IS NULL
  );
END;

-- Prevent lowering/moving/soft-deleting an allocation below active HSA card corrections (Claude R5 — R6_1!)
CREATE TRIGGER trg_card_corr_alloc_guard
AFTER UPDATE OF allocated_cents, payment_id, expense_id, deleted_at ON payment_allocations
BEGIN
  SELECT RAISE(ABORT, 'ALLOCATION_BELOW_CARD_CORRECTIONS')
  WHERE COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
          WHERE c.hsa_card_payment_id = OLD.payment_id AND c.expense_id = OLD.expense_id
            AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected'), 0)
      > COALESCE((SELECT SUM(a.allocated_cents) FROM payment_allocations a
          WHERE a.payment_id = OLD.payment_id AND a.expense_id = OLD.expense_id
            AND a.deleted_at IS NULL), 0);
END;

-- Block soft-deleting a parent payment that still has active refund rows (R4_6!)
CREATE TRIGGER trg_payment_soft_delete_guard BEFORE UPDATE OF deleted_at ON payment_transactions
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_DELETE_PAYMENT_WITH_ACTIVE_REFUNDS')
  WHERE EXISTS (
    SELECT 1 FROM payment_transactions r
    WHERE r.refund_of_payment_id = NEW.id AND r.deleted_at IS NULL
  );
END;

-- Prevent clearing paid_directly_with_hsa, changing status from 'paid', or soft-deleting a payment with active card corrections (Claude R5 — R6_1!)
CREATE TRIGGER trg_card_corr_flag_guard
BEFORE UPDATE OF paid_directly_with_hsa, payment_status, deleted_at ON payment_transactions
WHEN NEW.paid_directly_with_hsa = 0 OR NEW.payment_status <> 'paid' OR NEW.deleted_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'PAYMENT_HAS_CARD_CORRECTIONS') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c
    WHERE c.hsa_card_payment_id = OLD.id AND c.deleted_at IS NULL
      AND c.custodian_status <> 'rejected'
  );
END;

-- Distribution line cap NET of reallocate_out + active unlinked corrections (fixes R3_2 & R4_2!)
CREATE TRIGGER trg_hsa_dist_line_cap_ins BEFORE INSERT ON hsa_distribution_lines WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DISTRIBUTION_LINES_EXCEED_TOTAL') WHERE EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = NEW.distribution_id AND hdl.deleted_at IS NULL), 0)
        - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                    JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                      AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'), 0)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'DIST_LINE_ALLOCATION_MISMATCH') WHERE NEW.allocation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM payment_allocations pa WHERE pa.id = NEW.allocation_id AND pa.expense_id = NEW.expense_id AND pa.deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DIST_LINE_ITEM_EXPENSE_MISMATCH') WHERE NEW.expense_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM expense_items ei WHERE ei.id = NEW.expense_item_id AND ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL
  );
END;

CREATE TRIGGER trg_hsa_dist_line_cap_upd BEFORE UPDATE OF amount_cents, distribution_id, expense_id, expense_item_id, allocation_id, deleted_at ON hsa_distribution_lines WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DISTRIBUTION_LINES_EXCEED_TOTAL') WHERE EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = NEW.distribution_id AND hdl.deleted_at IS NULL AND hdl.id <> NEW.id), 0)
        - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                    JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                      AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'), 0)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'DIST_LINE_ALLOCATION_MISMATCH') WHERE NEW.allocation_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM payment_allocations pa WHERE pa.id = NEW.allocation_id AND pa.expense_id = NEW.expense_id AND pa.deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'DIST_LINE_ITEM_EXPENSE_MISMATCH') WHERE NEW.expense_item_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM expense_items ei WHERE ei.id = NEW.expense_item_id AND ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL
  );
  -- Bidirectional parent-update guard: prevents moving line to another distribution while corrections reference it (R5_1!)
  SELECT RAISE(ABORT, 'CORRECTION_LINE_DISTRIBUTION_MISMATCH') WHERE EXISTS (
    SELECT 1 FROM hsa_correction_allocations a
    JOIN hsa_distribution_corrections c ON c.id = a.correction_id
    WHERE a.distribution_line_id = NEW.id AND a.deleted_at IS NULL AND c.deleted_at IS NULL
      AND (c.distribution_id IS NULL OR c.distribution_id <> NEW.distribution_id)
  );
  SELECT RAISE(ABORT, 'DIST_LINE_BELOW_CORRECTION_ALLOCATIONS')
  WHERE COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a
                  JOIN hsa_distribution_corrections c ON c.id = a.correction_id
                  WHERE a.distribution_line_id = NEW.id AND a.deleted_at IS NULL
                    AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected'), 0) > NEW.amount_cents;
END;

-- Block soft-deleting a distribution line that still has active correction allocations (R4_8!)
CREATE TRIGGER trg_hsa_dist_line_soft_delete_guard BEFORE UPDATE OF deleted_at ON hsa_distribution_lines
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_DELETE_DIST_LINE_WITH_ACTIVE_CORRECTIONS')
  WHERE EXISTS (
    SELECT 1 FROM hsa_correction_allocations a
    JOIN hsa_distribution_corrections c ON c.id = a.correction_id
    WHERE a.distribution_line_id = NEW.id AND a.deleted_at IS NULL AND c.deleted_at IS NULL
  );
END;

CREATE TRIGGER trg_hsa_dist_total_upd BEFORE UPDATE OF total_cents ON hsa_distributions WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'DISTRIBUTION_TOTAL_BELOW_LINES')
  WHERE COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = NEW.id AND hdl.deleted_at IS NULL), 0)
      - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                  JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                  WHERE c.distribution_id = NEW.id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                    AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'), 0)
      + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                  WHERE c.distribution_id = NEW.id AND c.deleted_at IS NULL
                    AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0) > NEW.total_cents;
END;

-- Correction caps: EXCLUDES reallocate_out (R4_1!) & rejected rows (R3_1!), caps unlinked (R4_2!), caps card allocations on INS & UPD (R4_4, R4_5!)
CREATE TRIGGER trg_hsa_corr_cap_ins BEFORE INSERT ON hsa_distribution_corrections WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CORRECTIONS_EXCEED_DISTRIBUTION')
  WHERE NEW.distribution_id IS NOT NULL AND NEW.custodian_status <> 'rejected' AND NEW.correction_type <> 'reallocate_out' AND EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.custodian_status <> 'rejected' AND c.correction_type <> 'reallocate_out'), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'UNLINKED_CORRECTION_EXCEEDS_UNLINKED_DRAW')
  WHERE NEW.distribution_id IS NOT NULL AND NEW.applies_to_unlinked_balance = 1 AND NEW.custodian_status <> 'rejected' AND EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = NEW.distribution_id AND hdl.deleted_at IS NULL), 0)
        - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                    JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                      AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'), 0)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'CARD_CORRECTION_MISSING_ALLOCATION')
  WHERE NEW.hsa_card_payment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM payment_allocations pa
    JOIN payment_transactions pt ON pt.id = pa.payment_id
    WHERE pa.payment_id = NEW.hsa_card_payment_id AND pa.expense_id = NEW.expense_id
      AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.paid_directly_with_hsa = 1
  );
  SELECT RAISE(ABORT, 'CARD_CORRECTION_EXCEEDS_EXPENSE_ALLOCATION')
  WHERE NEW.hsa_card_payment_id IS NOT NULL AND NEW.custodian_status <> 'rejected' AND EXISTS (
    SELECT 1 FROM payment_allocations pa
    WHERE pa.payment_id = NEW.hsa_card_payment_id AND pa.expense_id = NEW.expense_id AND pa.deleted_at IS NULL
      AND COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.hsa_card_payment_id = NEW.hsa_card_payment_id AND c.expense_id = NEW.expense_id
                      AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected'), 0)
        + NEW.amount_cents > pa.allocated_cents
  );
END;

CREATE TRIGGER trg_hsa_corr_cap_upd BEFORE UPDATE OF distribution_id, hsa_card_payment_id, correction_type, amount_cents, custodian_status, deleted_at, applies_to_unlinked_balance, expense_id ON hsa_distribution_corrections WHEN NEW.deleted_at IS NULL
BEGIN
  -- Bidirectional parent-update guard: prevents moving correction to another distribution while child allocations exist (R5_1!)
  SELECT RAISE(ABORT, 'CORRECTION_LINE_DISTRIBUTION_MISMATCH') WHERE EXISTS (
    SELECT 1 FROM hsa_correction_allocations a
    JOIN hsa_distribution_lines hdl ON hdl.id = a.distribution_line_id
    WHERE a.correction_id = NEW.id AND a.deleted_at IS NULL
      AND (NEW.distribution_id IS NULL OR hdl.distribution_id <> NEW.distribution_id)
  );
  SELECT RAISE(ABORT, 'CANNOT_ALLOCATE_UNLINKED_CORRECTION')
  WHERE NEW.applies_to_unlinked_balance = 1 AND EXISTS (
    SELECT 1 FROM hsa_correction_allocations a
    WHERE a.correction_id = NEW.id AND a.deleted_at IS NULL
  );
  SELECT RAISE(ABORT, 'CORRECTIONS_EXCEED_DISTRIBUTION')
  WHERE NEW.distribution_id IS NOT NULL AND NEW.custodian_status <> 'rejected' AND NEW.correction_type <> 'reallocate_out' AND EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.custodian_status <> 'rejected' AND c.correction_type <> 'reallocate_out' AND c.id <> NEW.id), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'UNLINKED_CORRECTION_EXCEEDS_UNLINKED_DRAW')
  WHERE NEW.distribution_id IS NOT NULL AND NEW.applies_to_unlinked_balance = 1 AND NEW.custodian_status <> 'rejected' AND EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = NEW.distribution_id
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = NEW.distribution_id AND hdl.deleted_at IS NULL), 0)
        - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                    JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                      AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'), 0)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = NEW.distribution_id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected' AND c.id <> NEW.id), 0)
        + NEW.amount_cents > hd.total_cents
  );
  SELECT RAISE(ABORT, 'CARD_CORRECTION_MISSING_ALLOCATION')
  WHERE NEW.hsa_card_payment_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM payment_allocations pa
    JOIN payment_transactions pt ON pt.id = pa.payment_id
    WHERE pa.payment_id = NEW.hsa_card_payment_id AND pa.expense_id = NEW.expense_id
      AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.paid_directly_with_hsa = 1
  );
  SELECT RAISE(ABORT, 'CARD_CORRECTION_EXCEEDS_EXPENSE_ALLOCATION')
  WHERE NEW.hsa_card_payment_id IS NOT NULL AND NEW.custodian_status <> 'rejected' AND EXISTS (
    SELECT 1 FROM payment_allocations pa
    WHERE pa.payment_id = NEW.hsa_card_payment_id AND pa.expense_id = NEW.expense_id AND pa.deleted_at IS NULL
      AND COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.hsa_card_payment_id = NEW.hsa_card_payment_id AND c.expense_id = NEW.expense_id
                      AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected' AND c.id <> NEW.id), 0)
        + NEW.amount_cents > pa.allocated_cents
  );
  SELECT RAISE(ABORT, 'CORRECTION_ALLOCS_EXCEED_LINE')
  WHERE NEW.custodian_status <> 'rejected' AND EXISTS (
    SELECT 1 FROM hsa_correction_allocations my_a
    JOIN hsa_distribution_lines hdl ON hdl.id = my_a.distribution_line_id
    WHERE my_a.correction_id = NEW.id AND my_a.deleted_at IS NULL
      AND COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a
                    JOIN hsa_distribution_corrections c ON c.id = a.correction_id
                    WHERE a.distribution_line_id = hdl.id AND a.deleted_at IS NULL
                      AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected' AND c.id <> NEW.id), 0)
        + my_a.amount_cents > hdl.amount_cents
  );
  SELECT RAISE(ABORT, 'CORRECTION_BELOW_ALLOCATIONS')
  WHERE COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a WHERE a.correction_id = NEW.id AND a.deleted_at IS NULL), 0) > NEW.amount_cents;
END;

-- Block deleting/rejecting/retyping/moving a reallocate_out whose released capacity is already in use (R5_3!)
CREATE TRIGGER trg_hsa_corr_reallocate_retract_guard
BEFORE UPDATE OF deleted_at, custodian_status, correction_type, distribution_id ON hsa_distribution_corrections
WHEN OLD.deleted_at IS NULL AND OLD.correction_type = 'reallocate_out' AND OLD.custodian_status <> 'rejected'
  AND (NEW.deleted_at IS NOT NULL OR NEW.custodian_status = 'rejected' OR NEW.correction_type <> 'reallocate_out' OR NEW.distribution_id IS NOT OLD.distribution_id)
BEGIN
  SELECT RAISE(ABORT, 'DISTRIBUTION_LINES_EXCEED_TOTAL') WHERE EXISTS (
    SELECT 1 FROM hsa_distributions hd WHERE hd.id = OLD.distribution_id
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = OLD.distribution_id AND hdl.deleted_at IS NULL), 0)
        - COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                    JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                    WHERE c.distribution_id = OLD.distribution_id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                      AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected' AND c.id <> OLD.id), 0)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = OLD.distribution_id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0) > hd.total_cents
  );
END;

-- Block shrinking/soft-deleting a reallocate_out allocation whose released capacity is already in use (R5_3!)
CREATE TRIGGER trg_hsa_corr_alloc_retract_guard
BEFORE UPDATE OF deleted_at, amount_cents ON hsa_correction_allocations
WHEN OLD.deleted_at IS NULL AND (NEW.deleted_at IS NOT NULL OR NEW.amount_cents < OLD.amount_cents)
BEGIN
  SELECT RAISE(ABORT, 'DISTRIBUTION_LINES_EXCEED_TOTAL') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections parent_c
    JOIN hsa_distributions hd ON hd.id = parent_c.distribution_id
    WHERE parent_c.id = OLD.correction_id AND parent_c.deleted_at IS NULL
      AND parent_c.correction_type = 'reallocate_out' AND parent_c.custodian_status <> 'rejected'
      AND COALESCE((SELECT SUM(hdl.amount_cents) FROM hsa_distribution_lines hdl WHERE hdl.distribution_id = hd.id AND hdl.deleted_at IS NULL), 0)
        - (COALESCE((SELECT SUM(hca.amount_cents) FROM hsa_correction_allocations hca
                     JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
                     WHERE c.distribution_id = hd.id AND c.deleted_at IS NULL AND hca.deleted_at IS NULL
                       AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected' AND hca.id <> OLD.id), 0)
           + CASE WHEN NEW.deleted_at IS NOT NULL THEN 0 ELSE NEW.amount_cents END)
        + COALESCE((SELECT SUM(c.amount_cents) FROM hsa_distribution_corrections c
                    WHERE c.distribution_id = hd.id AND c.deleted_at IS NULL
                      AND c.applies_to_unlinked_balance = 1 AND c.custodian_status <> 'rejected'), 0) > hd.total_cents
  );
END;

CREATE TRIGGER trg_hsa_corr_alloc_cap_ins BEFORE INSERT ON hsa_correction_allocations WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_ALLOCATE_UNLINKED_CORRECTION') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id AND c.applies_to_unlinked_balance = 1
  );
  SELECT RAISE(ABORT, 'CORRECTION_LINE_DISTRIBUTION_MISMATCH') WHERE NOT EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c
    JOIN hsa_distribution_lines hdl ON hdl.id = NEW.distribution_line_id
    WHERE c.id = NEW.correction_id AND c.deleted_at IS NULL AND hdl.deleted_at IS NULL
      AND c.distribution_id IS NOT NULL AND hdl.distribution_id = c.distribution_id
  );
  SELECT RAISE(ABORT, 'CORRECTION_ALLOCS_EXCEED_CORRECTION') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id
      AND COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a WHERE a.correction_id = NEW.correction_id AND a.deleted_at IS NULL), 0)
        + NEW.amount_cents > c.amount_cents
  );
  SELECT RAISE(ABORT, 'CORRECTION_ALLOCS_EXCEED_LINE')
  WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id AND c.custodian_status <> 'rejected'
  ) AND EXISTS (
    SELECT 1 FROM hsa_distribution_lines hdl WHERE hdl.id = NEW.distribution_line_id
      AND COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a
                    JOIN hsa_distribution_corrections c ON c.id = a.correction_id
                    WHERE a.distribution_line_id = NEW.distribution_line_id AND a.deleted_at IS NULL
                      AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected'), 0)
        + NEW.amount_cents > hdl.amount_cents
  );
END;

CREATE TRIGGER trg_hsa_corr_alloc_cap_upd BEFORE UPDATE OF amount_cents, correction_id, distribution_line_id, deleted_at ON hsa_correction_allocations WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'CANNOT_ALLOCATE_UNLINKED_CORRECTION') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id AND c.applies_to_unlinked_balance = 1
  );
  SELECT RAISE(ABORT, 'CORRECTION_LINE_DISTRIBUTION_MISMATCH') WHERE NOT EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c
    JOIN hsa_distribution_lines hdl ON hdl.id = NEW.distribution_line_id
    WHERE c.id = NEW.correction_id AND c.deleted_at IS NULL AND hdl.deleted_at IS NULL
      AND c.distribution_id IS NOT NULL AND hdl.distribution_id = c.distribution_id
  );
  SELECT RAISE(ABORT, 'CORRECTION_ALLOCS_EXCEED_CORRECTION') WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id
      AND COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a WHERE a.correction_id = NEW.correction_id AND a.deleted_at IS NULL AND a.id <> NEW.id), 0)
        + NEW.amount_cents > c.amount_cents
  );
  SELECT RAISE(ABORT, 'CORRECTION_ALLOCS_EXCEED_LINE')
  WHERE EXISTS (
    SELECT 1 FROM hsa_distribution_corrections c WHERE c.id = NEW.correction_id AND c.custodian_status <> 'rejected'
  ) AND EXISTS (
    SELECT 1 FROM hsa_distribution_lines hdl WHERE hdl.id = NEW.distribution_line_id
      AND COALESCE((SELECT SUM(a.amount_cents) FROM hsa_correction_allocations a
                    JOIN hsa_distribution_corrections c ON c.id = a.correction_id
                    WHERE a.distribution_line_id = NEW.distribution_line_id AND a.deleted_at IS NULL
                      AND c.deleted_at IS NULL AND c.custodian_status <> 'rejected' AND a.id <> NEW.id), 0)
        + NEW.amount_cents > hdl.amount_cents
  );
END;

-- Unconditional expense_items cap (0 base_obligation_cents allowed ONLY when no active items exist — R5_2!)
CREATE TRIGGER trg_expense_items_cap_ins BEFORE INSERT ON expense_items WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'EXPENSE_ITEMS_EXCEED_OBLIGATION') WHERE EXISTS (
    SELECT 1 FROM expenses e WHERE e.id = NEW.expense_id
      AND COALESCE((SELECT SUM(ei.amount_cents) FROM expense_items ei WHERE ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL), 0)
        + NEW.amount_cents > e.base_obligation_cents
  );
END;

CREATE TRIGGER trg_expense_items_cap_upd BEFORE UPDATE OF amount_cents, expense_id, deleted_at ON expense_items WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'EXPENSE_ITEMS_EXCEED_OBLIGATION') WHERE EXISTS (
    SELECT 1 FROM expenses e WHERE e.id = NEW.expense_id
      AND COALESCE((SELECT SUM(ei.amount_cents) FROM expense_items ei WHERE ei.expense_id = NEW.expense_id AND ei.deleted_at IS NULL AND ei.id <> NEW.id), 0)
        + NEW.amount_cents > e.base_obligation_cents
  );
  SELECT RAISE(ABORT, 'ITEM_REFERENCED_BY_ACTIVE_ALLOCATION')
  WHERE NEW.expense_id <> OLD.expense_id AND (
    EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.expense_item_id = NEW.id AND pa.deleted_at IS NULL)
    OR EXISTS (SELECT 1 FROM hsa_distribution_lines hdl WHERE hdl.expense_item_id = NEW.id AND hdl.deleted_at IS NULL)
  );
END;

CREATE TRIGGER trg_expense_item_soft_delete_guard BEFORE UPDATE OF deleted_at ON expense_items
WHEN NEW.deleted_at IS NOT NULL AND OLD.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'ITEM_REFERENCED_BY_ACTIVE_ALLOCATION')
  WHERE EXISTS (SELECT 1 FROM payment_allocations pa WHERE pa.expense_item_id = NEW.id AND pa.deleted_at IS NULL)
     OR EXISTS (SELECT 1 FROM hsa_distribution_lines hdl WHERE hdl.expense_item_id = NEW.id AND hdl.deleted_at IS NULL);
END;

CREATE TRIGGER trg_expense_base_below_items_upd BEFORE UPDATE OF base_obligation_cents ON expenses
WHEN NEW.deleted_at IS NULL
BEGIN
  SELECT RAISE(ABORT, 'EXPENSE_ITEMS_EXCEED_OBLIGATION')
  WHERE COALESCE((SELECT SUM(ei.amount_cents) FROM expense_items ei WHERE ei.expense_id = NEW.id AND ei.deleted_at IS NULL), 0)
        > NEW.base_obligation_cents;
END;

CREATE TRIGGER trg_claim_rev_scope_upd BEFORE UPDATE OF superseded_by_revision_id ON claim_revisions WHEN NEW.superseded_by_revision_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'SUPERSEDED_REVISION_SCOPE_MISMATCH') WHERE NOT EXISTS (
    SELECT 1 FROM claim_revisions r WHERE r.id = NEW.superseded_by_revision_id AND r.expense_id = NEW.expense_id AND r.payer_rank = NEW.payer_rank
  );
END;

-- Strictly idempotent batch-revert soft-delete cascade in dependency-safe topological order (R6_2!)
CREATE TRIGGER trg_batch_revert_soft_delete AFTER UPDATE OF reverted_at ON import_batches
WHEN NEW.reverted_at IS NOT NULL AND OLD.reverted_at IS NULL
BEGIN
  UPDATE document_links               SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE documents                    SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  -- 1) Unreferenced / replacement distribution lines first so released reallocate_out capacity is freed before retracting corrections
  UPDATE hsa_distribution_lines       SET deleted_at = NEW.reverted_at
  WHERE import_batch_id = NEW.id AND deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1 FROM hsa_correction_allocations a
      JOIN hsa_distribution_corrections c ON c.id = a.correction_id
      WHERE a.distribution_line_id = hsa_distribution_lines.id AND a.deleted_at IS NULL AND c.deleted_at IS NULL
    );
  -- 2) Correction allocations & corrections next (clears reallocate_out and HSA-card corrections before lines/payments)
  UPDATE hsa_correction_allocations   SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE hsa_distribution_corrections SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  -- 3) Remaining distribution lines & distributions
  UPDATE hsa_distribution_lines       SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE hsa_distributions            SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  -- 4) Payment allocations -> refund child payments -> parent payments
  UPDATE payment_allocations          SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE payment_transactions         SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL AND refund_of_payment_id IS NOT NULL;
  UPDATE payment_transactions         SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  -- 5) Revisions, reimbursements, adjustments, items -> expenses -> episodes
  UPDATE claim_revisions              SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE expense_reimbursements       SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE obligation_adjustments       SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE expense_items                SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE expenses                     SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
  UPDATE care_episodes                SET deleted_at = NEW.reverted_at WHERE import_batch_id = NEW.id AND deleted_at IS NULL;
END;

-- ============================================================
-- 6. DERIVED VIEWS (ZERO MUTATING TRIGGERS — 56/56 VERIFIED)
-- ============================================================
CREATE VIEW v_expense_substantiation AS
WITH active_batches AS (
  SELECT id FROM import_batches WHERE reverted_at IS NULL
),
-- Compute canonical claim adjudication directly from active revisions (fixes R3_3, R3_4, R3_5!)
active_revs AS (
  SELECT r.* FROM claim_revisions r
  WHERE r.deleted_at IS NULL AND (r.import_batch_id IS NULL OR r.import_batch_id IN active_batches)
),
unsuperseded_revs AS (
  SELECT r.* FROM active_revs r
  WHERE r.superseded_by_revision_id IS NULL
     OR r.superseded_by_revision_id NOT IN (SELECT id FROM active_revs)
),
primary_ranked AS (
  SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.expense_id ORDER BY r.is_duplicate_submission ASC, r.revision_number DESC) AS rn
  FROM unsuperseded_revs r WHERE r.payer_rank = 'primary'
),
secondary_ranked AS (
  SELECT r.*, ROW_NUMBER() OVER (PARTITION BY r.expense_id ORDER BY r.is_duplicate_submission ASC, r.revision_number DESC) AS rn
  FROM unsuperseded_revs r WHERE r.payer_rank = 'secondary'
),
active_claim_adjudication AS (
  SELECT
    e.id AS expense_id,
    pr.id AS pri_id,
    sr.id AS sec_id,
    CASE
      WHEN sr.id IS NOT NULL AND (
        (sr.based_on_primary_revision_id IS NOT NULL AND (pr.id IS NULL OR sr.based_on_primary_revision_id = pr.id))
        OR (sr.based_on_primary_revision_id IS NULL AND (pr.id IS NULL OR sr.recorded_at >= pr.recorded_at))
      ) THEN sr.patient_responsibility_cents
      WHEN pr.id IS NOT NULL THEN pr.patient_responsibility_cents
      ELSE NULL
    END AS resolved_obligation_cents,
    CASE
      WHEN sr.id IS NOT NULL AND (
        (sr.based_on_primary_revision_id IS NOT NULL AND (pr.id IS NULL OR sr.based_on_primary_revision_id = pr.id))
        OR (sr.based_on_primary_revision_id IS NULL AND (pr.id IS NULL OR sr.recorded_at >= pr.recorded_at))
      ) THEN sr.allowed_cents
      WHEN pr.id IS NOT NULL THEN pr.allowed_cents
      ELSE NULL
    END AS resolved_allowed_cents,
    CASE
      WHEN sr.id IS NOT NULL AND pr.id IS NOT NULL AND NOT (
        (sr.based_on_primary_revision_id IS NOT NULL AND sr.based_on_primary_revision_id = pr.id)
        OR (sr.based_on_primary_revision_id IS NULL AND sr.recorded_at >= pr.recorded_at)
      ) THEN 1 ELSE 0
    END AS has_stale_cob_warning
  FROM expenses e
  LEFT JOIN primary_ranked pr ON pr.expense_id = e.id AND pr.rn = 1
  LEFT JOIN secondary_ranked sr ON sr.expense_id = e.id AND sr.rn = 1
  WHERE e.expense_kind = 'medical_claim' AND (pr.id IS NOT NULL OR sr.id IS NOT NULL)
),
active_adjustments AS (
  SELECT oa.expense_id, SUM(oa.delta_cents) AS net_delta_cents
  FROM obligation_adjustments oa
  WHERE oa.deleted_at IS NULL AND (oa.import_batch_id IS NULL OR oa.import_batch_id IN active_batches)
  GROUP BY oa.expense_id
),
active_other_reimb AS (
  SELECT er.expense_id, SUM(er.amount_cents) AS net_event_reimb_cents
  FROM expense_reimbursements er
  WHERE er.deleted_at IS NULL AND er.status = 'settled'
    AND (er.import_batch_id IS NULL OR er.import_batch_id IN active_batches)
  GROUP BY er.expense_id
),
raw_active_docs AS (
  SELECT d.id AS document_id, dl.target_id AS expense_id, d.doc_type, d.documented_amount_cents,
         MAX(0, COALESCE(aca.resolved_obligation_cents, e.base_obligation_cents) + COALESCE(adj.net_delta_cents, 0)) AS weight_cents
  FROM document_links dl
  JOIN documents d ON d.id = dl.document_id
  JOIN expenses e ON e.id = dl.target_id AND e.deleted_at IS NULL AND (e.import_batch_id IS NULL OR e.import_batch_id IN active_batches)
  LEFT JOIN active_claim_adjudication aca ON aca.expense_id = e.id
  LEFT JOIN active_adjustments adj ON adj.expense_id = e.id
  WHERE dl.target_type = 'expense' AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
    AND (d.import_batch_id IS NULL OR d.import_batch_id IN active_batches)
    AND (dl.import_batch_id IS NULL OR dl.import_batch_id IN active_batches)
  UNION ALL
  SELECT d.id AS document_id, pa.expense_id, d.doc_type, d.documented_amount_cents, MAX(0, pa.allocated_cents) AS weight_cents
  FROM document_links dl
  JOIN documents d ON d.id = dl.document_id
  JOIN payment_allocations pa ON pa.payment_id = dl.target_id
  JOIN payment_transactions pt ON pt.id = pa.payment_id
  WHERE dl.target_type = 'payment' AND dl.deleted_at IS NULL AND d.deleted_at IS NULL
    AND pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.is_auto_copay = 0
    AND (d.import_batch_id IS NULL OR d.import_batch_id IN active_batches)
    AND (pa.import_batch_id IS NULL OR pa.import_batch_id IN active_batches)
    AND (pt.import_batch_id IS NULL OR pt.import_batch_id IN active_batches)
),
dedup_proof_weights AS (
  SELECT document_id, expense_id, documented_amount_cents, MAX(weight_cents) AS weight_cents
  FROM raw_active_docs WHERE doc_type = 'payment_proof' AND documented_amount_cents IS NOT NULL
  GROUP BY document_id, expense_id, documented_amount_cents
),
proof_doc_totals AS (
  SELECT document_id, SUM(weight_cents) AS total_weight_cents, COUNT(*) AS exp_cnt
  FROM dedup_proof_weights GROUP BY document_id
),
prorated_proof_credits AS (
  SELECT dpw.expense_id,
    SUM(CASE WHEN pdt.total_weight_cents > 0 THEN (dpw.documented_amount_cents * dpw.weight_cents) / pdt.total_weight_cents
             ELSE dpw.documented_amount_cents / pdt.exp_cnt END) AS credited_proof_cents
  FROM dedup_proof_weights dpw JOIN proof_doc_totals pdt ON pdt.document_id = dpw.document_id
  GROUP BY dpw.expense_id
),
doc_flags AS (
  SELECT expense_id,
    MAX(CASE WHEN doc_type = 'itemized_receipt' THEN 1 ELSE 0 END) AS has_itemized_receipt,
    MAX(CASE WHEN doc_type = 'eob' THEN 1 ELSE 0 END)              AS has_eob,
    MAX(CASE WHEN doc_type = 'payment_proof' THEN 1 ELSE 0 END)    AS has_payment_proof,
    MAX(CASE WHEN doc_type = 'lmn' THEN 1 ELSE 0 END)              AS has_lmn,
    MAX(CASE WHEN doc_type = 'payment_proof' AND documented_amount_cents IS NOT NULL THEN 1 ELSE 0 END) AS has_nonnull_proof_amount
  FROM raw_active_docs GROUP BY expense_id
),
active_payments AS (
  SELECT
    pa.expense_id,
    SUM(pa.allocated_cents) AS net_paid_cents,
    SUM(CASE
      WHEN pt.paid_directly_with_hsa = 1 THEN 0
      WHEN pa.expense_item_id IS NULL THEN pa.allocated_cents
      WHEN ei.hsa_eligibility = 'eligible' THEN pa.allocated_cents
      WHEN ei.hsa_eligibility = 'conditional_lmn' AND COALESCE(df.has_lmn, 0) = 1 THEN pa.allocated_cents
      ELSE 0
    END) AS eligible_item_cash_paid_cents,
    SUM(CASE WHEN pt.paid_directly_with_hsa = 1 THEN pa.allocated_cents ELSE 0 END) AS paid_with_hsa_cents,
    SUM(CASE WHEN pt.paid_directly_with_hsa = 1 AND ha.id IS NOT NULL AND e.expense_incurred_date < ha.effective_established_date
             THEN pa.allocated_cents ELSE 0 END) AS invalid_hsa_card_cents,
    MAX(CASE WHEN pt.is_auto_copay = 1 THEN 1 ELSE 0 END) AS has_auto_copay_payment
  FROM payment_allocations pa
  JOIN payment_transactions pt ON pt.id = pa.payment_id
  JOIN expenses e ON e.id = pa.expense_id
  LEFT JOIN expense_items ei ON ei.id = pa.expense_item_id AND ei.deleted_at IS NULL
  LEFT JOIN doc_flags df ON df.expense_id = pa.expense_id
  LEFT JOIN hsa_accounts ha ON ha.id = pt.hsa_account_id AND ha.deleted_at IS NULL
  WHERE pa.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid'
    AND (pa.import_batch_id IS NULL OR pa.import_batch_id IN active_batches)
    AND (pt.import_batch_id IS NULL OR pt.import_batch_id IN active_batches)
  GROUP BY pa.expense_id
),
-- Direct HSA debit-card payment corrections (explicit expense_id handles multi-expense swipes — fixes R4_4!)
card_corrections AS (
  SELECT
    hdc.expense_id,
    SUM(hdc.amount_cents) AS resolved_card_cents,
    SUM(CASE WHEN hdc.correction_type = 'nonqualified_taxable' THEN hdc.amount_cents ELSE 0 END) AS taxed_card_cents
  FROM hsa_distribution_corrections hdc
  JOIN payment_transactions pt ON pt.id = hdc.hsa_card_payment_id
  WHERE hdc.hsa_card_payment_id IS NOT NULL AND hdc.expense_id IS NOT NULL
    AND hdc.deleted_at IS NULL AND pt.deleted_at IS NULL AND pt.payment_status = 'paid' AND pt.paid_directly_with_hsa = 1
    AND (hdc.import_batch_id IS NULL OR hdc.import_batch_id IN active_batches)
    AND ((hdc.correction_type = 'mistaken_dist_repayment' AND hdc.custodian_status = 'accepted_mistaken_return')
         OR hdc.correction_type = 'nonqualified_taxable')
  GROUP BY hdc.expense_id
),
active_dist_lines AS (
  SELECT
    hdl.id AS line_id, hdl.distribution_id, hdl.expense_id, hdl.amount_cents,
    CASE
      WHEN e.expense_incurred_date >= ha.effective_established_date
       AND (e.person_id = ha.owner_person_id OR COALESCE(ptr.is_qualifying_individual,
            CASE p.tax_qualification_state WHEN 'qualified' THEN 1 WHEN 'not_qualified' THEN 0 ELSE NULL END, 0) = 1)
      THEN 1 ELSE 0
    END AS is_valid_for_account
  FROM hsa_distribution_lines hdl
  JOIN hsa_distributions hd ON hd.id = hdl.distribution_id
  JOIN hsa_accounts ha ON ha.id = hd.hsa_account_id
  JOIN expenses e ON e.id = hdl.expense_id
  JOIN persons p ON p.id = e.person_id
  LEFT JOIN person_tax_relationships ptr
    ON ptr.owner_person_id = ha.owner_person_id AND ptr.patient_person_id = e.person_id
   AND ptr.tax_year = CAST(SUBSTR(e.expense_incurred_date, 1, 4) AS INTEGER) AND ptr.deleted_at IS NULL
  WHERE hdl.deleted_at IS NULL AND hd.deleted_at IS NULL AND ha.deleted_at IS NULL
    AND (hdl.import_batch_id IS NULL OR hdl.import_batch_id IN active_batches)
    AND (hd.import_batch_id IS NULL OR hd.import_batch_id IN active_batches)
),
dist_line_totals AS (
  SELECT distribution_id, SUM(amount_cents) AS dist_sum_cents FROM active_dist_lines GROUP BY distribution_id
),
gross_hsa AS (
  SELECT expense_id,
    SUM(amount_cents) AS gross_reimbursed_cents,
    SUM(CASE WHEN is_valid_for_account = 1 THEN amount_cents ELSE 0 END) AS valid_reimbursed_cents,
    SUM(CASE WHEN is_valid_for_account = 0 THEN amount_cents ELSE 0 END) AS invalid_account_reimbursed_cents
  FROM active_dist_lines GROUP BY expense_id
),
explicit_corr_allocs AS (
  SELECT adl.expense_id, hdc.correction_type, hca.amount_cents, adl.is_valid_for_account
  FROM hsa_correction_allocations hca
  JOIN hsa_distribution_corrections hdc ON hdc.id = hca.correction_id
  JOIN active_dist_lines adl ON adl.line_id = hca.distribution_line_id
  WHERE hca.deleted_at IS NULL AND hdc.deleted_at IS NULL AND hdc.distribution_id IS NOT NULL
    AND (hdc.import_batch_id IS NULL OR hdc.import_batch_id IN active_batches)
    AND ((hdc.correction_type = 'mistaken_dist_repayment' AND hdc.custodian_status = 'accepted_mistaken_return')
         OR hdc.correction_type IN ('reallocate_out','nonqualified_taxable'))
),
-- NO implicit proration or expense_id bypass (fixes R4_2 & R4_7!): linked distribution corrections MUST use hsa_correction_allocations
hsa_corrections AS (
  SELECT expense_id,
    SUM(CASE WHEN is_valid_for_account = 1 THEN amount_cents ELSE 0 END) AS resolved_valid_cents,
    SUM(CASE WHEN is_valid_for_account = 0 THEN amount_cents ELSE 0 END) AS resolved_invalid_cents,
    SUM(CASE WHEN correction_type = 'nonqualified_taxable' THEN amount_cents ELSE 0 END) AS taxed_nonqualified_cents
  FROM explicit_corr_allocs
  GROUP BY expense_id
),
scoped_expenses AS (
  SELECT e.*,
    CASE WHEN e.deleted_at IS NULL AND (e.import_batch_id IS NULL OR e.import_batch_id IN active_batches) THEN 1 ELSE 0 END AS is_active_expense
  FROM expenses e
  LEFT JOIN gross_hsa gh ON gh.expense_id = e.id
  LEFT JOIN active_payments ap ON ap.expense_id = e.id
  WHERE (e.deleted_at IS NULL AND (e.import_batch_id IS NULL OR e.import_batch_id IN active_batches))
     OR COALESCE(gh.gross_reimbursed_cents, 0) > 0
     OR COALESCE(ap.paid_with_hsa_cents, 0) > 0
),
item_eligibility AS (
  SELECT ei.expense_id, COUNT(*) AS item_count,
    SUM(CASE WHEN ei.hsa_eligibility = 'eligible' THEN ei.amount_cents
             WHEN ei.hsa_eligibility = 'conditional_lmn' AND COALESCE(df.has_lmn, 0) = 1 THEN ei.amount_cents ELSE 0 END) AS eligible_items_cents
  FROM expense_items ei LEFT JOIN doc_flags df ON df.expense_id = ei.expense_id
  WHERE ei.deleted_at IS NULL AND (ei.import_batch_id IS NULL OR ei.import_batch_id IN active_batches)
  GROUP BY ei.expense_id
),
base_calc AS (
  SELECT
    e.id AS expense_id, e.episode_id, e.person_id, e.plan_year, e.expense_incurred_date, e.expense_kind,
    e.is_active_expense, e.manual_status_override, e.is_historical_backfill, e.lmn_required,
    COALESCE(aca.resolved_allowed_cents, e.allowed_cents) AS resolved_allowed_cents,
    COALESCE(aca.has_stale_cob_warning, 0) AS has_stale_cob_warning,
    MAX(0, e.reimbursed_elsewhere_cents + COALESCE(aor.net_event_reimb_cents, 0)) AS effective_reimbursed_elsewhere_cents,
    e.itemized_deducted_cents,
    CASE WHEN e.is_active_expense = 1
         THEN MAX(0, COALESCE(aca.resolved_obligation_cents, e.base_obligation_cents) + COALESCE(adj.net_delta_cents, 0))
         ELSE 0 END AS effective_obligation_cents,
    COALESCE(ap.net_paid_cents, 0) AS net_paid_cents,
    COALESCE(ap.eligible_item_cash_paid_cents, 0) AS eligible_item_cash_paid_cents,
    COALESCE(ap.paid_with_hsa_cents, 0) AS paid_with_hsa_cents,
    COALESCE(ap.invalid_hsa_card_cents, 0) AS invalid_hsa_card_cents,
    COALESCE(ap.has_auto_copay_payment, 0) AS has_auto_copay_payment,
    COALESCE(cc.resolved_card_cents, 0) AS resolved_card_cents,
    COALESCE(cc.taxed_card_cents, 0) AS taxed_card_cents,
    COALESCE(df.has_itemized_receipt, 0) AS has_itemized_receipt,
    COALESCE(df.has_eob, 0) AS has_eob,
    COALESCE(df.has_payment_proof, 0) AS has_payment_proof,
    COALESCE(df.has_lmn, 0) AS has_lmn,
    COALESCE(df.has_nonnull_proof_amount, 0) AS has_nonnull_proof_amount,
    COALESCE(ppc.credited_proof_cents, 0) AS credited_proof_cents,
    -- Unified override-first precedence matching v_hsa_account_reimbursable EXACTLY (fixes R3_7!)
    CASE WHEN EXISTS (
      SELECT 1 FROM hsa_accounts ha
      LEFT JOIN person_tax_relationships ptr
        ON ptr.owner_person_id = ha.owner_person_id AND ptr.patient_person_id = e.person_id
       AND ptr.tax_year = CAST(SUBSTR(e.expense_incurred_date, 1, 4) AS INTEGER) AND ptr.deleted_at IS NULL
      WHERE ha.deleted_at IS NULL
        AND (e.person_id = ha.owner_person_id
             OR COALESCE(ptr.is_qualifying_individual,
                  CASE p.tax_qualification_state WHEN 'qualified' THEN 1 WHEN 'not_qualified' THEN 0 ELSE NULL END, 0) = 1)
    ) THEN 1 ELSE 0 END AS is_tax_qualified_patient,
    CASE WHEN EXISTS (
      SELECT 1 FROM hsa_accounts ha WHERE ha.deleted_at IS NULL AND e.expense_incurred_date >= ha.effective_established_date
    ) THEN 1 ELSE 0 END AS established_for_any_hsa,
    COALESCE(gh.valid_reimbursed_cents, 0) AS valid_reimbursed_cents,
    COALESCE(gh.invalid_account_reimbursed_cents, 0) AS invalid_account_reimbursed_cents,
    COALESCE(hc.resolved_valid_cents, 0) AS resolved_valid_cents,
    COALESCE(hc.resolved_invalid_cents, 0) AS resolved_invalid_cents,
    COALESCE(hc.taxed_nonqualified_cents, 0) AS taxed_nonqualified_cents,
    COALESCE(ie.item_count, 0) AS item_count,
    COALESCE(ie.eligible_items_cents, 0) AS eligible_items_cents,
    e.hsa_eligibility
  FROM scoped_expenses e
  JOIN persons p ON p.id = e.person_id
  LEFT JOIN active_claim_adjudication aca ON aca.expense_id = e.id
  LEFT JOIN active_adjustments adj        ON adj.expense_id = e.id
  LEFT JOIN active_other_reimb aor        ON aor.expense_id = e.id
  LEFT JOIN active_payments ap            ON ap.expense_id = e.id
  LEFT JOIN card_corrections cc           ON cc.expense_id = e.id
  LEFT JOIN doc_flags df                  ON df.expense_id = e.id
  LEFT JOIN prorated_proof_credits ppc    ON ppc.expense_id = e.id
  LEFT JOIN item_eligibility ie           ON ie.expense_id = e.id
  LEFT JOIN gross_hsa gh                  ON gh.expense_id = e.id
  LEFT JOIN hsa_corrections hc            ON hc.expense_id = e.id
),
elig_calc AS (
  SELECT b.*,
    CASE
      WHEN b.is_active_expense = 0 THEN 0
      WHEN b.is_tax_qualified_patient = 0 THEN 0
      WHEN b.lmn_required = 'yes' AND b.has_lmn = 0 THEN 0
      WHEN b.item_count > 0 THEN MIN(b.effective_obligation_cents, MAX(0, b.eligible_items_cents))
      WHEN b.hsa_eligibility = 'eligible' THEN b.effective_obligation_cents
      WHEN b.hsa_eligibility = 'conditional_lmn' AND b.has_lmn = 1 THEN b.effective_obligation_cents
      ELSE 0
    END AS eligible_obligation_cents
  FROM base_calc b
),
oop_calc AS (
  SELECT ec.*,
    MIN(MAX(0, ec.eligible_item_cash_paid_cents), MAX(0, ec.effective_obligation_cents - MAX(0, ec.paid_with_hsa_cents))) AS cash_oop_cents,
    CASE WHEN ec.established_for_any_hsa = 0 THEN 0
      ELSE MAX(0, ec.eligible_obligation_cents - ec.effective_reimbursed_elsewhere_cents - ec.itemized_deducted_cents)
    END AS total_hsa_ceiling_cents,
    MAX(0, ec.valid_reimbursed_cents - ec.resolved_valid_cents) AS unresolved_valid_draws_cents,
    MAX(0, ec.invalid_account_reimbursed_cents - ec.resolved_invalid_cents) AS unresolved_invalid_draws_cents
  FROM elig_calc ec
),
final_math AS (
  SELECT oc.*,
    MIN(MAX(0, oc.paid_with_hsa_cents - MAX(0, oc.invalid_hsa_card_cents)), oc.total_hsa_ceiling_cents) AS qualified_hsa_card_cents,
    MAX(0, MAX(0, oc.paid_with_hsa_cents)
           - MIN(MAX(0, oc.paid_with_hsa_cents - MAX(0, oc.invalid_hsa_card_cents)), oc.total_hsa_ceiling_cents)
           - oc.resolved_card_cents) AS nonqualified_hsa_card_spend_cents,
    MIN(oc.cash_oop_cents, MAX(0, oc.total_hsa_ceiling_cents - MIN(MAX(0, oc.paid_with_hsa_cents - MAX(0, oc.invalid_hsa_card_cents)), oc.total_hsa_ceiling_cents))) AS qualified_oop_cents
  FROM oop_calc oc
)
SELECT
  fm.expense_id, fm.episode_id, fm.person_id, fm.plan_year, fm.expense_incurred_date, fm.expense_kind,
  fm.effective_obligation_cents, fm.eligible_obligation_cents, fm.effective_reimbursed_elsewhere_cents,
  fm.net_paid_cents, fm.paid_with_hsa_cents,
  (fm.unresolved_valid_draws_cents + fm.unresolved_invalid_draws_cents) AS net_hsa_reimbursed_cents,
  (fm.taxed_nonqualified_cents + fm.taxed_card_cents) AS taxed_nonqualified_cents,
  fm.qualified_oop_cents,
  MAX(0, fm.qualified_oop_cents - fm.unresolved_valid_draws_cents - fm.unresolved_invalid_draws_cents) AS available_to_reimburse_cents,
  (MAX(0, fm.unresolved_valid_draws_cents - fm.qualified_oop_cents) + fm.unresolved_invalid_draws_cents) AS over_reimbursed_cents,
  fm.nonqualified_hsa_card_spend_cents,
  (MAX(0, fm.qualified_oop_cents - fm.unresolved_valid_draws_cents - fm.unresolved_invalid_draws_cents)
   - (MAX(0, fm.unresolved_valid_draws_cents - fm.qualified_oop_cents) + fm.unresolved_invalid_draws_cents)) AS hsa_reimbursable_balance_cents,
  fm.established_for_any_hsa, fm.is_tax_qualified_patient, fm.has_stale_cob_warning,
  fm.has_itemized_receipt, fm.has_eob, fm.has_payment_proof, fm.has_lmn,
  CASE
    WHEN fm.is_active_expense = 0 THEN 'C'
    WHEN fm.lmn_required = 'yes' AND fm.has_lmn = 0 THEN 'C'
    WHEN (fm.has_eob = 1 OR fm.has_itemized_receipt = 1) AND fm.has_payment_proof = 1
         AND fm.has_nonnull_proof_amount = 1
         AND fm.credited_proof_cents >= MIN(fm.net_paid_cents, fm.effective_obligation_cents)
         AND MIN(fm.net_paid_cents, fm.effective_obligation_cents) > 0 THEN 'A'
    WHEN fm.has_eob = 1 OR fm.has_itemized_receipt = 1 OR fm.has_payment_proof = 1 OR fm.is_historical_backfill = 1 THEN 'B'
    WHEN fm.has_auto_copay_payment = 1 THEN 'B_AUTO'
    ELSE 'C'
  END AS substantiation_grade,
  CASE
    WHEN fm.is_active_expense = 0 THEN 'deleted_with_active_hsa_draw'
    WHEN fm.manual_status_override IS NOT NULL THEN fm.manual_status_override
    WHEN fm.expense_kind = 'medical_claim' AND fm.resolved_allowed_cents IS NULL AND fm.has_eob = 0 THEN 'awaiting_eob'
    WHEN fm.net_paid_cents > fm.effective_obligation_cents THEN 'overpaid_credit_due'
    WHEN fm.net_paid_cents = fm.effective_obligation_cents THEN 'paid_in_full'
    ELSE 'balance_due'
  END AS derived_expense_status
FROM final_math fm;

CREATE VIEW v_hsa_account_reimbursable AS
SELECT
  v.expense_id, ha.id AS hsa_account_id, ha.owner_person_id,
  CASE
    WHEN v.expense_incurred_date >= ha.effective_established_date
     AND (v.person_id = ha.owner_person_id OR COALESCE(ptr.is_qualifying_individual,
          CASE p.tax_qualification_state WHEN 'qualified' THEN 1 WHEN 'not_qualified' THEN 0 ELSE NULL END, 0) = 1)
    THEN 1 ELSE 0
  END AS is_eligible_for_account,
  CASE
    WHEN v.expense_incurred_date >= ha.effective_established_date
     AND (v.person_id = ha.owner_person_id OR COALESCE(ptr.is_qualifying_individual,
          CASE p.tax_qualification_state WHEN 'qualified' THEN 1 WHEN 'not_qualified' THEN 0 ELSE NULL END, 0) = 1)
    THEN v.available_to_reimburse_cents ELSE 0
  END AS available_from_account_cents
FROM v_expense_substantiation v
CROSS JOIN hsa_accounts ha
JOIN persons p ON p.id = v.person_id
LEFT JOIN person_tax_relationships ptr
  ON ptr.owner_person_id = ha.owner_person_id AND ptr.patient_person_id = v.person_id
 AND ptr.tax_year = CAST(SUBSTR(v.expense_incurred_date, 1, 4) AS INTEGER) AND ptr.deleted_at IS NULL
WHERE ha.deleted_at IS NULL;

-- Catches $500 draws with no linked expenses (fixes R3_8!; flattened CTEs avoid SQLite nesting depth limits)
CREATE VIEW v_hsa_distribution_audit AS
WITH active_batches AS (SELECT id FROM import_batches WHERE reverted_at IS NULL),
line_sums AS (
  SELECT distribution_id, SUM(amount_cents) AS allocated_cents
  FROM hsa_distribution_lines
  WHERE deleted_at IS NULL AND (import_batch_id IS NULL OR import_batch_id IN active_batches)
  GROUP BY distribution_id
),
released_sums AS (
  SELECT c.distribution_id, SUM(hca.amount_cents) AS released_cents
  FROM hsa_correction_allocations hca
  JOIN hsa_distribution_corrections c ON c.id = hca.correction_id
  JOIN hsa_distribution_lines hdl ON hdl.id = hca.distribution_line_id
  WHERE c.deleted_at IS NULL AND hca.deleted_at IS NULL AND hdl.deleted_at IS NULL
    AND c.correction_type = 'reallocate_out' AND c.custodian_status <> 'rejected'
    AND (c.import_batch_id IS NULL OR c.import_batch_id IN active_batches)
    AND (hca.import_batch_id IS NULL OR hca.import_batch_id IN active_batches)
    AND (hdl.import_batch_id IS NULL OR hdl.import_batch_id IN active_batches)
  GROUP BY c.distribution_id
),
unlinked_corr_sums AS (
  SELECT c.distribution_id, SUM(c.amount_cents) AS resolved_cents
  FROM hsa_distribution_corrections c
  WHERE c.deleted_at IS NULL AND c.applies_to_unlinked_balance = 1
    AND (c.import_batch_id IS NULL OR c.import_batch_id IN active_batches)
    AND ((c.correction_type = 'mistaken_dist_repayment' AND c.custodian_status = 'accepted_mistaken_return')
         OR c.correction_type = 'nonqualified_taxable')
  GROUP BY c.distribution_id
)
SELECT
  hd.id AS distribution_id, hd.hsa_account_id, hd.tax_year, hd.distribution_date, hd.total_cents,
  COALESCE(ls.allocated_cents, 0) - COALESCE(rs.released_cents, 0) AS net_allocated_lines_cents,
  MAX(0, hd.total_cents
         - (COALESCE(ls.allocated_cents, 0) - COALESCE(rs.released_cents, 0))
         - COALESCE(uc.resolved_cents, 0)) AS unsubstantiated_distribution_cents
FROM hsa_distributions hd
LEFT JOIN line_sums ls ON ls.distribution_id = hd.id
LEFT JOIN released_sums rs ON rs.distribution_id = hd.id
LEFT JOIN unlinked_corr_sums uc ON uc.distribution_id = hd.id
WHERE hd.deleted_at IS NULL AND (hd.import_batch_id IS NULL OR hd.import_batch_id IN active_batches);

CREATE VIEW v_household_hsa_summary AS
WITH exp_tot AS (
  SELECT
    COALESCE(SUM(available_to_reimburse_cents), 0) AS avail_c,
    COALESCE(SUM(over_reimbursed_cents), 0) AS over_c,
    COALESCE(SUM(nonqualified_hsa_card_spend_cents), 0) AS card_c
  FROM v_expense_substantiation
),
dist_tot AS (
  SELECT COALESCE(SUM(unsubstantiated_distribution_cents), 0) AS unlinked_c
  FROM v_hsa_distribution_audit
)
SELECT
  exp_tot.avail_c AS total_available_to_reimburse_cents,
  exp_tot.over_c AS total_expense_over_reimbursed_cents,
  dist_tot.unlinked_c AS total_unlinked_distribution_cents,
  exp_tot.card_c AS total_nonqualified_hsa_card_spend_cents,
  exp_tot.over_c + exp_tot.card_c + dist_tot.unlinked_c AS total_actionable_hsa_alert_cents
FROM exp_tot CROSS JOIN dist_tot;
```

---

## 6. Local-First Single-Writer Command Log, Conflict Exit & Hardened Supabase SQL

### 6.1 Offline Sequence, 512 KiB Pre-Commit Cap & Explicit Conflict Resolution
* **Pre-Commit Command Size Cap (`R3-B4`):** Worker enforces `unpadded_command_bytes <= 524_288` (`512 KiB`, guaranteeing envelope `< 1 MiB` RPC cap). Bulk CSV/Excel/Apple Health imports auto-chunk into `≤100`-row commands sharing one `import_batch_id`.
* **`envelope_sha256`:** Lowercase hex `SHA-256(header[0..51] || ciphertext_with_tag)`.
* **7-Step Local Commit:** (1) Build deterministic `writeSet` (zero mutating `AFTER` triggers!) & encrypt `cmd-<seq>-<id>.enc` → (2) Write & `fsync` command file → (3) Apply `writeSet` in SQLite → (4) Write & `fsync` immutable `heads/head-<deviceId>-<seq_10pad>-<uuid>.json` (`HMAC(K_meta_mac)`) → (5) Push via `push_vault_commands` RPC → (6) Update external `%LOCALAPPDATA%\HealthLedger\trust_state.json`.
* **Crash Recovery & Out-of-Order Grace:** On startup, if `head-*.json` arrives before its `cmd-*.enc` via OneDrive, enter non-destructive **"Waiting for Synced File"** retry state. Replay any persisted `cmd-*.enc` > checkpoint `seq` idempotently.
* **Explicit Writable Exit From Fork / Conflict (`ResolveVaultFork` — Fixes `R3-B3` & `R4-B3`):**
  1. **When Cloud Sync Is Enabled (Append-Only Cloud Always Wins):** Because `vault_commands` on Supabase cannot be deleted, a divergent local branch cannot overwrite Cloud. Desktop first persists a `fork_resolution_intent.json` crash-resume marker in `%LOCALAPPDATA%\HealthLedger\` (so a crash mid-resolution resumes deterministically on restart — `M1` test), then moves **all** local divergent artifacts with `seq > fork_ancestor_seq` — **`commands/`, `heads/`, AND local `checkpoints/chk-<seq>-*` at or after the fork point** — into `quarantine/<iso_ts>/`, exporting a readable JSON summary of quarantined `domainInput`s so local changes can be re-entered **on top of** Cloud's head.
  2. Desktop rebuilds SQLite cleanly from Cloud's latest checkpoint + tail, appends `RecordForkResolution` at `cloud_latest_seq + 1` (fresh CSPRNG nonce), updates external `trust_state.json`, clears `fork_resolution_intent.json`, and **returns Vault to writable mode**.
  3. *(Choosing Branch A vs. Branch B applies only in **Tier-0 Local-Folder-Only** mode, where losing `commands/`, `heads/`, AND `checkpoints/` with `seq > fork_ancestor_seq` are quarantined identically.)*
  4. Deliberate backup restore either seeds a fresh `VaultDirectory` / `household_id` (default) or explicitly resets `trust_state.json` after Passphrase/Recovery Key confirmation.

### 6.2 Multi-Part Chunked `CompensateImportBatch` & `AUTO-COPAY` (`R4-B4`, `R6_2`)
Refuses revert if batch created an `hsa_distributions` row or later active commands depend on its rows (`BatchRevertConflict[]`). Otherwise, `CompensateImportBatch` splits deterministically into **`1..K` chunked commands** (`partIndex: 1..K`, `partCount: K`, each `≤100` `RowMutation`s and `≤512 KiB`) ordered in explicit **dependency-safe topological order**: `document_links → documents → unreferenced/replacement hsa_distribution_lines → hsa_correction_allocations → hsa_distribution_corrections → remaining hsa_distribution_lines → hsa_distributions → payment_allocations → refund payment_transactions → parent payment_transactions → claim_revisions → expense_reimbursements → obligation_adjustments → expense_items → expenses → care_episodes` (freeing replacement lines before retracting `reallocate_out`, clearing card corrections before payments, and deleting refunds before parent payments). Each chunk records `(targetBatchId, partIndex, partCount)` in command metadata so crash recovery resumes at `maxCommittedPart + 1` without double-applying (`M1` test). **Only the final chunk (`partIndex === partCount`) sets `import_batches.reverted_at` and `reverted_by_command_id`**, making large reverts (e.g., 1,500+ rows) crash-resumable and guaranteed under the `1 MiB` RPC cap.

### 6.3 2-Phase Checkpoints, Rolling-3 Retention & Blob GC
Immutable `chk-<seq_10pad>-<checkpoint_id>.enc` (`HLV2 Kind=2`), rolling-3 retention on Supabase Storage, explicit GC only for unreferenced blobs >90 days old.

### 6.4 OneDrive-Safe `VaultDirectory` + External `trust_state.json`
`manifest.json`, `keys/keyring.json` (Desktop writes only!), `keys/desktop_secrets.enc` (mirrored encrypted to cloud!), immutable `heads/head-<deviceId>-<seq>-<uuid>.json`, `checkpoints/chk-<seq>-<uuid>.enc`, `commands/<deviceId>/cmd-<seq>-<uuid>.enc`, `blobs/<2ch>/<uuid>.enc`, and `quarantine/<iso_ts>/`. High-water mark **`trust_state.json`** lives **outside** OneDrive in `%LOCALAPPDATA%\HealthLedger\`.

### 6.5 Hardened 5-Table Supabase SQL (`bootstrap_household` + `update_keyring` + Hash-CAS RPC — Fixes `R3-B1`!)

```sql
-- Built-in pg_catalog.sha256() is used below (zero pgcrypto / extensions schema dependency).
grant usage on schema public to authenticated;

-- SETUP REQUIREMENT: Disable public signups (enable_signup = false) in Supabase Auth
-- immediately after creating the owner account!

create table public.households (
  id uuid primary key,
  latest_seq bigint not null default 0,
  latest_command_hash text not null,
  keyring_version int not null default 1,
  keyring_json jsonb not null,
  inbox_pubkey_x25519 text not null,
  updated_at timestamptz default now()
);

create table public.household_members (
  household_id uuid not null references public.households(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  primary key (household_id, user_id)
);

create table public.vault_commands (
  household_id uuid not null references public.households(id) on delete cascade,
  seq bigint not null,
  command_id uuid not null,
  prev_command_hash text not null,
  envelope_sha256 text not null,
  envelope_b64 text not null,
  created_at timestamptz default now(),
  primary key (household_id, seq),
  unique (household_id, command_id)
);

create table public.vault_checkpoints (
  household_id uuid not null references public.households(id) on delete cascade,
  checkpoint_id uuid not null,
  seq bigint not null,
  command_chain_hash text not null,
  storage_path text not null,
  sha256_hex text not null,
  byte_size bigint not null,
  created_at timestamptz default now(),
  primary key (household_id, checkpoint_id)
);

create table public.pending_inbox (
  id uuid primary key,
  household_id uuid not null references public.households(id) on delete cascade,
  storage_path text not null,
  padded_byte_size bigint not null,
  status text not null default 'pending' check (status in ('pending','processed','dismissed')),
  created_at timestamptz default now()
);

create or replace function public.is_household_member(target_hh uuid)
returns boolean language sql security definer stable set search_path = '' as $$
  select exists (select 1 from public.household_members where household_id = target_hh and user_id = (select auth.uid()));
$$;

-- R3-B1 & R5 FIX: Strict single-household-per-project claim RPC (blocks second user AND second household id!)
create or replace function public.bootstrap_household(
  p_id uuid, p_genesis text, p_keyring jsonb, p_inbox_pk text
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  lock table public.households in exclusive mode;
  if (select auth.uid()) is null then raise exception 'ACCESS_DENIED'; end if;
  if exists (select 1 from public.households where id <> p_id) then
    raise exception 'PROJECT_ALREADY_CLAIMED';
  end if;
  if exists (select 1 from public.households where id = p_id) then
    if not public.is_household_member(p_id) then
      raise exception 'PROJECT_ALREADY_CLAIMED';
    end if;
    return;
  end if;
  insert into public.households(id, latest_command_hash, keyring_json, inbox_pubkey_x25519)
  values (p_id, p_genesis, p_keyring, p_inbox_pk);
  insert into public.household_members(household_id, user_id) values (p_id, (select auth.uid()));
end;
$$;

-- R3-B1 FIX: Optimistic keyring update RPC (prevents direct latest_seq mutation!)
create or replace function public.update_keyring(
  p_id uuid, p_expected int, p_keyring jsonb
)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_household_member(p_id) then raise exception 'ACCESS_DENIED'; end if;
  update public.households
  set keyring_json = p_keyring,
      inbox_pubkey_x25519 = coalesce(nullif(p_keyring->>'inboxPubKeyX25519B64', ''), inbox_pubkey_x25519),
      keyring_version = p_expected + 1,
      updated_at = now()
  where id = p_id and keyring_version = p_expected;
  if not found then raise exception 'KEYRING_VERSION_CONFLICT'; end if;
end;
$$;

create or replace function public.push_vault_commands(
  p_household_id uuid,
  p_commands jsonb
)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_hh public.households%rowtype;
  v_cmd jsonb;
  v_existing public.vault_commands%rowtype;
  v_raw bytea;
  v_actual_sha text;
  v_hdr_hh bytea;
  v_hdr_cmd bytea;
  v_next_seq bigint;
  v_last_hash text;
  v_accepted int := 0;
begin
  if not public.is_household_member(p_household_id) then raise exception 'ACCESS_DENIED'; end if;
  if jsonb_typeof(p_commands) <> 'array' or jsonb_array_length(p_commands) > 100 then
    raise exception 'INVALID_COMMAND_BATCH_SIZE';
  end if;

  select * into v_hh from public.households where id = p_household_id for update;
  if not found then raise exception 'HOUSEHOLD_NOT_FOUND'; end if;

  v_next_seq := v_hh.latest_seq;
  v_last_hash := v_hh.latest_command_hash;

  for v_cmd in select * from jsonb_array_elements(p_commands) order by (value->>'seq')::bigint asc
  loop
    v_raw := decode(v_cmd->>'envelope_b64', 'base64');
    if octet_length(v_raw) < 68 or octet_length(v_raw) > 1048576 then
      raise exception 'INVALID_ENVELOPE_SIZE';
    end if;
    if substring(v_raw from 1 for 4) <> '\x484c5632'::bytea
       or get_byte(v_raw, 4) <> 2 or get_byte(v_raw, 5) <> 1 then
      raise exception 'INVALID_HLV2_HEADER';
    end if;
    v_hdr_hh  := decode(replace(p_household_id::text, '-', ''), 'hex');
    v_hdr_cmd := decode(replace((v_cmd->>'command_id')::uuid::text, '-', ''), 'hex');
    if substring(v_raw from 9 for 16) <> v_hdr_hh or substring(v_raw from 25 for 16) <> v_hdr_cmd then
      raise exception 'ENVELOPE_IDENTITY_MISMATCH';
    end if;

    v_actual_sha := encode(pg_catalog.sha256(v_raw), 'hex');
    if v_actual_sha <> lower(v_cmd->>'envelope_sha256') then
      raise exception 'ENVELOPE_HASH_MISMATCH';
    end if;

    select * into v_existing from public.vault_commands
    where household_id = p_household_id and command_id = (v_cmd->>'command_id')::uuid;

    if found then
      if v_existing.envelope_sha256 <> v_actual_sha or v_existing.seq <> (v_cmd->>'seq')::bigint then
        raise exception 'COMMAND_ID_PAYLOAD_MISMATCH';
      end if;
    else
      if (v_cmd->>'seq')::bigint <> v_next_seq + 1 or (v_cmd->>'prev_command_hash') <> v_last_hash then
        raise exception 'HASH_OR_SEQ_CONFLICT:latest_seq=%,latest_hash=%', v_next_seq, v_last_hash;
      end if;

      insert into public.vault_commands (
        household_id, seq, command_id, prev_command_hash, envelope_sha256, envelope_b64
      ) values (
        p_household_id, (v_cmd->>'seq')::bigint, (v_cmd->>'command_id')::uuid,
        v_cmd->>'prev_command_hash', v_actual_sha, v_cmd->>'envelope_b64'
      );

      v_next_seq := (v_cmd->>'seq')::bigint;
      v_last_hash := v_actual_sha;
      v_accepted := v_accepted + 1;
    end if;
  end loop;

  update public.households
  set latest_seq = v_next_seq, latest_command_hash = v_last_hash, updated_at = now()
  where id = p_household_id;

  return jsonb_build_object('latest_seq', v_next_seq, 'latest_command_hash', v_last_hash, 'accepted', v_accepted);
end;
$$;

revoke all on function public.is_household_member(uuid), public.bootstrap_household(uuid, text, jsonb, text),
  public.update_keyring(uuid, int, jsonb), public.push_vault_commands(uuid, jsonb) from public, anon;
grant execute on function public.is_household_member(uuid), public.bootstrap_household(uuid, text, jsonb, text),
  public.update_keyring(uuid, int, jsonb), public.push_vault_commands(uuid, jsonb) to authenticated;

revoke all on table public.households, public.household_members, public.vault_commands,
  public.vault_checkpoints, public.pending_inbox from public, anon;
-- households, household_members, and vault_commands are SELECT-only directly (all writes go via RPC!).
-- vault_checkpoints and pending_inbox intentionally allow RLS-enforced (is_household_member) client writes.
grant select on table public.households, public.household_members, public.vault_commands to authenticated;
grant select, insert, delete on table public.vault_checkpoints to authenticated;
grant select, insert, update, delete on table public.pending_inbox to authenticated;

alter table public.households        enable row level security;
alter table public.household_members enable row level security;
alter table public.vault_commands    enable row level security;
alter table public.vault_checkpoints enable row level security;
alter table public.pending_inbox     enable row level security;

create policy hh_member_select on public.households for select to authenticated using (public.is_household_member(id));
create policy mem_select_self  on public.household_members for select to authenticated using (user_id = (select auth.uid()));
create policy cmd_member_read  on public.vault_commands for select to authenticated using (public.is_household_member(household_id));
create policy chk_member_all   on public.vault_checkpoints for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));
create policy inbox_member_all on public.pending_inbox for all to authenticated using (public.is_household_member(household_id)) with check (public.is_household_member(household_id));

-- Private Storage Bucket ('phi-vault', public = false)
-- Paths: <hh>/blobs/<2ch>/<uuid>.enc | <hh>/checkpoints/<chk>.enc | <hh>/inbox/<id>.enc | <hh>/secrets/desktop_secrets.enc
-- Crash-safe CASE WHEN prevents 22P02 ::uuid cast errors on malformed or non-UUID folder paths.
create policy phi_member_all on storage.objects for all to authenticated
  using (
    case
      when bucket_id = 'phi-vault'
       and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_household_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  )
  with check (
    case
      when bucket_id = 'phi-vault'
       and (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      then public.is_household_member(((storage.foldername(name))[1])::uuid)
      else false
    end
  );
```

---

## 7. Document Intelligence Pipeline (`v2`) & Visual Provenance
Preserves `v1` Phase 5 (`E1`–`E7`, `L1`–`L3`) with updated `L1` (`B_AUTO` + soft-delete upgrade), `L4` (qualifying vs. standard premiums + `dpc_membership`), native PDF text → `Windows.Media.Ocr` (optional lazy ONNX `RapidOCR` later) recording `ocr_engine` + `ocr_engine_version` + `parser_version` (never fabricating confidence scores), and `<DocumentPreview>` hover-to-highlight `[0..1]` `SourceSpan.bbox` overlays.

---

## 8. Document-First Frontend & Three-Dimension Status UX
Pure TS `src/core/` + `vault.worker.ts` & `ingest.worker.ts` + domain-scoped `src/features/*` (`<400–500 LOC`), live SQL subscriptions, 3 ported themes (`stone`, `spruce`, `editorial`), separate **Financial Status** / **Evidence Completeness Grade** (non-legal indicator) / **HSA Status** badges, `"Needs Attention"` home (including stale COB & unlinked distributions!), `"Why This Number"` drawer, Reimbursement Planner, Recovery Key quiz + yearly drill reminder, and iPhone data-age badge.

---

## 9. 20-Year Durability, Cloud-Only Recovery & "Break-Glass" Bundle
* **Three Survival Layers:** (1) OneDrive-safe `VaultDirectory`, (2) `.hlvault2.zip` (**zero-tail checkpoint + HMAC-authenticated `manifest.json` + `keys/keyring.json` + encrypted `keys/desktop_secrets.enc` + all blobs**), (3) standalone **`tools/recover_vault.py`** (~400–500 LOC).
* **Cloud-Only Disaster Recovery (PC + Local Folder Lost):** Sign into Supabase on a new Desktop → fetch `households.keyring_json` + latest `vault_checkpoints` + tail `vault_commands` + `blobs/` + mirrored `<hh>/secrets/desktop_secrets.enc` → unwrap `HMK` via Passphrase or 64-hex Recovery Key → hydrate local `VaultDirectory` & reset local `trust_state.json`. *(If `desktop_secrets.enc` is ever absent, regenerate a fresh `X25519` inbox keypair via `update_keyring()` and dismiss undecryptable legacy `pending_inbox` items; ledger and PDFs remain 100% intact.)*
* **Portable 2046 Recovery Archive:** Release archives bundle a **portable embeddable Python interpreter + matching platform wheel files** (`cryptography`, `argon2-cffi`) alongside `HLV2-FORMAT.md` so 2046 recovery avoids ABI/PyPI drift.

---

## 10. Lossless `v1` (`v0.1.24`) → `v2` Migration (Checkpoint-Bootstrapped!)
* Reads paginated live `v1` Supabase (all 13 tables + blobs) or `v1` `.hlvault.zip`, parsing decimals as strings.
* **Checkpoint-Bootstrapped Genesis (`R3-B4`):** Writes migrated state directly into a **`seq = 0` genesis checkpoint (`chk-00000000-<id>.enc`)** and calls `bootstrap_household(id, 'CHECKPOINT_GENESIS:<sha256>', keyring, inbox_pk)` — never pushing a giant >1 MiB command!
* **Two-Tier Gate:** Raw Accounting Parity (`diff == 0`) + reviewed Rule-Upgrade Delta Report. `v1` stays sole writer during burn-in.
* **Free-Tier Pause-Slot Burn-In & Cutover:** Because Supabase Free Tier allows 2 *active* projects and **paused projects do not count toward the limit**, `v2` never co-hosts inside the `v1` database and keeps unprefixed `public.*` + `'phi-vault'` canonical for every install. Run `M3`–`M4` locally on Windows Desktop (`Tier 0`) and develop `M5` against `supabase start`. At `M6` cutover: drain `v1` `pending_inbox`, stop `v1` writes (and disable the `v1` Vercel keepalive cron), export and test-restore a final `v1` `.hlvault.zip` cold backup (never relying on Supabase pause retention — treat the pause window conservatively as ≤90 days), run the final `M2` migration passing both Tier-1 and Tier-2 gates, **pause** the `v1` Supabase project (freeing an active slot while keeping `v1` intact for 1-click rollback), create a fresh `v2` Supabase project with §6.5 verbatim, push `seq = 0`, burn in, and delete paused `v1` once `v2` and `.hlvault2.zip` recovery are verified. *(Alternatively, if simultaneous live cloud/iPhone burn-in while `v1` remains active writer is desired, temporarily pause the second unrelated free project during burn-in, then delete `v1` and resume the second project at cutover.)*

---

## 11. "Friend Todd" Self-Hosting UX

| Tier | Accounts Needed | Steps |
|---|---|---|
| **Tier 0 — Offline Desktop** | **None** | Run signed Windows `.exe`, pick folder, confirm Recovery Key. Works offline immediately. |
| **Tier 1 — Sync + iPhone PWA** | **1 free Supabase + 1 free Vercel Static** | Apply `0001_v2_sync.sql`, create owner login, **disable public signups** in Supabase Auth. Deploy static `dist/` to **Vercel Static** (`*.vercel.app` — zero secrets!). Add to iPhone Home Screen, scan 1 QR code, unlock with Face ID (`iOS 18+`). |
| **Tier 2 — Optional Desktop FHIR (`M6`)** | Free personal dev app | BYO `client_id` directly from Desktop Tauri Rust (`healthledger://oauth/callback`). |

---

## 12. Thin-Slice-First Phased Roadmap (`M0` → `M6`)

| Milestone | Deliverable | Hard Exit Gate |
|---|---|---|
| **M0 — Freeze Verification & Recovery** | Freeze `HLV2-FORMAT.md`; TS + Python crypto/padding/compression/keyring-HMAC vectors; 56-case SQLite suite + 44 Postgres 16.16 assertions (`PG1`–`PG7`, Appendix A); Windows 11 WebView2 PRF spike; portable Python + `tools/recover_vault.py`. | Clean offline restore (Recovery Key & Passphrase) passes; **56/56 SQLite & 44/44 Postgres 16.16 tests executed & passed** (`SPEC-v2.md` Rev 9 **`M0 FROZEN`**). |
| **M1 — Thin Vertical Slice & VaultDirectory** | `packages/core` (`sqlite-wasm` Worker, `512 KiB` chunking, multi-part `CompensateImportBatch`, offline `seq`, `ResolveVaultFork`, external `trust_state.json`) + Tauri v2 shell. Prove **EOB → Payment → Proof → Draw → Undo → Restore**. | **Two-branch fork resolution test** (incl. crash at each step of `ResolveVaultFork`, quarantining losing commands/heads/checkpoints & returning writable) AND **large-import (1,500+ row) multi-part revert test** (incl. crash between `CompensateImportBatch` parts + command-engine revert of itemized, refund, card-correction, and reallocation batch shapes) pass. |
| **M2 — Checkpoint-Bootstrapped `v1 → v2` Migrator** | 13-table paginated `v1` importer writing `seq = 0` genesis checkpoint. | Raw Parity Gate `diff == 0` + reviewed Rule-Upgrade Delta Report on real `v1` backup copy. |
| **M3 — Desktop UI & UX Completeness** | Document-first flow, 3-badge model, `"Needs Attention"` (incl. stale COB & unlinked draws), `"Why This Number"` drawer, Reimbursement Planner, 3 themes, `.hlvault2.zip`, optional Shortcut watch folder. | Everyday desktop use with zero cloud accounts. |
| **M4 — Worker Ingestion & Provenance** | Modular parser registry, `Windows.Media.Ocr` + version provenance, `<DocumentPreview>` `bbox` overlays, golden corpus, gated Ollama. | E1–E7 / L1–L4 corpus passes; zero UI freeze on 15-PDF batch scan. |
| **M5 — Hardened Supabase Sync & Vercel Static PWA** | `0001_v2_sync.sql` (`PG1`–`PG7` re-run in CI), rolling-3 checkpoints, Cloud-Only Recovery drill, Vercel Static PWA, Home-Screen gate, iOS 17/18 PRF probe, 1-QR setup & locked `X25519` outbox. | Second user & second household rejected (`PROJECT_ALREADY_CLAIMED`); bad `envelope_sha256` rejected; offline iPhone verified. |
| **M6 — Burn-In, Optional Direct-Rust FHIR / ONNX OCR & Cutover** | Optional `TauriRustFhirTransport` + optional ONNX `RapidOCR` pack, 2-week burn-in, pause-slot `v1 → v2` Supabase project cutover (`v1` paused for rollback, deleted after verification), final `v1` freeze migration, merge `v2` → `main` (`v2.0.0`). | Clean `recover_vault.py` drill against production `v2` backup. |

---

## Appendix A — Canonical `M0` Verification Matrix (56 SQLite + 44 Postgres 16.16 Assertions)

### A.1 SQLite Assertions (56 / 56 Passing in `node:sqlite` on Node v26.15.0)
* **`T1`–`T10`, `S9` (11):** pre-establishment, `pending` payment, reverted batch, soft-deleted dist, ineligible after draw, `$50/$30` overpayment, FSA `$100` / `$0` paid, accepted mistaken-dist return, proof on deleted payment, re-import after soft-delete, `$1` proof on `$5,000` bill (`Grade B`).
* **`A1`–`A12`, `TR1`–`TR2` (14):** `$50` FSA + `$50` OOP, HSA card ineligible, `other` fail-closed, pre-account draw blocks double-draw, deleted expense keeps warning, `'refunded'` rejected by CHECK, explicit multi-expense return (`hsa_correction_allocations`), `nonqualified_taxable` resolution, NULL proof caps at `B`, shared `$100` proof pro-rated (`B`, `$200` → `A`), re-import after batch revert, non-cancelling aggregates, cap triggers, view-computed `claim_revisions` (`00 → 01` & secondary COB).
* **`T11`–`T17` (7):** per-account `v_hsa_account_reimbursable`, partner B disqualifying draw, mixed `$200` receipt paid on ineligible item, explicit `hsa_correction_allocations` (`$25`/`$10`), secondary COB post-draw (`$80 → $10`), duplicate `$50` proof dedup, `expense_reimbursements` ledger.
* **`R3_1`–`R3_10` (10):** rejected repayment excluded from cap, `reallocate_out` releases line capacity, reverting `rev1` restores `rev0`, standalone `is_duplicate_submission=1` `$0` rev ignored, stale secondary COB warning, canonical refunds + void guard, unified override-first tax-qualification across both views, unlinked `$500` draw alert, `hsa_card_payment_id` correction clears card spend, `BEFORE UPDATE` parent-total caps.
* **`R4_1`–`R4_8` (8 Round-4 & pre-freeze hardening cases):**
  * `R4_1`: `reallocate_out` excluded from distribution correction cap → subsequent `$100` mistaken-distribution repayment succeeds.
  * `R4_2`: Returning unlinked `$400` (`applies_to_unlinked_balance = 1`) on a `$500` draw with `$100` linked to `e1` does **NOT** credit `e1` (`e1.available = 0`, `unsubstantiated_distribution_cents = 0`); attempting `$401` unlinked aborts (`UNLINKED_CORRECTION_EXCEEDS_UNLINKED_DRAW`).
  * `R4_3`: Claim reprocessed with `is_denied = 1` (`$20 → $100`) **updates** effective obligation to `$100` (while `is_duplicate_submission = 1` stays ignored).
  * `R4_4`: Multi-expense `$100` HSA card swipe corrected with explicit `expense_id` clears targeted expense cleanly; omitting `expense_id` rejected by CHECK.
  * `R4_5`: Updating a `rejected` card correction to `accepted_mistaken_return` when it exceeds allocation aborts (`CARD_CORRECTION_EXCEEDS_EXPENSE_ALLOCATION`).
  * `R4_6`: Soft-deleting a payment that still has an active refund row aborts (`CANNOT_DELETE_PAYMENT_WITH_ACTIVE_REFUNDS`).
  * `R4_7`: Setting `expense_id` directly on a distribution-draw correction (`distribution_id IS NOT NULL`) rejected by CHECK; cross-distribution `hsa_correction_allocations` rejected (`CORRECTION_LINE_DISTRIBUTION_MISMATCH`); updating a `rejected` distribution correction to `accepted_mistaken_return` over its line cap aborts (`CORRECTION_ALLOCS_EXCEED_LINE`).
  * `R4_8`: `BEFORE UPDATE` symmetry guards abort on raising `hsa_correction_allocations.amount_cents`, raising `expense_items.amount_cents` / lowering `expenses.base_obligation_cents` past items, enlarging a negative refund `total_paid_cents` past the parent payment, and soft-deleting a `hsa_distribution_lines` row with active correction allocations.
* **`R5_1`–`R5_4` (4 ChatGPT Rev 7 hardening cases):**
  * `R5_1`: Moving `hsa_distribution_corrections.distribution_id` or `hsa_distribution_lines.distribution_id` across distributions while active `hsa_correction_allocations` exist both abort (`CORRECTION_LINE_DISTRIBUTION_MISMATCH`).
  * `R5_2`: Setting `expenses.base_obligation_cents = 0` with `$100` of active `expense_items` aborts (`EXPENSE_ITEMS_EXCEED_OBLIGATION`); negative `base_obligation_cents` rejected by CHECK; inserting a `$100` item onto a `$0` `base_obligation_cents` expense aborts (`EXPENSE_ITEMS_EXCEED_OBLIGATION`).
  * `R5_3`: Soft-deleting, rejecting, or shrinking a `reallocate_out` correction or allocation whose released capacity is already in use by a replacement line aborts (`DISTRIBUTION_LINES_EXCEED_TOTAL`); moving/deleting referenced `expense_items` (`ITEM_REFERENCED_BY_ACTIVE_ALLOCATION`) or `payment_allocations` (`CANNOT_DELETE_ALLOCATION_WITH_ACTIVE_DIST_LINES`) aborts.
  * `R5_4`: Lowering a parent payment's `total_paid_cents` below its active refunds (even after lowering its allocation) aborts (`PAYMENT_TOTAL_BELOW_ACTIVE_REFUNDS`).
* **`R6_1`–`R6_2` (2 Claude Rev 8 final freeze cases):**
  * `R6_1`: On a `$200` ineligible expense with two `$100` HSA card swipes (`p1`, `p2`) and a `$100` `nonqualified_taxable` correction on `p1`, soft-deleting `p1`'s allocation, lowering it to `1¢`, moving it to another expense (`ALLOCATION_BELOW_CARD_CORRECTIONS`), clearing `p1.paid_directly_with_hsa = 0`, setting `p1.payment_status = 'pending'`/`'voided'`, or soft-deleting `p1` (`PAYMENT_HAS_CARD_CORRECTIONS`) all abort — preserving `nonqualified_hsa_card_spend_cents = 10000` for `p2`.
  * `R6_2`: Topological `trg_batch_revert_soft_delete` cleanly reverts a batch combining itemized expenses, a payment + refund, an HSA-card correction, and a `reallocate_out` + replacement line; reverting a batch whose HSA-card payment carries an active correction from a *later* un-reverted batch aborts cleanly (`ALLOCATION_BELOW_CARD_CORRECTIONS` / `PAYMENT_HAS_CARD_CORRECTIONS`).

### A.2 Postgres 16.16 RLS & RPC Attack Assertions (44 / 44 Verified by Claude; Re-Run in `M5` CI vs. Live Supabase)
* `PG1` (**24 / 24**): `anon` denied on all 5 tables and all RPCs (`PUBLIC` default `EXECUTE` revoked on all `public` RPCs/helpers, with explicit `GRANT`s exposing only intended verbs to `authenticated`).
* `PG2` (**5 / 5**): Second authenticated user calling `bootstrap_household()` raises `PROJECT_ALREADY_CLAIMED`; **already-authenticated owner calling `bootstrap_household()` with a second `p_id` also raises `PROJECT_ALREADY_CLAIMED`** (idempotent retry allowed only for same `p_id` by owner); direct `INSERT` into `household_members` denied.
* `PG3` (**4 / 4**): Owner direct `UPDATE public.households SET latest_seq = 999` or direct `INSERT`/`UPDATE`/`DELETE` on `vault_commands` denied (no grant/policy).
* `PG4` (**2 / 2**): `update_keyring()` with stale `p_expected` raises `KEYRING_VERSION_CONFLICT`.
* `PG5` (**1 / 1**): `push_vault_commands()` with valid `envelope_b64` + wrong `envelope_sha256` raises `ENVELOPE_HASH_MISMATCH`.
* `PG6` (**2 / 2**): Idempotent retry with identical `command_id` + `envelope_sha256` succeeds without advancing `latest_seq`.
* `PG7` (**6 / 6**): Second authenticated non-member denied `INSERT`/`DELETE` on `vault_checkpoints` and denied `SELECT`/`INSERT`/`UPDATE`/`DELETE` on `pending_inbox` by RLS (`is_household_member(household_id)`); malformed non-UUID `storage.objects` paths (e.g. `not-a-uuid/blob.enc`, root `.emptyFolderPlaceholder`) deny cleanly (`false`) without raising `22P02 invalid input syntax for type uuid`. *(Plus 3 extra stranger attacks — storage write, push, keyring update — refused.)*
