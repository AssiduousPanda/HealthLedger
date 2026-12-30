/**
 * Typed Web Worker RPC protocol for hosting VaultEngine off the UI thread (`M1`).
 */

import type { VaultEngineStatus } from '../engine/commandEngine';
import type { SubstantiationSummaryRow } from '../engine/domainCommands';
import type { RowMutation } from '../recovery/offlineVault';

export type VaultWorkerRequest =
  | { id: string; op: 'status' }
  | { id: string; op: 'lock' }
  | { id: string; op: 'get_substantiation' }
  | { id: string; op: 'commit'; commandType: string; writeSet: RowMutation[]; domainSummary?: Record<string, unknown> }
  | { id: string; op: 'undo'; commandId: string }
  | { id: string; op: 'checkpoint' }
  | { id: string; op: 'export_zip' };

export type VaultWorkerResponse =
  | { id: string; ok: true; op: 'status'; status: VaultEngineStatus; seq: number; householdId: string }
  | { id: string; ok: true; op: 'lock' }
  | { id: string; ok: true; op: 'get_substantiation'; rows: SubstantiationSummaryRow[] }
  | { id: string; ok: true; op: 'commit'; commandId: string; seq: number; envelopeSha256: string }
  | { id: string; ok: true; op: 'undo'; commandId: string; seq: number }
  | { id: string; ok: true; op: 'checkpoint'; path: string; seq: number }
  | { id: string; ok: true; op: 'export_zip'; zipBytes: Uint8Array }
  | { id: string; ok: false; error: string };
