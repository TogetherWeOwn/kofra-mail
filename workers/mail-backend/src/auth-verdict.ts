import { rustAuthVerdict } from './rust-contract.ts';

export const AUTH_VERDICT = /^[a-z]{1,16}$/;
export const INTERNAL_VERDICT = 'internal';

export function authVerdict(results: string | null, from: string, singleFrom = true): string {
  const rust = rustAuthVerdict(results, from, singleFrom);
  if (rust !== undefined) return rust;
  if (!results) return 'none';
  const dmarc = /(?:^|;)\s*dmarc=([a-z]+)([^;]*)/i.exec(results);
  if (!dmarc) return 'none';
  const result = dmarc[1].toLowerCase();
  if (!AUTH_VERDICT.test(result) || result === INTERNAL_VERDICT) return 'none';
  if (result !== 'pass') return result;
  const headerFrom = /(?:^|\s)header\.from=([^\s;()]+)/i.exec(dmarc[2])?.[1].toLowerCase();
  const address = from.trim();
  if (!singleFrom || !headerFrom || !address || /[,\s]/.test(address)) return 'unaligned';
  const domain = address.slice(address.lastIndexOf('@') + 1).toLowerCase();
  return domain === headerFrom ? 'pass' : 'unaligned';
}
