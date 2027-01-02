/**
 * Worker-side M4 request handlers (`stage_blob`, `commit_chunked`).
 * Allows multi-blob ingestion (document + encrypted OCR token JSON) and
 * large batch spreadsheet / Apple Health imports to commit atomically in <=100-row chunks.
 */

import { HLV2_MAX_CHUNK_MUTATIONS, type VaultEngine } from '../engine/commandEngine';
import type { VaultWorkerRequest, VaultWorkerResponse } from './vaultWorkerProtocol';

export async function handleM4WorkerRequest(
  req: Extract<VaultWorkerRequest, { op: 'stage_blob' | 'commit_chunked' }>,
  engine: VaultEngine,
  emitChanged: (changedTables: string[]) => void,
): Promise<VaultWorkerResponse> {
  switch (req.op) {
    case 'stage_blob': {
      const meta = await engine.writeBlob(req.bytes, req.blobId);
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'stage_blob',
        blobId: meta.blobId,
        fileHmacHex: meta.fileHmacHex,
        byteSize: meta.byteSize,
        paddedByteSize: meta.paddedByteSize,
      };
    }

    case 'commit_chunked': {
      const batchId = req.batchId ?? `batch_${crypto.randomUUID().toLowerCase()}`;
      const recs = await engine.commitChunkedWriteSet({
        commandType: req.commandType,
        writeSet: req.writeSet,
        batchId,
        maxMutationsPerPart: Math.min(
          req.maxMutationsPerPart ?? HLV2_MAX_CHUNK_MUTATIONS,
          HLV2_MAX_CHUNK_MUTATIONS,
        ),
      });
      const changed = Array.from(new Set(req.writeSet.map((m) => m.table)));
      emitChanged(changed);
      const last = recs[recs.length - 1];
      return {
        kind: 'vault_res',
        id: req.id,
        ok: true,
        op: 'commit_chunked',
        partCount: recs.length,
        lastCommandId: last?.commandId ?? '',
        lastSeq: last?.seq ?? engine.currentSeq,
      };
    }
  }
}
