// A host the runner or the browser may treat as this machine. Callers pass a URL hostname
// (IPv6 keeps its brackets, as Node's URL does) or a socket address. Names that only look
// local (localhost.localdomain, localhost.example, 127.0.0.1.nip.io) are not: this does not resolve DNS.

const LOCAL_NAMES = new Set(["localhost", "localhost."]);

function bare(host: string): string {
  const text = host.trim().toLowerCase();
  const unbracketed = text.startsWith("[") && text.endsWith("]") ? text.slice(1, -1) : text;
  return unbracketed.split("%", 1)[0] ?? "";
}

function parseIpv4(text: string): [number, number, number, number] | null {
  const parts = text.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return [octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0];
}

// Eight groups. A dotted IPv4 tail counts as two groups. null when the text is not an IPv6 address.
function parseIpv6(text: string): number[] | null {
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parseSide = (side: string): number[] | null => {
    if (side === "") return [];
    const groups: number[] = [];
    const bits = side.split(":");
    for (let i = 0; i < bits.length; i++) {
      const bit = bits[i] ?? "";
      if (bit.includes(".")) {
        if (i !== bits.length - 1) return null;
        const v4 = parseIpv4(bit);
        if (v4 === null) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (!/^[0-9a-f]{1,4}$/.test(bit)) {
        return null;
      } else {
        groups.push(Number.parseInt(bit, 16));
      }
    }
    return groups;
  };
  const left = parseSide(halves[0] ?? "");
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parseSide(halves[1] ?? "");
  if (right === null) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isIpv6Loopback(groups: number[]): boolean {
  const head = groups.slice(0, 7);
  if (head.every((group) => group === 0) && groups[7] === 1) return true;
  // IPv4-mapped loopback, ::ffff:127.0.0.0/104. The translated form (::ffff:0:127.0.0.1) is not this address.
  const mapped =
    groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
  return mapped && (groups[6] ?? 0) >> 8 === 127;
}

export function isLoopbackHost(host: string): boolean {
  const name = bare(host);
  if (LOCAL_NAMES.has(name)) return true;
  const v4 = parseIpv4(name);
  if (v4 !== null) return v4[0] === 127;
  const v6 = parseIpv6(name);
  return v6 !== null && isIpv6Loopback(v6);
}
