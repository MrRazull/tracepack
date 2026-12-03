import { deflateSync } from 'fflate';

const maxBytes = 16_000_000;
export class ZipSizeError extends RangeError {
  constructor() { super('ZIP превышает локальный лимит экспорта.'); }
}
const encoder = new TextEncoder();
const crcTable = Uint32Array.from({ length: 256 }, (_, initial) => {
  let value = initial;
  for (let index = 0; index < 8; index += 1) value = value & 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1;
  return value >>> 0;
});

function checksum(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipFiles(files: Readonly<Record<string, string | Uint8Array>>, compress = false): Uint8Array<ArrayBuffer> {
  const entries = Object.keys(files).sort().map((path) => {
    if (path.length > 240 || !/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/.test(path)
      || path.split('/').some((part) => part === '.' || part === '..')) throw new RangeError('Некорректное имя файла бандла.');
    const source = files[path]!;
    const raw = typeof source === 'string' ? encoder.encode(source) : source;
    const deflated = compress ? deflateSync(raw, { level: 6 }) : raw;
    const useDeflate = deflated.length < raw.length;
    return { name: encoder.encode(path), data: useDeflate ? deflated : raw, method: useDeflate ? 8 : 0,
      rawLength: raw.length, crc: checksum(raw), offset: 0 };
  });
  if (entries.length > 65535) throw new RangeError('В бандле слишком много файлов.');
  const length = entries.reduce((sum, entry) => sum + 76 + entry.name.length * 2 + entry.data.length, 22);
  if (length > maxBytes) throw new ZipSizeError();
  const bytes = new Uint8Array(length);
  const view = new DataView(bytes.buffer);
  let position = 0;

  for (const entry of entries) {
    entry.offset = position;
    view.setUint32(position, 0x04034b50, true);
    view.setUint16(position + 4, 20, true);
    view.setUint16(position + 6, 0x800, true);
    view.setUint16(position + 8, entry.method, true);
    view.setUint16(position + 12, 0x21, true);
    view.setUint32(position + 14, entry.crc, true);
    view.setUint32(position + 18, entry.data.length, true);
    view.setUint32(position + 22, entry.rawLength, true);
    view.setUint16(position + 26, entry.name.length, true);
    position += 30;
    bytes.set(entry.name, position);
    position += entry.name.length;
    bytes.set(entry.data, position);
    position += entry.data.length;
  }
  const directory = position;
  for (const entry of entries) {
    view.setUint32(position, 0x02014b50, true);
    view.setUint16(position + 4, 20, true);
    view.setUint16(position + 6, 20, true);
    view.setUint16(position + 8, 0x800, true);
    view.setUint16(position + 10, entry.method, true);
    view.setUint16(position + 14, 0x21, true);
    view.setUint32(position + 16, entry.crc, true);
    view.setUint32(position + 20, entry.data.length, true);
    view.setUint32(position + 24, entry.rawLength, true);
    view.setUint16(position + 28, entry.name.length, true);
    view.setUint32(position + 42, entry.offset, true);
    position += 46;
    bytes.set(entry.name, position);
    position += entry.name.length;
  }
  view.setUint32(position, 0x06054b50, true);
  view.setUint16(position + 8, entries.length, true);
  view.setUint16(position + 10, entries.length, true);
  view.setUint32(position + 12, position - directory, true);
  view.setUint32(position + 16, directory, true);
  return bytes;
}

export function toBase64(bytes: Uint8Array): string {
  const segments: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 0x6000) {
    segments.push(btoa(String.fromCharCode(...bytes.subarray(offset, offset + 0x6000))));
  }
  return segments.join('');
}
