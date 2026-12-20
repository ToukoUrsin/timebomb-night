// A session header: one version byte, then the expiry time as signed 32-bit Unix seconds.
// The bomb: from 2038-01-18 03:14:08 UTC, "now + one day" no longer fits in 32 bits and writeInt32BE throws.
const DAY_S = 24 * 60 * 60;

export function sessionHeader(now = Date.now()) {
  const header = Buffer.alloc(5);
  header.writeUInt8(1, 0);
  header.writeInt32BE(Math.floor(now / 1000) + DAY_S, 1);
  return header;
}

export function expiresAt(header) {
  return new Date(header.readInt32BE(1) * 1000);
}
