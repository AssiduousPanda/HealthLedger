# HealthLedger Vault

**HealthLedger Vault** is a personal, zero-knowledge healthcare financial ledger, longitudinal health record, insurance plan simulator, and local-AI document processor built with Next.js, Supabase, and Vercel.

Neither your database host (Supabase) nor your web host (Vercel) can read your Protected Health Information (PHI): sensitive documents, notes, line items, vitals, and lab values are encrypted in your browser before upload using **AES-256-GCM** with authenticated associated data (**AAD**) and a master Data Encryption Key (**DEK**) protected by your Vault Passphrase, 24-word Recovery Key, or Passkey/Face ID.

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2FAssiduousPanda%2FHealthLedger&env=NEXT_PUBLIC_SUPABASE_URL,NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY,CRON_SECRET&envDescription=Supabase%20URL%2C%20Publishable%20Key%2C%20and%20CRON_SECRET%20%28min%2016%20chars%29%20for%20HealthLedger%20Vault&project-name=healthledger-vault&repository-name=healthledger-vault)

---

## Table of Contents

1. [High-Level Objectives](#high-level-objectives)
2. [What HealthLedger Vault Gives You](#what-healthledger-vault-gives-you)
3. [Quick Start — Install & Provisioning](#quick-start--install--provisioning)
   - [Option 1: Windows `.exe` Desktop Installer (Recommended for Windows)](#option-1-windows-exe-desktop-installer-recommended-for-windows)
   - [Option 2: Turnkey Setup CLI Wizard (Mac / Linux / Self-Hosting)](#option-2-turnkey-setup-cli-wizard-mac--linux--self-hosting)
   - [Option 3: One-Click Deploy to Vercel](#option-3-one-click-deploy-to-vercel)
   - [Option 4: Manual Setup](#option-4-manual-setup)
4. [Configuration Reference](#configuration-reference)
   - [Environment Variables](#environment-variables)
   - [Supabase Auth & Redirect URLs](#supabase-auth--redirect-urls)
   - [Optional: Local AI (Ollama) Setup](#optional-local-ai-ollama-setup)
   - [Optional: iOS Shortcuts (Encrypted Inbox & Apple HealthKit)](#optional-ios-shortcuts-encrypted-inbox--apple-healthkit)
   - [Optional: SMART on FHIR R4 Portals](#optional-smart-on-fhir-r4-portals)
5. [Architecture & Security Model](#architecture--security-model)
6. [Development Scripts & Testing](#development-scripts--testing)
7. [Terms of Use](#terms-of-use)

---

## High-Level Objectives

Healthcare records, Explanation of Benefits (EOBs), provider bills, and HSA/FSA receipts are scattered across carrier portals, clinic PDFs, spreadsheets, and camera rolls. Most cloud aggregators monetize your health data or expose it in plaintext on vendor servers.

HealthLedger Vault is designed around five objectives:

1. **Zero-Knowledge Privacy by Default** — All PHI (documents, extracted text, line items, provider/member names, health metrics, and AI insights) is encrypted client-side with AES-256-GCM before leaving your browser. Only non-sensitive financial totals, dates, and tax-year metadata are indexed in Postgres for fast aggregation.
2. **Audit-Ready HSA/FSA Bookkeeping** — Automatically track out-of-pocket medical expenses, deductibles, payments, HSA/FSA distributions, and IRS substantiation readiness—ready to export as a single IRS audit ZIP bundle.
3. **Zero Cloud AI Exposure** — Extract data from scanned PDFs and receipts right in the browser (`pdfjs-dist` + `tesseract.js`) and optionally connect directly to your own local **Ollama** instance over localhost or Tailscale—never sending medical PDFs to third-party cloud LLM APIs.
4. **Actionable Coverage & Health Analytics** — Model next year's ACA or employer health plans (HDHP + HSA vs. PPO/HMO) against your actual historical claims, alongside longitudinal vitals, lab panels, workouts, and FHIR clinical summaries.
5. **No Vendor Lock-In** — Export and verify full ciphertext backups (`.hlvault.zip`) at any time, store them in OneDrive/iCloud/Google Drive, and restore into any Supabase account with your Recovery Key.

---

## What HealthLedger Vault Gives You

| Area | Route | Key Capabilities |
| :--- | :--- | :--- |
| **Vault Overview** | [`/`](src/app/page.tsx) | Year-over-year spending metrics, HSA substantiation status, household switcher, and quick navigation. |
| **Encounters & Expenses** | [`/encounters`](src/app/encounters/page.tsx) | Full ledger of medical visits, billed vs. allowed vs. patient responsibility, deductible/OOP progress, and attachments. |
| **Payments** | [`/payments`](src/app/payments/page.tsx) | Payment tracking across HSA, FSA, credit card, and bank accounts linked to encounters. |
| **HSA & IRS Audit Export** | [`/hsa`](src/app/hsa/page.tsx) | HSA/FSA distribution matching, substantiation checklist, and one-click IRS Audit ZIP package generator. |
| **Documents Vault** | [`/documents`](src/app/documents/page.tsx) | Encrypted file storage in private Supabase Storage (`phi-vault`), sandboxed in-browser PDF/text/image viewer. |
| **Import Files** | [`/import`](src/app/import/page.tsx) | Unified drag-and-drop & multi-file upload that auto-detects PDFs, bill photos (`PNG`/`JPG`/`HEIC`), carrier CSVs (Premera, Regence, UHC, Aetna, Cigna, or custom mappings), and `.xlsx` workbooks; routes documents to the encrypted processing queue (`/inbox` redirects here). |
| **Plan Simulator** | [`/simulator`](src/app/simulator/page.tsx) | Upload plan benefit summaries (SBC PDFs) and premium statements to auto-extract plan designs and compare premiums, deductibles, coinsurance, OOP max, employer HSA seed, and tax savings against real historical claims. |
| **Longitudinal Health** | [`/health`](src/app/health/page.tsx) | Track vitals, labs, and Apple HealthKit workouts with encrypted payloads, trend charts, and local AI wellness insights. |
| **Connected Portals** | [`/portals`](src/app/portals/page.tsx) | Connect optional SMART on FHIR R4 portals (Premera, Regence, Epic MyChart) via OAuth 2.0 + PKCE, preset-aware registration guides, and an SSRF-hardened FHIR proxy. |
| **Backup & Restore** | [`/backup`](src/app/backup/page.tsx) | Generate, verify, and restore encrypted `.hlvault.zip` archives (with cross-account DEK re-wrapping support). |
| **Vault & AI Settings** | [`/settings`](src/app/settings/page.tsx) | 3-theme Appearance switcher (`Swiss Clinical Stone`, `Pacific Spruce Dark`, `Editorial Ink`), Passkey / Face ID unlock (`WebAuthn PRF` on `localhost`), 24-word Recovery Key, auto-lock timeout, Inbox API token rotation, and guided Local AI (Ollama) presets & optional desktop installer. |

---

## Quick Start — Install & Provisioning

### Prerequisites

- **Node.js 20+** and **npm** (on Windows PowerShell, use `npm.cmd` if execution policy blocks `npm.ps1`)
- A **Supabase** account (free tier works; `vercel.json` includes a keepalive schedule every 3 days to prevent auto-pausing)
- A **Vercel** account (for cloud deployment; optional for local-only use)

---

### Option 1: Windows `.exe` Desktop Installer (Recommended for Windows)

If you want a traditional desktop app you can install, pin to the Windows **Start Menu** and **Taskbar**, and auto-update when new GitHub releases ship:

1. Download **`HealthLedger-Vault-Setup-<version>.exe`** from [GitHub Releases](https://github.com/AssiduousPanda/HealthLedger/releases) (or build it locally from source with `npm run desktop:build`).
2. Run the installer. *(Note: Because the `.exe` is unsigned unless you add a Windows code-signing certificate, Windows SmartScreen may show a one-time prompt — click **More info** -> **Run anyway**.)*
3. Launch **HealthLedger Vault** from the Start Menu or Desktop shortcut.
4. On first launch, the built-in **GUI Setup Wizard** walks you through connecting your backend with zero terminal commands:
   - **Auto-Provision Supabase:** Paste a Supabase Personal Access Token (`sbp_...`) to select an existing project or create a new one, apply database migrations (`0001` + `0002`), and fetch your keys automatically.
   - **Optional Vercel Sync:** Optionally sync environment variables to a Vercel companion deployment for web/mobile access.
   - **Auto-Updates:** Checks GitHub Releases automatically and prompts to restart and install updates. *(If your repository is private, paste a read-only GitHub Personal Access Token in the Setup Wizard's Auto-Update field so the desktop updater can download private release assets.)*

Your local app secrets are encrypted on disk using Windows DPAPI (`safeStorage`).

---

### Option 2: Turnkey Setup CLI Wizard (Mac / Linux / Self-Hosting)

The repository includes an interactive bootstrap CLI (`npm run setup`) that configures both **Supabase** and **Vercel** cleanly in sequence:

```bash
# 1. Clone the repository
git clone https://github.com/AssiduousPanda/HealthLedger.git
cd HealthLedger

# 2. Install dependencies
npm install

# 3. Run the interactive backend provisioner
# (links/creates Supabase project, pushes SQL migrations, generates CRON_SECRET,
#  writes .env.local, links Vercel, and pushes env vars to Vercel)
npm run setup
```

> **Windows PowerShell note:** If PowerShell reports an execution-policy error on `npm` or `npx`, run `npm.cmd install`, `npm.cmd run setup`, and `npm.cmd run dev`.

What `npm run setup` provisions for you:

1. **Supabase Project & Schema**
   - Links an existing Supabase project (`npx supabase link --project-ref <ref>`) or creates a new one (`npx supabase projects create`).
   - Pushes `supabase/migrations/0001_phase1_schema.sql` and `supabase/migrations/0002_harden_rpc_anon_revoke.sql` (`npm run db:push`), creating all tables, Row-Level Security (RLS) policies, views, `phi-vault` storage bucket + policies, and hardened `SECURITY DEFINER` RPC permissions.
   - Fetches or records your Supabase URL, publishable key, and optional service-role key.
2. **Local Secrets & `.env.local`**
   - Generates a cryptographically random `CRON_SECRET` (43 chars) if missing and writes a git-ignored `.env.local` without printing secret values to stdout.
3. **Vercel Linking & Environment Sync**
   - Checks `vercel whoami`, links your repo (`vercel link`), and pushes your environment variables to `production`, `preview`, and `development` environments.
   - `vercel.json` automatically registers the `supabase-keepalive` schedule (`0 8 */3 * *` -> `GET /api/health/keepalive`).

Verify your configuration anytime without modifying files:

```bash
npm run setup:check
```

Then start the app locally:

```bash
npm run dev
```

Open `http://localhost:3000`, create your account on `/login`, complete vault onboarding on `/onboarding` (choose a strong Vault Passphrase and store your **24-word Diceware Recovery Key** offline), and you are ready to go.

---

### Option 3: One-Click Deploy to Vercel

If you want to deploy straight to Vercel first:

1. Create a Supabase project in the [Supabase Dashboard](https://supabase.com/dashboard).
2. Click the **Deploy with Vercel** button at the top of this README and provide:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`
   - `CRON_SECRET` (any random string of 16+ characters)
3. Provision the Supabase database schema using **either**:
   - **CLI (recommended):**
     ```bash
     git clone <your-new-repo-url>
     cd <your-repo>
     npx supabase link --project-ref <your-project-ref>
     npm run db:push
     ```
   - **Supabase SQL Editor:** Run the contents of [`supabase/migrations/0001_phase1_schema.sql`](supabase/migrations/0001_phase1_schema.sql) followed by [`supabase/migrations/0002_harden_rpc_anon_revoke.sql`](supabase/migrations/0002_harden_rpc_anon_revoke.sql).
4. *(Optional)* To use iOS Shortcut Inbox / HealthKit ingestion on your deployed app, add `SUPABASE_SERVICE_ROLE_KEY` in Vercel Project Settings -> Environment Variables and redeploy.
5. Add your production Vercel URL (`https://<your-app>.vercel.app/**`) to Supabase **Authentication -> URL Configuration -> Redirect URLs**.

---

### Option 4: Manual Setup

1. Copy `.env.example` to `.env.local`:
   ```bash
   cp .env.example .env.local
   ```
2. Fill in `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, and a 16+ char `CRON_SECRET` (plus optional `SUPABASE_SERVICE_ROLE_KEY`).
3. Apply [`supabase/migrations/0001_phase1_schema.sql`](supabase/migrations/0001_phase1_schema.sql) and [`supabase/migrations/0002_harden_rpc_anon_revoke.sql`](supabase/migrations/0002_harden_rpc_anon_revoke.sql) via `npm run db:push` or the Supabase SQL Editor.
4. Run `npm run setup:check` and then `npm run dev`.

---

## Configuration Reference

### Environment Variables

| Variable | Required | Where Used | Purpose |
| :--- | :---: | :--- | :--- |
| `NEXT_PUBLIC_SUPABASE_URL` | **Yes** | Browser + Server | Your Supabase project URL (`https://<ref>.supabase.co`). |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | **Yes** | Browser + Server | Supabase publishable key (`sb_publishable_...`) or legacy `NEXT_PUBLIC_SUPABASE_ANON_KEY`. |
| `CRON_SECRET` | **Yes** | Vercel Server (`/api/health/keepalive`) | Bearer secret (>= 16 chars) authenticating the Vercel keepalive cron against Supabase. |
| `SUPABASE_SERVICE_ROLE_KEY` | Optional | Vercel Server (`/api/inbox/upload`, `/api/inbox/healthkit`) | Server-only key used exclusively to look up hashed Inbox API tokens and wrap RSA-encrypted inbox payloads for unauthenticated iOS Shortcuts. |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | Optional | Browser + Server | Legacy fallback if your Supabase project uses an `anon` JWT instead of a `sb_publishable_` key. |

---

### Supabase Auth & Redirect URLs

In your Supabase Dashboard under **Authentication -> Providers** and **URL Configuration**:

- Ensure **Email** provider is enabled (`supabase/config.toml` reflects this for CLI-managed projects).
- Set **Site URL** to your primary origin (`http://localhost:3000` for local dev, or `https://your-app.vercel.app` in production).
- Add both `http://localhost:3000/**` and `https://your-app.vercel.app/**` to **Additional Redirect URLs**.

---

### Optional: Local AI (Ollama) Setup

HealthLedger runs OCR in your browser (`pdfjs-dist` + `tesseract.js`) and sends extracted text directly from your browser or desktop app to your own local **Ollama** server—never proxied through Vercel or Supabase.

- **Guided Presets & Model Picker (`Settings` -> `Local AI`):** Choose a preset (`No Local AI (Browser OCR Only)`, `Balanced 4 GB VRAM`, or `Vision + Text`) or pick recommended text/vision models from plain-English dropdowns with download size & disk-space estimates.
- **Desktop Auto-Install & CORS:** In the Windows desktop app (`http://localhost:<port>`), Settings checks for an existing Ollama install and available disk space, automatically injects `localhost` Ollama CORS headers, and offers an optional one-click Windows install + model pull (or a persistent opt-out).
- **Web / Manual CLI Use:** If using `ollama serve` outside the Windows desktop app with the Vercel web app, set `OLLAMA_ORIGINS`:
  ```bash
  OLLAMA_ORIGINS="http://localhost:3000,https://healthledger-vault.vercel.app" ollama serve
  ```
  Then open **Settings (`/settings`)**, verify `http://localhost:11434` (or your HTTPS Tailscale Serve URL), and click **Test Ollama connection**.

---

### Optional: iOS Shortcuts (Encrypted Inbox & Apple HealthKit)

You can push receipts, EOBs, and Apple Health data into your vault from an iPhone without unlocking your vault on mobile:

1. Ensure `SUPABASE_SERVICE_ROLE_KEY` is configured in `.env.local` / Vercel.
2. Open **Settings (`/settings`)** -> **Inbox API Token** and generate a token (only its SHA-256 hash is stored in Postgres; your iOS file/vitals payloads are encrypted with your household's **RSA-OAEP** public key on ingestion).
3. Configure your iOS Shortcut:
   - **Document / Receipt Capture:** `POST https://your-app.vercel.app/api/inbox/upload`
     - Header: `Authorization: Bearer <your-inbox-token>`
     - Body: `multipart/form-data` (`file`, optional `note`, optional `source=ios_shortcut`) or raw binary with `Content-Type` and `X-Filename` (up to 4 MB; larger files can be uploaded directly when signed into the PWA).
   - **Apple HealthKit Vitals / Workouts:** `POST https://your-app.vercel.app/api/inbox/healthkit`
     - Header: `Authorization: Bearer <your-inbox-token>`
     - Body: JSON `{ "metrics": [ { "recorded_date": "YYYY-MM-DD", "source": "apple_health_vitals" | "apple_health_workout", "category": "...", ... } ] }` (1-500 metrics per batch, max 512 KB).

---

### Optional: SMART on FHIR R4 Portals

To connect a patient portal such as Epic MyChart:

1. Open **Connected Portals (`/portals`)**.
2. Enter your provider's FHIR R4 base URL and OAuth Client ID (public PKCE app).
3. Register `<your-app-origin>/portals/callback` as the OAuth Redirect URI in your SMART app registration.
4. Note: `/api/fhir/proxy` enforces HTTPS, blocks private/loopback/link-local IP ranges (SSRF protection), and restricts calls to clinical FHIR resources (`/metadata`, `/.well-known/smart-configuration`, `Patient`, `Encounter`, `ExplanationOfBenefit`, `Observation`, `Condition`, `MedicationRequest`, `DiagnosticReport`).

---

## Architecture & Security Model

- **Zero-Knowledge Encryption Boundary:**
  - **Client-Encrypted (AES-256-GCM + AAD):** Provider names, patient names, clinical/line-item details, document blobs (`phi-vault` bucket), OCR text, health metrics, FHIR raw payloads, and AI insights. Server routes cannot decrypt existing vault data because your DEK is wrapped client-side via Argon2id (passphrase), 24-word Diceware Recovery Key, or WebAuthn PRF Passkey.
  - **Plaintext Indexes (for aggregation & RLS):** Non-identifying totals (`billed_amount`, `allowed_amount`, `patient_responsibility`, `hsa_eligible_amount`), `service_date`, `tax_year`, and foreign keys protected by household-scoped Postgres RLS policies.
- **Database & Storage Isolation:**
  - Migrations in [`supabase/migrations/0001_phase1_schema.sql`](supabase/migrations/0001_phase1_schema.sql) and [`supabase/migrations/0002_harden_rpc_anon_revoke.sql`](supabase/migrations/0002_harden_rpc_anon_revoke.sql) enforce strict household RLS on every table and private `phi-vault` Storage object, and revoke `anon` execute grants on all `SECURITY DEFINER` helpers and onboarding RPCs.
- **Transport & Browser Hardening:**
  - Per-request cryptographic nonce CSP (`src/proxy.ts`), timing-safe secret verification on `/api/health/keepalive`, rate limiting + payload caps on inbox endpoints, sandboxed iframe document previewing, and SSRF validation on FHIR proxy calls.

---

## Development Scripts & Testing

| Script | Description |
| :--- | :--- |
| `npm run setup` | Interactive setup wizard to provision Supabase, `.env.local`, and Vercel env vars. |
| `npm run setup:check` | Non-interactive preflight check of Node version, migrations, CLIs, and `.env.local` keys (never prints secrets). |
| `npm run db:push` | Push SQL migrations (`supabase/migrations/*`) to the linked Supabase project. |
| `npm run dev` | Start the Next.js development server on `http://localhost:3000`. |
| `npm run verify` | Run TypeScript typecheck (`tsc --noEmit`), ESLint (`eslint`), and Vitest suite (`vitest run`). |
| `npm run test` | Run Vitest unit tests. |
| `npm run test:coverage` | Run Vitest with V8 coverage reporting. |
| `npm run build` | Build the production Next.js bundle (`next build`). Note: requires network access at build time to fetch Google Fonts (`Inter`, `Plus Jakarta Sans`). |

---

## Terms of Use

**Effective Date:** December 21, 2026

By using HealthLedger Vault, you agree to the following terms:

1. **Personal Record-Keeping Only ("As-Is")** — HealthLedger Vault is a personal healthcare financial ledger and record-keeping tool provided **"as is"** and **"as available,"** with no warranty of any kind, express or implied.
2. **Not Medical, Tax, or Legal Advice** — Nothing in this application constitutes medical, tax, accounting, or legal advice. All Health Savings Account (HSA) eligibility, reimbursement, and substantiation decisions are solely your responsibility. **IRS Publication 969** and a qualified tax professional are the authoritative sources.
3. **Authorized Connections Only** — You must only connect, import, or store health and financial records that belong to you, or to an individual for whom you are legally authorized to act.
4. **Revoking Access & Data Deletion** — You may revoke access to your patient portal (such as Epic MyChart) at any time directly inside MyChart's connected-apps settings. You may also disconnect portals, delete your records from inside the app, or request deletion of your stored data using the contact information below.
5. **Contact** — For questions, support, or data deletion requests, contact **`contact@healthledger-vault.example`** *(or open an issue at [AssiduousPanda/HealthLedger](https://github.com/AssiduousPanda/HealthLedger/issues))*.
