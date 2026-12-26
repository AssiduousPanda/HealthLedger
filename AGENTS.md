# HealthLedger Vault — Project Context (`AGENTS.md`)

> Keep this file secret-free: never store passwords, API tokens, `CRON_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`, or `.env.local` values here.

## 1. Project Overview & Current Status
- **App:** HealthLedger Vault — zero-knowledge healthcare financial ledger, longitudinal health record, insurance plan simulator, and local-AI document processor (`Next.js 16.5.1` + `Supabase` + `Vercel` + Windows `Electron 45` `.exe` desktop app).
- **Spec Progress:** Phases 1, 1.5, 2, 3, 4, and 5 of `SPEC.md` (v4.1) are implemented and verified (5-Stage Spatial PDF Normalizer, 5-Way Document Router, Header-Bound EOB/Receipt/Statement/Premium/Save-It Parsers, Control-Total & Constraint Solver, Subset-Sum & Claim-Lineage `00 -> 01` Reconciler, and `AUTO-COPAY:<claim_id>` Grade B -> Grade A lifecycle).
- **Current Release:** `v0.1.20` (`package.json` version `0.1.20`).

### App Routes
- `/` — Vault Overview (household metrics, YoY spending, HSA substantiation status; no duplicate import CTA)
- `/encounters` — Medical encounters, billed vs. allowed vs. patient responsibility, attached PDF/artifact preview (`<DocumentPreview>`) & inline attachment uploader
- `/payments` — Payments across HSA, FSA, cards, and bank accounts
- `/hsa` — HSA/FSA distribution matching, substantiation checklist, and IRS Audit ZIP export
- `/analytics` — Interactive Spend Analytics (`recharts`: Cumulative YTD vs. deductible/OOP max, Spend by Month & Year × Category, Top Providers, Billed-to-OOP breakdown, Service vs. Payment Date lens, and click-to-drill-down records)
- `/documents` — Encrypted `phi-vault` document vault + canvas `<DocumentPreview>` viewer (`pdfjs-dist`, required for Electron)
- `/import` — Unified **Import Files** page (auto-detects PDFs, photos, plan benefit docs/SBCs, CSV, `.xlsx`; batch `Scan Queue` with live OCR/AI status pills & persistent per-item drafts; `/inbox` redirects here)
- `/simulator` — **Medical Plans** (2 tabs: **Plan Comparison** defaulting to last 4 plan years with editorial cards, `<DocumentPreview>`, and side-by-side table; **Cost Modeler** replaying **Last year**, **Worst year**, **Best year**, or **Selected year** history)
- `/health` — Longitudinal vitals, lab panels, Apple Health `export.zip`/`export.xml` history backfill & iOS Shortcut sync, local AI insights
- `/portals` — Optional SMART on FHIR R4 portals (PKCE OAuth + preset-aware setup instructions + SSRF-hardened `/api/fhir/proxy`)
- `/backup` — Encrypted `.hlvault.zip` export, verification, and restore
- `/settings` — Appearance (3 themes), Passkey / Windows Hello (`WebAuthn PRF`), 24-word Recovery Key, auto-lock, Inbox token rotation, and guided Local AI (Ollama)

## 2. Live Infrastructure (Non-Secret References)
- **GitHub:** Public repository `AssiduousPanda/HealthLedger` (`main` branch). Pushing a `v*` tag triggers `.github/workflows/release-desktop.yml`, which builds and attaches `HealthLedger-Vault-Setup-<version>.exe`, `.blockmap`, and `latest.yml` to the GitHub Release.
- **Supabase:** Project `HealthLedger`, ref `ehonewkulvuotwwpzvmf`, URL `https://ehonewkulvuotwwpzvmf.supabase.co`, region `us-west-1`. Migrations `supabase/migrations/0001_phase1_schema.sql`, `supabase/migrations/0002_harden_rpc_anon_revoke.sql`, and `supabase/migrations/0003_refine_substantiation_grades.sql` are applied; `anon` execute permissions on `SECURITY DEFINER` RPCs are revoked.
- **Vercel:** Project `healthledger-vault`, live URL `https://healthledger-vault.vercel.app`, linked to `AssiduousPanda/HealthLedger` (`main`) with env vars configured for `production`, `preview`, and `development`, plus keepalive cron in `vercel.json`.

