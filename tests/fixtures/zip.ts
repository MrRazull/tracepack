export function readStoreZip(bytes: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let position = 0;
  while (position + 30 <= bytes.length && bytes.readUInt32LE(position) === 0x04034b50) {
    if (bytes.readUInt16LE(position + 8) !== 0) throw new Error('Ожидалось ZIP-хранилище без сжатия.');
    const dataLength = bytes.readUInt32LE(position + 18);
    const nameLength = bytes.readUInt16LE(position + 26);
    const extraLength = bytes.readUInt16LE(position + 28);
    const name = bytes.toString('utf8', position + 30, position + 30 + nameLength);
    position += 30 + nameLength + extraLength;
    files.set(name, bytes.subarray(position, position + dataLength));
    position += dataLength;
  }
  if (bytes.readUInt32LE(position) !== 0x02014b50) throw new Error('Каталог ZIP отсутствует.');
  return files;
}
