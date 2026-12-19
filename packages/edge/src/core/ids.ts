/** Crockford base32, lowercased: no I, L, O, or U, so IDs read aloud and copy cleanly. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;
const MAX_TIME = 2 ** 48 - 1;
const VALID_PREFIX = /^[a-z][a-z\d]{0,15}$/u;
const SORTABLE_ID_PATTERN = /^(?:([a-z][a-z\d]{0,15})_)?([a-z\d]{26})$/u;

export interface SortableIdOptions {
  now?: () => number;
  /** Lowercase type tag such as `usr` or `inv`, joined with `_`: `usr_01k…`. */
  prefix?: string;
}

function encodeTime(epochMilliseconds: number): string {
  let remaining = epochMilliseconds;
  let output = "";
  for (let index = 0; index < TIME_LENGTH; index += 1) {
    output = (ALPHABET[remaining % 32] ?? "0") + output;
    remaining = Math.floor(remaining / 32);
  }
  return output;
}

function encodeRandom(): string {
  // 80 random bits: each of the 16 characters takes 5 bits from its own byte.
  const bytes = crypto.getRandomValues(new Uint8Array(RANDOM_LENGTH));
  let output = "";
  for (const byte of bytes) {
    output += ALPHABET[byte & 31] ?? "0";
  }
  return output;
}

/**
 * Creates a 26-character, ULID-compatible identifier: a 48-bit millisecond timestamp followed by 80 random bits, in
 * lowercase Crockford base32. IDs sort by creation time to the millisecond (IDs created in the same millisecond sort
 * randomly), so they make index-friendly primary keys. Never use one as a secret: the timestamp is readable.
 */
export function createSortableId(options: SortableIdOptions = {}): string {
  if (options.prefix !== undefined && !VALID_PREFIX.test(options.prefix)) {
    throw new RangeError("Sortable ID prefixes must be 1-16 lowercase letters or digits, starting with a letter");
  }
  const epochMilliseconds = Math.floor((options.now ?? (() => Date.now()))());
  if (!Number.isSafeInteger(epochMilliseconds) || epochMilliseconds < 0 || epochMilliseconds > MAX_TIME) {
    throw new RangeError("Sortable ID time must be a non-negative 48-bit millisecond timestamp");
  }
  const id = encodeTime(epochMilliseconds) + encodeRandom();
  return options.prefix === undefined ? id : `${options.prefix}_${id}`;
}

/**
 * Reads the creation time and prefix back from a sortable ID, or returns `null` when the value is not one (wrong
 * length, characters, or prefix). Use it to validate IDs taken from URLs before a database lookup.
 */
export function parseSortableId(value: string): { createdAt: Date; prefix?: string } | null {
  const match = SORTABLE_ID_PATTERN.exec(value);
  const body = match?.[2];
  if (!body || [...body].some((character) => !ALPHABET.includes(character))) {
    return null;
  }
  let epochMilliseconds = 0;
  for (const character of body.slice(0, TIME_LENGTH)) {
    epochMilliseconds = epochMilliseconds * 32 + ALPHABET.indexOf(character);
  }
  if (epochMilliseconds > MAX_TIME) {
    return null;
  }
  const prefix = match[1];
  return { createdAt: new Date(epochMilliseconds), ...(prefix ? { prefix } : {}) };
}
