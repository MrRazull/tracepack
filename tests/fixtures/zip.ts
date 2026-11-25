import { inflateRawSync } from 'node:zlib';

export function readZip(bytes: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let position = 0;
  while (position + 30 <= bytes.length && bytes.readUInt32LE(position) === 0x04034b50) {
    const method = bytes.readUInt16LE(position + 8);
    if (method !== 0 && method !== 8) throw new Error('Неизвестный метод сжатия ZIP.');
    const dataLength = bytes.readUInt32LE(position + 18);
    const rawLength = bytes.readUInt32LE(position + 22);
    const nameLength = bytes.readUInt16LE(position + 26);
    const extraLength = bytes.readUInt16LE(position + 28);
    const name = bytes.toString('utf8', position + 30, position + 30 + nameLength);
    position += 30 + nameLength + extraLength;
    const packed = bytes.subarray(position, position + dataLength);
    const data = method === 8 ? inflateRawSync(packed) : packed;
    if (data.length !== rawLength) throw new Error('Размер файла в ZIP не совпадает с заголовком.');
    files.set(name, data);
    position += dataLength;
  }
  if (bytes.readUInt32LE(position) !== 0x02014b50) throw new Error('Каталог ZIP отсутствует.');
  return files;
}
