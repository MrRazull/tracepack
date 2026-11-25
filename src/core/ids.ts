const MAX_TIMESTAMP = 2 ** 48 - 1;
const RANDOM_MASK = (1n << 74n) - 1n;
const RANDOM_B_MASK = (1n << 62n) - 1n;

interface UuidV7Options {
  readonly now?: () => number;
  readonly fillRandom?: (bytes: Uint8Array<ArrayBuffer>) => void;
}

export function createUuidV7(options: UuidV7Options = {}): () => string {
  const now = options.now ?? Date.now;
  const fillRandom = options.fillRandom ?? ((bytes) => { crypto.getRandomValues(bytes); });
  const entropy = new Uint8Array(10);
  let timestamp = -1;
  let suffix = 0n;

  const randomSuffix = (): bigint => {
    fillRandom(entropy);
    let bits = 0n;
    for (const byte of entropy) bits = (bits << 8n) | BigInt(byte);
    return bits & RANDOM_MASK;
  };

  return () => {
    const time = now();
    if (!Number.isSafeInteger(time) || time < 0 || time > MAX_TIMESTAMP) {
      throw new RangeError('Время вне 48-битного диапазона UUIDv7.');
    }

    if (time > timestamp) {
      suffix = randomSuffix();
      timestamp = time;
    } else if (suffix < RANDOM_MASK) {
      suffix += 1n;
    } else {
      if (timestamp === MAX_TIMESTAMP) throw new RangeError('Диапазон UUIDv7 исчерпан.');
      suffix = randomSuffix();
      timestamp += 1;
    }

    const randomA = suffix >> 62n;
    const randomB = suffix & RANDOM_B_MASK;
    const bits = (BigInt(timestamp) << 80n) | (7n << 76n) | (randomA << 64n) | (2n << 62n) | randomB;
    const hex = bits.toString(16).padStart(32, '0');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  };
}

export const uuidv7 = createUuidV7();
