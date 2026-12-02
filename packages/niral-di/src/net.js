/**
 * Address parsing for DI's web tools.
 *
 * Only what the SSRF guard needs: decide whether a literal address is a public
 * unicast address, so a fetch can never be pointed at the loopback interface,
 * a private network, or link-local metadata endpoints.
 *
 * Written here rather than taken from a package because the framework ships no
 * dependencies, and because this is the check that keeps `fetch_webpage` from
 * becoming a way to read a developer's internal network.
 */

/** Parse dotted-quad IPv4. Returns four octets, or null. */
function parseIPv4(value) {
  const parts = value.split(".");
  if (parts.length !== 4) return null;
  const octets = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const octet = Number(part);
    if (octet > 255) return null;
    octets.push(octet);
  }
  return octets;
}

/** Parse IPv6, including `::` compression and a trailing IPv4 form. */
function parseIPv6(value) {
  let text = value;
  if (text.includes("%")) text = text.slice(0, text.indexOf("%")); // drop zone id
  if (text.includes(".")) {
    // ::ffff:192.0.2.1 — convert the tail to two hextets.
    const at = text.lastIndexOf(":");
    const tail = parseIPv4(text.slice(at + 1));
    if (!tail) return null;
    text = `${text.slice(0, at + 1)}${((tail[0] << 8) | tail[1]).toString(16)}:${((tail[2] << 8) | tail[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const read = part => {
    if (!part) return [];
    const groups = part.split(":");
    const out = [];
    for (const group of groups) {
      if (!/^[0-9a-fA-F]{1,4}$/.test(group)) return null;
      out.push(parseInt(group, 16));
    }
    return out;
  };
  const head = read(halves[0]);
  const tail = halves.length === 2 ? read(halves[1]) : [];
  if (head === null || tail === null) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...head, ...Array(fill).fill(0), ...tail];
}

/** True when `value` is a valid IPv4 or IPv6 literal. */
export function isIP(value) {
  if (typeof value !== "string" || !value) return false;
  return parseIPv4(value) !== null || parseIPv6(value) !== null;
}

/**
 * True only for addresses that are safe to fetch: public unicast.
 *
 * Everything else is refused, including loopback, private ranges, link-local
 * (which carries cloud metadata services), carrier-grade NAT, multicast,
 * broadcast and reserved space.
 */
export function isPublicIP(value) {
  if (typeof value !== "string" || !value) return false;

  const v4 = parseIPv4(value);
  if (v4) return isPublicIPv4(v4);

  const v6 = parseIPv6(value);
  if (!v6) return false;

  // IPv4-mapped (::ffff:a.b.c.d) is refused outright rather than unwrapped:
  // it is a second spelling for an address that should be written as IPv4, and
  // a guard with one spelling per address is easier to reason about.
  if (v6.slice(0, 5).every(group => group === 0) && v6[5] === 0xffff) return false;
  if (v6.every(group => group === 0)) return false;                    // ::
  if (v6.slice(0, 7).every(group => group === 0) && v6[7] === 1) return false; // ::1 loopback
  if ((v6[0] & 0xfe00) === 0xfc00) return false;                       // fc00::/7 unique local
  if ((v6[0] & 0xffc0) === 0xfe80) return false;                       // fe80::/10 link-local
  if ((v6[0] & 0xff00) === 0xff00) return false;                       // ff00::/8 multicast
  if (v6[0] === 0x0064 && v6[1] === 0xff9b) return false;              // 64:ff9b::/96 NAT64
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return false;              // 2001:db8::/32 documentation
  if (v6[0] === 0x2002) return false;                                  // 2002::/16 6to4
  // Global unicast is 2000::/3; nothing outside it is routable.
  return (v6[0] & 0xe000) === 0x2000;
}

function isPublicIPv4([a, b, c, d]) {
  if (a === 0) return false;                                  // 0.0.0.0/8
  if (a === 10) return false;                                 // private
  if (a === 127) return false;                                // loopback
  if (a === 100 && b >= 64 && b <= 127) return false;         // carrier-grade NAT
  if (a === 169 && b === 254) return false;                   // link-local, cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return false;          // private
  if (a === 192 && b === 0 && c === 0) return false;          // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return false;          // documentation
  if (a === 192 && b === 88 && c === 99) return false;        // 6to4 relay
  if (a === 192 && b === 168) return false;                   // private
  if (a === 198 && (b === 18 || b === 19)) return false;       // benchmarking
  if (a === 198 && b === 51 && c === 100) return false;       // documentation
  if (a === 203 && b === 0 && c === 113) return false;        // documentation
  if (a >= 224) return false;                                 // multicast, reserved, broadcast
  return true;
}
