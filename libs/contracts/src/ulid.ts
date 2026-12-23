// ULID generator (Crockford base32, 26 chars) matching common.schema.json#/$defs/Ulid.
//
// MONOTONIC within a process (#753), as the ULID spec's monotonic mode and the `ulid` package's
// `monotonicFactory` are: an id minted in the same millisecond as the previous one is the previous
// id's random part plus one, so ids sort in the order they were minted. A store that breaks a
// timestamp tie by id (MAM's verdict history: `decided_at DESC, id DESC`) relies on that; with 80
// fresh random bits per id, two verdicts in one millisecond came back in random order.
// A new millisecond — or an explicit `time` other than the last one — draws fresh randomness.
const ENC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // excludes I, L, O, U

let lastTime = -1;
const lastRandom: number[] = new Array<number>(16).fill(0);

export function ulid(time: number = Date.now()): string {
  let ts = '';
  let t = time;
  for (let i = 0; i < 10; i++) {
    ts = ENC[t % 32] + ts;
    t = Math.floor(t / 32);
  }
  if (time !== lastTime || !increment(lastRandom)) {
    for (let i = 0; i < 16; i++) lastRandom[i] = Math.floor(Math.random() * 32);
    lastTime = time;
  }
  let rnd = '';
  for (const digit of lastRandom) rnd += ENC[digit];
  return ts + rnd;
}

/**
 * Add one to a base-32 number held most-significant digit first. `false` when every digit was
 * already 31: 2^80 ids in one millisecond cannot happen, and the caller then draws afresh rather
 * than throw (the spec's choice), because an id out of order is better than no id.
 */
function increment(digits: number[]): boolean {
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = digits[i]!;
    if (digit < 31) {
      digits[i] = digit + 1;
      return true;
    }
    digits[i] = 0;
  }
  return false;
}

export const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
export const isUlid = (s: string): boolean => ULID_RE.test(s);
