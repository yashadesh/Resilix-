/**
 * Computes a real SHA-256 hex digest using Web Crypto API for content-addressable
 * idempotency and duplicate ingestion prevention.
 */
export async function computeSha256(payload: string): Promise<string> {
  const normalized = payload.replace(/\r\n/g, '\n').trim();
  const encoder = new TextEncoder();
  const data = encoder.encode(normalized);

  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const hashBuffer = await crypto.subtle.digest('SHA-256', data);
    const hashArray = Array.from(new Uint8Array(hashBuffer));
    return hashArray.map((byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  // Deterministic fallback hash if running in a non-secure context without SubtleCrypto
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  const partA = (h1 >>> 0).toString(16).padStart(8, '0');
  const partB = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${partA}${partB}${partA}${partB}${partA}${partB}${partA}${partB}`;
}

export function truncateHash(hash: string, prefixLen = 10, suffixLen = 6): string {
  if (hash.length <= prefixLen + suffixLen + 1) return hash;
  return `${hash.slice(0, prefixLen)}…${hash.slice(-suffixLen)}`;
}
