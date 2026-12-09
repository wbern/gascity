// A small IPv4 CIDR matcher (IPv4-mapped IPv6 accepted). Anything unparseable is not a match.

/** A parsed IPv4 network. */
export interface Cidr {
  net: number;
  mask: number;
}

function toInt(ip: string): number | null {
  const m = /^(?:::ffff:)?(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/i.exec(ip.trim());
  if (!m) return null;
  const o = m.slice(1).map(Number);
  if (o.some((n) => n > 255)) return null;
  return ((o[0] << 24) | (o[1] << 16) | (o[2] << 8) | o[3]) >>> 0;
}

/** Parse "a.b.c.d/n". Throws on anything else. */
export function parseCidr(c: string): Cidr {
  const [ip, bitsText] = c.split("/");
  const net = toInt(ip);
  const bits = Number(bitsText);
  if (net === null || !/^\d{1,2}$/.test(bitsText ?? "") || bits > 32)
    throw new Error(`bad CIDR: ${c}`);
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (net & mask) >>> 0, mask };
}

/** True when ip is inside any of the networks. */
export function inAnyCidr(ip: string | undefined, cidrs: Cidr[]): boolean {
  if (!ip) return false;
  const n = toInt(ip);
  return n !== null && cidrs.some((c) => (n & c.mask) >>> 0 === c.net);
}