## 3. Windows & Electron 45 Engineering Conventions
- **Windows PowerShell 5.1:** Never chain commands with `&&` or `||`; use `;` and check `$LASTEXITCODE`. Invoke `npm.cmd` and `npx.cmd` rather than `.ps1` shims.
- **Electron 45 Next.js Standalone Server (`desktop/main.cjs`):**
  - Spawn `.next/standalone/server.js` using `utilityProcess.fork()` (not `ELECTRON_RUN_AS_NODE=1`, which causes Chromium/V8 init crashes).
  - Serve the Electron `BrowserWindow` at `http://localhost:<port>` (NOT `127.0.0.1`) so Windows Hello / `WebAuthn PRF` accepts `rp.id`.
  - Electron intercepts `localhost:11434` / `127.0.0.1:11434` requests to inject local Ollama CORS headers automatically.
  - Electron SMART on FHIR OAuth (`healthledger:open-portal-auth`) opens portal login in a child `BrowserWindow` using the canonical HTTPS redirect URI (`https://healthledger-vault.vercel.app/portals/callback`), intercepts the HTTPS callback redirect, closes the pop-up, and forwards `?code=&state=` to the local Electron server so `http://localhost` never needs to be registered in Epic.
- **Electron Packaging (`electron-builder.yml` & `package.json`):**
  - `extraResources` MUST explicitly include `.next/standalone/node_modules` -> `standalone/node_modules` with `filter: ['**/*']` (otherwise `electron-builder` strips nested `node_modules`).
  - `files` excludes duplicate Next.js / OCR (`tesseract.js`) / PDF (`pdfjs-dist`) / Excel (`read-excel-file`) / `@supabase` / `sharp` packages from `app.asar` because they are already in `resources/standalone/node_modules`, keeping the installer around ~132 MB.
  - `npm run desktop:build` runs `electron-builder --win nsis --publish never` so CI builds cleanly without `GH_TOKEN` before `softprops/action-gh-release@v2` uploads artifacts.
- **Private-Repo Desktop Updates:**
  - Users can always run a newer `HealthLedger-Vault-Setup-<version>.exe` in-place over an existing install without uninstalling (Setup config stays in `%APPDATA%\HealthLedger Vault`, vault data stays in Supabase).
  - In-app `File -> Check for Updates` against a private GitHub repo requires a read-only GitHub PAT (`Contents: Read-only` on `AssiduousPanda/HealthLedger`) saved in `File -> Setup Wizard`.

## 4. Product & UX Decisions
- **Terminology:** Never use `"Mothership"` or `"Mothership triage"` in UI or docs — say documents are `"queued for processing"`.
- **Import Files (`/import`):** Single entry point for ALL file uploads, including bills/EOBs, receipt photos, CSV, `.xlsx`, **and** plan benefit summaries (SBC PDFs) / premium statements (`src/lib/import/fileDetector.ts` + `src/components/import/PlanDocumentImportPanel.tsx`). (`/inbox` redirects to `/import`.) Pending queue items support one-click **Scan Queue** batch extraction with live `Queued` / `OCR running...` / `Scanning AI...` / `Scanned` / `Failed` status tracking and canvas `<DocumentPreview>`.
- **PDF Previewing (`src/components/documents/DocumentPreview.tsx`):** Always render PDFs via `pdfjs-dist` `<canvas>` (`page.render({ canvas, viewport })` for `pdfjs-dist` 6.5+), NOT `<iframe sandbox>`, which shows blank boxes inside Electron. Scanned PDFs are rendered to PNG via `renderPdfPageToPngBlob` before OCR/vision extraction.
- **Medical Plans (`/simulator`):** Focused strictly on viewing & modeling saved plans (`Plan Comparison` + `Cost Modeler` against `Last year`, `Worst year`, `Best year`, and `Selected year` via `computeHistoricalYearBaselines()`); all plan document uploads live in `/import`.
- **Overview (`/`):** Keep focused on financial & HSA KPIs — no duplicate "Import files or claims" CTA card on Overview.
- **Local AI (Ollama):** Guided presets (`No Local AI`, `Balanced 4 GB VRAM`, `Vision + Text`), plain-English model dropdowns with disk-space estimates (`src/lib/ai/settings.ts`), optional Windows `winget` install + model pull (`desktop/ollamaManager.cjs`), and persistent opt-out.
- **Carrier Support:** Carrier-agnostic CSV/PDF/FHIR support (tested for Premera, Regence, UHC, Aetna, Cigna, and custom mappings).
- **Themes (`src/lib/theme.ts`):** Three user-selectable themes persisted in `localStorage` (`hl_ui_theme`) and configured from **Settings**:
  1. `stone` — Swiss Clinical Stone
  2. `spruce` — Pacific Spruce Dark
  3. `editorial` — Editorial Ink

## 5. Verification & Next Focus Areas
- **Checks:** Run `npm.cmd run verify` (`tsc --noEmit`, `eslint`, and `vitest run`) and `npm.cmd run build` before shipping changes.
- **Next-Conversation Priorities:**
  1. Optional deeper layout & card refinement across Dashboard (`/`) and Encounters (`/encounters`) aligned with the 3-theme design language.
