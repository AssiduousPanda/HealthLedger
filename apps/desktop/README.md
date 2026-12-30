# HealthLedger Vault v2 — Thin Tauri v2 Desktop Host (`apps/desktop`)

Thin ~170 LOC Rust host providing atomic `VaultDirectory` I/O and isolated `%LOCALAPPDATA%\HealthLedgerTrust\` high-water mark storage (`trust_state.json`, `fork_resolution_intent.json`) with `"useHttpsScheme": true` (`https://tauri.localhost`) for Windows Hello `WebAuthn PRF` unlock.

## Install Rust & C++ Build Tools on Windows 11
Tauri v2 (`x86_64-pc-windows-msvc`) requires **Rust** plus the **Visual Studio 2022 C++ Build Tools** (`link.exe` and Windows SDK):
```powershell
winget install -e --id Rustlang.Rustup
winget install -e --id Microsoft.VisualStudio.2022.BuildTools --override "--wait --passive --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended"
```
Open a fresh PowerShell window, then verify:
```powershell
cd C:\Antigravity\HealthLedger
powershell -NoProfile -ExecutionPolicy Bypass -File .\apps\desktop\cargo-msvc.ps1 check
```
*(If a side-by-side Visual Studio 18/2026 Community install only has `lib\onecore\x64`, `cargo-msvc.ps1` automatically selects the VS installation that includes desktop `lib\x64\msvcrt.lib` — typically VS 2022 BuildTools. Optionally, adding **Desktop development with C++** to VS 18 Community in Visual Studio Installer makes bare `cargo check` work without the wrapper.)*
*(No Node/Next.js server is embedded — the desktop UI compiles purely to static Vite assets in `apps/desktop/dist/` in `M3`.)*
