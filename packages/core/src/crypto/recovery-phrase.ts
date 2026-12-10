// compass: interocitor.trust.recovery

import { generateMnemonic, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";

/** Generate a 24-word English BIP-39 recovery phrase with 256 bits of randomness. */
export function generateRecoveryPhrase(): string {
  return generateMnemonic(wordlist, 256);
}

/** Check a 24-word recovery phrase's encoding and checksum. Its source determines randomness. */
export function validateRecoveryPhrase(phrase: string): boolean {
  const normalized = phrase.normalize("NFKD").trim().replaceAll(/\s+/g, " ");
  return normalized.split(" ").length === 24 && validateMnemonic(normalized, wordlist);
}
