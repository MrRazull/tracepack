import { expect, it } from 'vitest';
import { toBase64, zipFiles } from '../src/export/zip.js';
import { readStoreZip } from './fixtures/zip.js';

it('собирает детерминированный локальный ZIP с CRC и UTF-8', () => {
  const archive = zipFiles({ 'recipe.md': 'Проверка', 'manifest.json': '123456789' });
  expect(archive).toEqual(zipFiles({ 'manifest.json': '123456789', 'recipe.md': 'Проверка' }));
  const buffer = Buffer.from(archive);
  expect(buffer.readUInt32LE(14)).toBe(0xcbf43926);
  expect(readStoreZip(buffer).get('recipe.md')?.toString()).toBe('Проверка');
  expect(Buffer.from(toBase64(archive), 'base64')).toEqual(buffer);
  const long = Uint8Array.from({ length: 60_001 }, (_, index) => index % 251);
  expect(Buffer.from(toBase64(long), 'base64')).toEqual(Buffer.from(long));
});

it('проверяет имена файлов и предел ZIP', () => {
  expect(() => zipFiles({ '../outside.json': 'invalid' })).toThrow(RangeError);
  expect(() => zipFiles({ 'large.json': new Uint8Array(16_000_000) })).toThrow(RangeError);
});
