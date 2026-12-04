import { BlockList, isIP } from 'node:net';
import { DeployError } from './deploy.mjs';

const families = [
  { type: 'A', code: 1, family: 'ipv4', version: 4, bits: 32 },
  { type: 'AAAA', code: 28, family: 'ipv6', version: 6, bits: 128 },
];

async function publicJson(url, accept, errorMessage) {
  try {
    const response = await fetch(url, {
      headers: { accept }, redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) return await response.json();
  } catch {
    // Keep resolver and provider payloads out of deployment logs.
  }
  throw new DeployError(errorMessage);
}

export async function verifyMailWebDns(hostname) {
  const answers = await Promise.all(families.map(async ({ type, code }) => {
    const query = new URLSearchParams({ name: hostname, type });
    const reply = await publicJson(`https://cloudflare-dns.com/dns-query?${query}`, 'application/dns-json',
      'Mail-web public DNS lookup failed');
    if (reply?.Status === 3) throw new DeployError('Mail-web hostname is missing from public DNS');
    if (reply?.Status !== 0 || reply.TC !== false ||
        (reply.Answer !== undefined && !Array.isArray(reply.Answer))) {
      throw new DeployError('Mail-web public DNS returned an invalid or unsuccessful answer');
    }
    return (reply.Answer ?? []).filter(record => record?.type === code).map(record => record.data);
  }));
  if (answers.every(addresses => addresses.length === 0)) {
    throw new DeployError('Mail-web public DNS has no A or AAAA records');
  }

  const ranges = await publicJson('https://api.cloudflare.com/client/v4/ips', 'application/json',
    'Cloudflare public IP ranges could not be fetched');
  if (ranges?.success !== true) throw new DeployError('Cloudflare public IP ranges could not be verified');
  for (const [i, { family, version, bits }] of families.entries()) {
    const edge = new BlockList();
    try {
      const cidrs = ranges.result?.[`${family}_cidrs`];
      if (!Array.isArray(cidrs) || cidrs.length === 0) throw new Error();
      for (const cidr of cidrs) {
        const [address, prefix, extra] = cidr.split('/');
        if (extra !== undefined || isIP(address) !== version || !/^[1-9]\d{0,2}$/.test(prefix) || Number(prefix) > bits) {
          throw new Error();
        }
        edge.addSubnet(address, Number(prefix), family);
      }
    } catch {
      throw new DeployError('Cloudflare public IP ranges could not be verified');
    }
    if (answers[i].some(address => isIP(address) !== version || !edge.check(address, family))) {
      throw new DeployError('Mail-web public DNS points outside Cloudflare edge ranges');
    }
  }
}
