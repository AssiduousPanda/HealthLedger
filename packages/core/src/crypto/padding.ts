/**
 * Deterministic HLV2 padding, framing, and bounded post-GCM RFC 1950 zlib helpers.
 */

import { concatBytes, toArrayBuffer } from './bytes';

export type Hlv2Kind = 1 | 2 | 3 | 4 | 5 | 6;

export const HLV2_MAX_PAYLOAD_BYTES = 67_108_864; // 64 MiB
export const HLV2_RATIO_FLOOR_BYTES = 1_048_576; // 1 MiB
export const HLV2_MAX_COMPRESSION_RATIO = 50;

export function paddedFrameLength(unpaddedBytes: number, kind: Hlv2Kind): number {
  if (
    !Number.isInteger(unpaddedBytes) ||
    unpaddedBytes < 0 ||
    unpaddedBytes > HLV2_MAX_PAYLOAD_BYTES
  ) {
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

export function framePlaintext(payload: Uint8Array, kind: Hlv2Kind): Uint8Array<ArrayBuffer> {
  const paddedLen = paddedFrameLength(payload.byteLength, kind);
  const frame = new Uint8Array(new ArrayBuffer(paddedLen));
  const view = new DataView(frame.buffer);
  view.setUint32(0, payload.byteLength, false);
  frame.set(payload, 4);
  return frame;
}

export function unframePlaintext(frame: Uint8Array, kind: Hlv2Kind): Uint8Array<ArrayBuffer> {
  if (frame.byteLength < 4) {
    throw new Error('HLV2 plaintext frame truncated (< 4 bytes)');
  }
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  const unpaddedLen = view.getUint32(0, false);
  const expectedPaddedLen = paddedFrameLength(unpaddedLen, kind);
  if (frame.byteLength !== expectedPaddedLen) {
    throw new Error(
      `HLV2 frame length mismatch: got ${frame.byteLength}, expected ${expectedPaddedLen} for U=${unpaddedLen}`,
    );
  }
  for (let i = 4 + unpaddedLen; i < frame.byteLength; i++) {
    if (frame[i] !== 0) {
      throw new Error(`HLV2 non-zero padding byte at offset ${i}`);
    }
  }
  return toArrayBuffer(frame.subarray(4, 4 + unpaddedLen));
}

export async function compressZlib(payload: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  const writePromise = writer.write(toArrayBuffer(payload)).then(() => writer.close());
  const reader = cs.readable.getReader();
  const chunks: Uint8Array[] = [];
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writePromise;
  return concatBytes(...chunks);
}

export async function decompressZlibBounded(
  compressed: Uint8Array,
  maxBytes: number = HLV2_MAX_PAYLOAD_BYTES,
): Promise<Uint8Array<ArrayBuffer>> {
  if (!Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > HLV2_MAX_PAYLOAD_BYTES) {
    throw new RangeError('Invalid maxBytes cap for zlib decompression');
  }
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const reader = ds.readable.getReader();
  const ratioCap = Math.max(compressed.byteLength, 1) * HLV2_MAX_COMPRESSION_RATIO;

  const chunks: Uint8Array[] = [];
  let totalOut = 0;

  // Pump input without deadlocking when output stream is large; swallow rejection if aborted early
  const writePromise = writer.write(toArrayBuffer(compressed)).then(
    () => writer.close(),
    () => undefined,
  );

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      totalOut += value.byteLength;
      if (totalOut > maxBytes) {
        await reader.cancel('Decompressed payload exceeds 64 MiB limit');
        throw new Error(`HLV2 zlib output exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      if (totalOut > HLV2_RATIO_FLOOR_BYTES && totalOut > ratioCap) {
        await reader.cancel('Decompressed payload exceeds 50x compression ratio');
        throw new Error(
          `HLV2 zlib compression ratio exceeds ${HLV2_MAX_COMPRESSION_RATIO}x safety cap`,
        );
      }
      chunks.push(value);
    }
  } finally {
    await writePromise;
  }

  return concatBytes(...chunks);
}
