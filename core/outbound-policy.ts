const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

function normalizeHost(hostname: string): string {
  const lower = hostname.trim().toLowerCase();
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  return unbracketed.replace(/\.+$/u, '');
}

function parseIpv4Octets(address: string): [number, number, number, number] | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return octets as [number, number, number, number];
}

function extractMappedIpv4(ipv6: string): string | null {
  const lower = ipv6.toLowerCase();
  const dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/u.exec(lower);
  if (dotted) return dotted[1]!;
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/u.exec(lower);
  if (!hex) return null;
  const hi = Number.parseInt(hex[1]!, 16);
  const lo = Number.parseInt(hex[2]!, 16);
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

export function isBlockedCloudMetadataAddress(rawAddress: string): boolean {
  const address = normalizeHost(rawAddress).split('%')[0] ?? '';
  if (!address) return true;

  const mapped = extractMappedIpv4(address);
  if (mapped) return isBlockedCloudMetadataAddress(mapped);

  const ipv4 = parseIpv4Octets(address);
  if (ipv4) {
    const [a, b] = ipv4;
    if (a === 169 && b === 254) return true;
    if (a === 0) return true;
    return false;
  }

  if (address.includes(':')) {
    if (address === '::' || address === '0:0:0:0:0:0:0:0') return true;
    // IPv6 link-local (fe80::/10) covers fe80..febf
    if (/^fe[89ab][0-9a-f]:/u.test(address)) return true;
    // AWS/cloud IMDSv2 IPv6 endpoint
    if (address === 'fd00:ec2::254') return true;
  }

  return false;
}

export function isBlockedCloudMetadataHostname(rawHostname: string): boolean {
  const host = normalizeHost(rawHostname);
  if (!host) return true;
  if (BLOCKED_METADATA_HOSTS.has(host)) return true;
  if (isBlockedCloudMetadataAddress(host)) return true;
  // Numeric integer / hex / octal shorthand IPv4 representations (e.g. 0xa9fea9fe, 2852039166)
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/u.test(host)) {
    const parsed = Number(host);
    if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 0xffffffff) {
      const a = (parsed >>> 24) & 0xff;
      const b = (parsed >>> 16) & 0xff;
      if ((a === 169 && b === 254) || a === 0) return true;
    }
  }
  return false;
}
