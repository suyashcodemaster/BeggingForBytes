import { computeExpectedPartLength, type ClientPartInput } from './validation';
import type { R2ListedPart } from './r2';

export function checkParts(expected: ClientPartInput[], actual: R2ListedPart[], size: number) {
  const byNumber = new Map(actual.map((part) => [part.partNumber, part]));
  const missingParts: number[] = [];
  const badParts = [];
  let totalActualBytes = 0;
  for (const { partNumber, md5Hex } of expected) {
    const part = byNumber.get(partNumber);
    if (!part) {
      missingParts.push(partNumber);
      continue;
    }
    totalActualBytes += part.size;
    const expectedSize = computeExpectedPartLength(size, expected.length, partNumber);
    if (part.size !== expectedSize || part.etag !== md5Hex) {
      badParts.push({
        partNumber,
        expectedSize,
        actualSize: part.size,
        reason: part.size !== expectedSize ? 'SIZE_MISMATCH' : 'ETAG_MISMATCH',
      });
    }
    byNumber.delete(partNumber);
  }
  if (
    missingParts.length ||
    badParts.length ||
    byNumber.size ||
    totalActualBytes !== size ||
    actual.length !== expected.length
  ) {
    return {
      missingParts,
      badParts,
      unexpectedExtraParts: [...byNumber.keys()],
      totalActualBytes,
      totalExpectedBytes: size,
    };
  }
}
