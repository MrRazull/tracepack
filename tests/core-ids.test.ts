import { describe, expect, it } from 'vitest';
import { createUuidV7 } from '../src/core/ids.js';
import { isUuidV7 } from '../src/schema/events.js';

const timestampOf = (id: string): number => Number.parseInt(id.slice(0, 13).replace('-', ''), 16);

describe('UUIDv7', () => {
  it('кодирует время, RFC-вариант и монотонный хвост при повторе и откате часов', () => {
    let time = 1_766_000_000_000;
    const id = createUuidV7({ now: () => time, fillRandom: (bytes) => { bytes.fill(0); } });
    const first = id();
    const second = id();
    time -= 25;
    const afterClockRollback = id();
    time += 26;
    const newer = id();
    const ids = [first, second, afterClockRollback, newer];
    expect(ids.every(isUuidV7)).toBe(true);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual([...ids].sort());
    expect(ids.map(timestampOf)).toEqual([time - 1, time - 1, time - 1, time]);
    expect(first.slice(14, 19)).toBe('7000-');
    expect(first[19]).toBe('8');
  });

  it('обрабатывает переполнение хвоста и прекращает выдачу после края диапазона', () => {
    const lastTimestamp = 2 ** 48 - 1;
    const id = createUuidV7({
      now: () => lastTimestamp - 1,
      fillRandom: (bytes) => { bytes.fill(0xff); },
    });
    expect(timestampOf(id())).toBe(lastTimestamp - 1);
    expect(timestampOf(id())).toBe(lastTimestamp);
    expect(id).toThrow(RangeError);
    expect(id).toThrow(RangeError);
    expect(createUuidV7({ now: () => -1 })).toThrow(RangeError);
  });
});
