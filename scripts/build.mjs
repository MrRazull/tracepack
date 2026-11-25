import { copyFile, mkdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import limits from '../src/core/limits.json' with { type: 'json' };

const root = fileURLToPath(new URL('../', import.meta.url));
const out = new URL('../dist/', import.meta.url);
const schema = 'events.schema.json';

const options = {
  absWorkingDir: root,
  outdir: 'dist',
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  metafile: true,
};
const results = await Promise.all([
  build({ ...options, format: 'esm', entryPoints: {
    schema: 'src/schema/events.ts', core: 'src/core/index.ts', worker: 'src/extension/worker.ts',
    derive: 'src/derive/bundle.ts', repair: 'src/derive/repair.ts', popup: 'src/ui/popup.ts',
  } }),
  build({ ...options, format: 'iife', entryPoints: {
    'net-main': 'src/capture/net-main.ts', content: 'src/capture/content.ts',
  } }),
]);

await mkdir(out, { recursive: true });
const assets = [
  [new URL('../node_modules/fflate/LICENSE', import.meta.url), 'LICENSE-fflate.txt'],
  [new URL(`../src/schema/${schema}`, import.meta.url), schema],
  [new URL('../src/extension/manifest.json', import.meta.url), 'manifest.json'],
  [new URL('../src/ui/popup.html', import.meta.url), 'popup.html'],
  [new URL('../src/ui/popup.css', import.meta.url), 'popup.css'],
];
await Promise.all(assets.map(([source, name]) => copyFile(source, new URL(name, out))));

const assetSizes = await Promise.all(assets.map(([, name]) => stat(new URL(name, out)).then((file) => file.size)));
const bundleBytes = [...assetSizes, ...results.flatMap(({ metafile }) => Object.values(metafile.outputs).map((file) => file.bytes))]
  .reduce((sum, bytes) => sum + bytes, 0);
if (bundleBytes > limits.distributionBytes) {
  throw new Error('Сборка занимает ' + bundleBytes + ' байт при лимите ' + limits.distributionBytes + '.');
}
console.log(`Размер сборки ${bundleBytes} байт.`);
