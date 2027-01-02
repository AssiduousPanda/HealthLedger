/**
 * Crash-resumable ResolveVaultFork for Cloud-always-wins and Tier-0 local-branch modes (`M1`).
 * Quarantines losing commands/, heads/, AND checkpoints/ with seq > forkAncestorSeq.
 */

import { utf8ToBytes } from '../crypto/bytes';
import type { ForkResolutionIntentV2, ForkResolutionPhase } from '../storage/vaultFs';
import {
  parseCheckpointFilename,
  parseCommandFilename,
  type VaultEngine,
} from './commandEngine';

export interface CloudForkSnapshot {
  files: Map<string, Uint8Array>;
  latestSeq: number;
  latestCommandHash: string;
}

export interface ResolveVaultForkOptions {
  mode: 'cloud_wins' | 'local_branch';
  forkAncestorSeq: number;
  winningDeviceId?: string;
  winningLatestSeq: number;
  winningLatestCommandHash: string;
  cloudSnapshot?: CloudForkSnapshot;
  nowIso?: string;
  /** Fault-injection hook invoked after each durable phase completes. */
  onPhase?: (phase: ForkResolutionPhase) => void;
}

function buildQuarantineFolder(iso: string): string {
  return `quarantine/${iso.replaceAll(':', '-').replaceAll('.', '-')}`;
}

export async function collectDivergentPaths(
  engine: VaultEngine,
  forkAncestorSeq: number,
  winningDeviceId?: string,
  keepPaths: Set<string> = new Set(),
): Promise<string[]> {
  const all = await engine.storage.listFiles();
  const out: string[] = [];
  for (const rel of all) {
    if (rel.startsWith('quarantine/') || keepPaths.has(rel)) continue;
    const cmd = parseCommandFilename(rel);
    if (cmd && cmd.seq > forkAncestorSeq) {
      if (!winningDeviceId || cmd.deviceId !== winningDeviceId) out.push(rel);
      continue;
    }
    const chk = parseCheckpointFilename(rel);
    if (chk && chk.seq > forkAncestorSeq) {
      out.push(rel);
      continue;
    }
    const headMatch = rel.match(/^heads\/head-([^/]+)-(\d+)-[0-9a-f-]+\.json$/i);
    if (headMatch) {
      const headDev = headMatch[1];
      const headSeq = Number(headMatch[2]);
      if (headSeq > forkAncestorSeq && (!winningDeviceId || headDev !== winningDeviceId)) {
        out.push(rel);
      }
    }
  }
  return out.sort();
}

export async function resolveVaultFork(
  engine: VaultEngine,
  opts: ResolveVaultForkOptions,
): Promise<{ quarantineFolder: string; quarantinedCount: number; resolutionSeq: number }> {
  const startedAt = opts.nowIso ?? new Date().toISOString();
  const quarantineFolder = buildQuarantineFolder(startedAt);
  const keepPaths = new Set<string>(opts.cloudSnapshot ? [...opts.cloudSnapshot.files.keys()] : []);
  const quarantinePaths = await collectDivergentPaths(
    engine,
    opts.forkAncestorSeq,
    opts.mode === 'local_branch' ? opts.winningDeviceId : undefined,
    keepPaths,
  );

  // Snapshot readable summary of quarantined local commands before moving them
  const summaryEntries: Array<Record<string, unknown>> = [];
  if (engine.forkInfo) {
    for (const branch of engine.forkInfo.branches) {
      if (opts.mode === 'local_branch' && branch.deviceId === opts.winningDeviceId) continue;
      for (const cmd of branch.commands) {
        summaryEntries.push({
          deviceId: cmd.deviceId,
          seq: cmd.seq,
          commandId: cmd.commandId,
          commandType: cmd.payload.commandType,
          createdAt: cmd.payload.createdAt,
          domainSummary: cmd.payload.domainSummary ?? null,
          writeSet: cmd.payload.writeSet,
        });
      }
    }
  } else if (opts.mode === 'cloud_wins') {
    for (const cmd of engine.commandLog) {
      if (cmd.seq <= opts.forkAncestorSeq) continue;
      summaryEntries.push({
        deviceId: cmd.deviceId,
        seq: cmd.seq,
        commandId: cmd.commandId,
        commandType: cmd.payload.commandType,
        createdAt: cmd.payload.createdAt,
        domainSummary: cmd.payload.domainSummary ?? null,
        writeSet: cmd.payload.writeSet,
      });
    }
  }
  if (summaryEntries.length > 0) {
    await engine.storage.writeFileAtomic(
      `${quarantineFolder}/quarantined_commands.json`,
      utf8ToBytes(JSON.stringify({ forkAncestorSeq: opts.forkAncestorSeq, commands: summaryEntries }, null, 2)),
    );
  }

  // Phase 1: Persist durable intent marker in external trust store BEFORE moving any files
  const intent: ForkResolutionIntentV2 = {
    format: 'HLV2-FORK-INTENT',
    version: 2,
    householdId: engine.householdId,
    mode: opts.mode,
    forkAncestorSeq: opts.forkAncestorSeq,
    winningLatestSeq: opts.winningLatestSeq,
    winningLatestCommandHash: opts.winningLatestCommandHash,
    quarantineFolder,
    quarantinePaths,
    resolutionCommandId: crypto.randomUUID().toLowerCase(),
    phase: 'intent_written',
    startedAt,
  };
  await engine.trustStore.writeForkIntent(intent);
  opts.onPhase?.('intent_written');

  // If Cloud snapshot supplied, materialize winning Cloud files into VaultDirectory
  if (opts.mode === 'cloud_wins' && opts.cloudSnapshot) {
    // Move all local divergent files first so they don't collide with incoming Cloud paths
    for (const rel of quarantinePaths) {
      await engine.storage.moveFile(rel, `${quarantineFolder}/${rel}`);
    }
    for (const [rel, bytes] of opts.cloudSnapshot.files.entries()) {
      if (rel === 'keys/keyring.json' || rel === 'keys/desktop_secrets.enc') continue;
      await engine.storage.writeFileAtomic(rel, bytes);
    }
  }

  return executeForkResolutionFromIntent(engine, intent, opts.onPhase);
}

