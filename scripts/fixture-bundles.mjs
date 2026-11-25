import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { derive } from '../dist/derive.js';

const names = ['clipboard-tabs', 'spa-api-form', 'dashboard-filters'];
for (const name of names) {
  const log = JSON.parse(await readFile(new URL('../tests/fixtures/traces/' + name + '.json', import.meta.url), 'utf8'));
  const output = new URL('../test-results/fixture-bundles/' + name + '/', import.meta.url);
  await mkdir(output, { recursive: true });
  const bundle = derive(log);
  await Promise.all(Object.entries(bundle.files).map(([file, text]) => writeFile(new URL(file, output), text, 'utf8')));
  console.log(name);
}
