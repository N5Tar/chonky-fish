import { hash } from 'node:crypto'

/** Stable, domain separated digest. Raw native identifiers stay in the reader/host only. */
export function monitorEvidenceDigest(domain: string, ...parts: readonly string[]): string {
  return hash('sha256', JSON.stringify([domain, ...parts]), 'hex')
}