export async function resumePendingForkResolution(
  intent: ForkResolutionIntentV2,
  engine: VaultEngine,
  onPhase?: (phase: ForkResolutionPhase) => void,
): Promise<{ quarantineFolder: string; quarantinedCount: number; resolutionSeq: number }> {
  return executeForkResolutionFromIntent(engine, intent, onPhase);
}

async function executeForkResolutionFromIntent(
  engine: VaultEngine,
  intent: ForkResolutionIntentV2,
  onPhase?: (phase: ForkResolutionPhase) => void,
): Promise<{ quarantineFolder: string; quarantinedCount: number; resolutionSeq: number }> {
  // Phase 2: Idempotently move every losing command, head, and checkpoint into quarantine
  if (intent.phase === 'intent_written') {
    for (const rel of intent.quarantinePaths) {
      await engine.storage.moveFile(rel, `${intent.quarantineFolder}/${rel}`);
    }
    intent = { ...intent, phase: 'files_quarantined' };
    await engine.trustStore.writeForkIntent(intent);
    onPhase?.('files_quarantined');
  }

  // Phase 3: Rebuild SQLite cleanly from winning branch (ignore stale lower trust_state during rebuild)
  if (intent.phase === 'files_quarantined') {
    await engine.hydrateFromStorage(null);
    intent = { ...intent, phase: 'sqlite_rebuilt' };
    await engine.trustStore.writeForkIntent(intent);
    onPhase?.('sqlite_rebuilt');
  } else {
    // Re-hydrating after crash past sqlite_rebuilt
    await engine.hydrateFromStorage(null);
  }

  // Phase 4: Append RecordForkResolution exactly once at winningLatestSeq + 1 (idempotent by commandId)
  const alreadyCommitted = engine.commandLog.some(
    (c) => c.commandId === intent.resolutionCommandId,
  );
  if (!alreadyCommitted) {
    engine.status = 'writable';
    await engine.commitCommand({
      commandId: intent.resolutionCommandId,
      commandType: 'RecordForkResolution',
      domainSummary: {
        mode: intent.mode,
        forkAncestorSeq: intent.forkAncestorSeq,
        winningLatestSeq: intent.winningLatestSeq,
        quarantineFolder: intent.quarantineFolder,
        quarantinedCount: intent.quarantinePaths.length,
      },
      writeSet: [
        {
          op: 'update',
          table: 'household_config',
          pk: { household_id: engine.householdId },
          after: {
            last_command_seq: intent.winningLatestSeq + 1,
            updated_at: new Date().toISOString(),
          },
        },
      ],
    });
  }
  intent = { ...intent, phase: 'resolution_appended' };
  await engine.trustStore.writeForkIntent(intent);
  onPhase?.('resolution_appended');

  // Clear durable intent marker and verify vault is writable
  await engine.trustStore.clearForkIntent(engine.householdId);
  engine.forkInfo = null;
  engine.waitingInfo = null;
  engine.status = 'writable';

  return {
    quarantineFolder: intent.quarantineFolder,
    quarantinedCount: intent.quarantinePaths.length,
    resolutionSeq: engine.currentSeq,
  };
}
