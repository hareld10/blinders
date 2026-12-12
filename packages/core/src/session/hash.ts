/**
 * Small synchronous 64-bit string hash (two cross-mixed 32-bit lanes, cyrb53-style). Not cryptographic:
 * it only has to give the same key for the same region text across snapshots and rarely collide.
 */
export function hashText(text: string): string {
  let h1 = 0xdeadbeef ^ text.length;
  let h2 = 0x41c6ce57 ^ text.length;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/** Ledger key of a region: hash of its full hidden text plus its length. */
export function regionKey(text: string): string {
  return `r1:${hashText(text)}:${text.length}`;
}

/**
 * Ledger key of a region the mask gave a HiddenRegion.budgetKey (regions cut from one piece of
 * content share it). Hashed, so a key derived from page text never sits in a stored ledger, and
 * namespaced apart from regionKey.
 */
export function budgetLedgerKey(budgetKey: string): string {
  return `b1:${hashText(budgetKey)}:${budgetKey.length}`;
}

/** Ledger key of a hidden region: its budgetKey when the mask set a usable one, else a hash of its text. */
export function ledgerKeyOf(hidden: { text: string; budgetKey?: unknown }): string {
  const k = hidden.budgetKey;
  return typeof k === "string" && k.length > 0 ? budgetLedgerKey(k) : regionKey(hidden.text);
}
