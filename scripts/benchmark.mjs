import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { availableParallelism, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import limits from '../src/core/limits.json' with { type: 'json' };

const execute = promisify(execFile);
const dist = resolve(process.env.TRACEPACK_TEST_DIST ?? fileURLToPath(new URL('../dist/', import.meta.url)));
const executable = process.env.TRACEPACK_TEST_BROWSER_PATH ?? chromium.executablePath();
const windowsMemory = fileURLToPath(new URL('./windows-working-set.ps1', import.meta.url));
const tabCount = 6;
const ticks = 16;
const rapidSwitch = process.argv.includes('--rapid-switch');
const visitInputs = rapidSwitch ? 4 : 16;
const clickEvery = 4;
const intervalMs = 123;
const phases = 5;
const logicalProcessors = availableParallelism();
const round = (value) => Number(value.toFixed(3));
const html = `<!doctype html><meta charset="utf-8"><title>Tracepack benchmark</title>
  <main><label>Filter <input id="field" autocomplete="off"></label>
  <button id="apply" type="button">Apply filters</button><output aria-live="polite">Ready</output></main>
  <script>
    const field = document.querySelector('#field');
    let changes = 0;
    document.querySelector('#apply').addEventListener('click', () => {
      document.querySelector('output').textContent = 'Filters applied ' + (++changes);
      void fetch('/fixture-data').then((response) => response.json());
    });
  </script>`;

const site = createServer((request, response) => {
  if (request.url === '/fixture-data') {
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"total":12,"ready":true}');
  } else response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
});
site.listen(0, '127.0.0.1');
await once(site, 'listening');
const origin = 'http://127.0.0.1:' + site.address().port;

async function workingSet(pids) {
  assert.ok(pids.length);
  assert.ok(pids.every((pid) => Number.isSafeInteger(pid) && pid > 0));
  if (process.platform === 'win32') {
    const { stdout } = await execute('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', windowsMemory, pids.join(',')],
      { timeout: 8000, windowsHide: true });
    const { privateBytes, rssBytes } = JSON.parse(stdout);
    assert.ok(privateBytes > 0 && rssBytes >= privateBytes);
    return { privateBytes, rssBytes };
  }
  const { stdout } = await execute('ps', ['-p', pids.join(','), '-o', 'rss=']);
  return { rssBytes: stdout.trim().split(/\s+/).reduce((total, size) => total + Number(size) * 1024, 0) };
}

async function snapshot(cdp) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  return { time: performance.now(), processes: processInfo };
}

function cpuBetween(samples) {
  let seconds = 0;
  const secondsByType = {};
  const disappeared = new Set();
  for (let index = 1; index < samples.length; index += 1) {
    const prior = new Map(samples[index - 1].processes.map(({ id, cpuTime }) => [id, cpuTime]));
    for (const { id, cpuTime, type } of samples[index].processes) {
      const delta = Math.max(0, cpuTime - (prior.get(id) ?? 0));
      seconds += delta;
      secondsByType[type] = (secondsByType[type] ?? 0) + delta;
      prior.delete(id);
    }
    for (const id of prior.keys()) disappeared.add(id);
  }
  const wallMs = samples.at(-1).time - samples[0].time;
  return { wallMs: round(wallMs), cpuPercentOfOneCore: seconds * 100_000 / wallMs,
    secondsByType: Object.fromEntries(Object.entries(secondsByType).map(([type, time]) => [type, round(time)])),
    disappeared: [...disappeared] };
}

async function runPhase(pages, cdp) {
  const initial = await snapshot(cdp);
  const actions = (async () => {
    const times = [];
    for (let visit = 0; visit < ticks / visitInputs; visit += 1) {
      for (const [index, page] of pages.entries()) {
        await page.bringToFront();
        for (let tick = 0; tick < visitInputs; tick += 1) {
          await wait(Math.max(0, initial.time + (times.length + 1) * intervalMs - performance.now()));
          times.push(await page.evaluate(({ index, visit, tick, clickEvery }) => {
            const input = document.querySelector('#field');
            const start = performance.now();
            input.value = 'filter-' + index + '-' + visit + '-' + tick;
            input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
            if ((tick + 1) % clickEvery === 0) document.querySelector('#apply').click();
            return performance.now() - start;
          }, { index, visit, tick, clickEvery }));
        }
      }
    }
    return times;
  })();
  const memories = [];
  const during = (async () => {
    const captures = [];
    for (let sample = 1; sample <= 3; sample += 1) {
      await wait(Math.max(0, initial.time + sample * 3000 - performance.now()));
      const state = await snapshot(cdp);
      captures.push(state);
      const memory = workingSet(state.processes.map(({ id }) => id));
      void memory.catch(() => undefined);
      memories.push(memory);
    }
    return captures;
  })();
  const deadline = new AbortController();
  const timeout = wait(15_000, undefined, { signal: deadline.signal }).then(() => {
    throw new Error('Вкладки не выполнили заданную нагрузку за 15 секунд.');
  });
  const [handlerSamples, measured] = await Promise.race([Promise.all([actions, during]), timeout]).finally(() => deadline.abort());
  // В измерение входит доставка последнего батча и сохранение в IndexedDB.
  await wait(850);
  const final = await snapshot(cdp);
  const times = handlerSamples.sort((a, b) => a - b);
  const memory = await Promise.all([...memories, workingSet(final.processes.map(({ id }) => id))]);
  const maxPrivateBytes = process.platform === 'win32' ? Math.max(...memory.map(({ privateBytes }) => privateBytes)) : undefined;
  return {
    ...cpuBetween([initial, ...measured, final]),
    processes: [...new Set([initial, final].flatMap(({ processes }) => processes.map(({ type }) => type)))].sort(),
    memory,
    maxPrivateBytes,
    maxRssBytes: Math.max(...memory.map(({ rssBytes }) => rssBytes)),
    dispatchP95Ms: times[Math.ceil(times.length * 0.95) - 1],
    input: times.length,
    clicks: pages.length * (ticks / clickEvery),
  };
}

async function portFile(profile, processError) {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    if (processError()) throw processError();
    const contents = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch(() => '');
    const port = Number(contents.split('\n')[0]);
    if (port > 0 && port < 65536) return port;
    await wait(100);
  }
  throw new Error('Chromium не открыл CDP в отдельном профиле за 15 секунд.');
}

async function runPair(index) {
  const parent = await realpath(tmpdir());
  const scratch = await realpath(await mkdtemp(join(parent, 'tracepack-bench-')));
  const profile = join(scratch, 'profile');
  const extension = join(scratch, 'extension');
  let child;
  let browser;
  let cdp;
  try {
    await cp(dist, extension, { recursive: true });
    await writeFile(join(extension, 'benchmark.html'), '<!doctype html><meta charset="utf-8"><title>Tracepack benchmark</title>');
    child = spawn(executable, [
      '--headless=new', '--user-data-dir=' + profile, '--remote-debugging-port=0', '--no-first-run',
      '--no-default-browser-check', '--disable-background-networking', '--disable-background-timer-throttling',
      '--disable-renderer-backgrounding', '--disable-gpu', '--disable-component-update', '--disable-sync',
      '--disable-features=SpareRendererForSitePerProcess',
      '--disable-extensions-except=' + extension, '--load-extension=' + extension,
      'about:blank',
    ], { windowsHide: true, stdio: 'ignore' });
    let processError;
    child.on('error', (error) => { processError = error; });
    child.on('exit', (code) => { processError ??= new Error('Chromium завершился: ' + code); });
    const port = await portFile(profile, () => processError);
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15_000 });
    cdp = await browser.newBrowserCDPSession();
    const context = browser.contexts()[0];
    const isWorker = (item) => item.url().startsWith('chrome-extension://') && item.url().endsWith('/worker.js');
    const worker = context.serviceWorkers().find(isWorker)
      ?? await context.waitForEvent('serviceworker', { predicate: isWorker, timeout: 12_000 });
    const probe = context.pages()[0] ?? await context.newPage();
    await probe.goto(new URL('benchmark.html', worker.url()).href);
    const control = (op, data = {}) => probe.evaluate(async (message) => {
      const reply = await chrome.runtime.sendMessage(message);
      if (!reply?.ok) throw new Error(reply?.error ?? 'Нет ответа Tracepack.');
      return reply.value;
    }, { channel: 'tracepack.control', op, ...data });
    await control('status');
    const pages = [];
    for (let tab = 0; tab < tabCount; tab += 1) {
      const page = await context.newPage();
      await page.goto(origin + '/app?tab=' + tab);
      await page.locator('#field').fill('warm-up');
      pages.push(page);
    }
    // У страниц уже был фокус и ввод до сравнения двух режимов Tracepack.
    await wait(3500);
    const tabId = await probe.evaluate(async (address) =>
      (await chrome.tabs.query({})).find((candidate) => candidate.url === address)?.id, pages[0].url());
    assert.ok(tabId);
    let session;
    let idle;
    let recording;
    async function record() {
      ({ session } = await control('start', { tabId, goal: 'Ресурсная фикстура' }));
      await wait(rapidSwitch ? 500 : 2500);
      const result = await runPhase(pages, cdp);
      await control('stop');
      return result;
    }
    if (index % 2 === 1) { idle = await runPhase(pages, cdp); recording = await record(); }
    else { recording = await record(); await wait(900); idle = await runPhase(pages, cdp); }
    const events = await control('inspect', { session });
    const recorded = Object.fromEntries(['input', 'click', 'net'].map((type) =>
      [type, events.filter((event) => event.type === type).length]));
    assert.deepEqual(recorded, { input: recording.input, click: recording.clicks, net: recording.clicks });
    const additionalCpuOfOneCore = recording.cpuPercentOfOneCore - idle.cpuPercentOfOneCore;
    const additionalCpu = additionalCpuOfOneCore / logicalProcessors;
    const additionalRssBytes = recording.maxRssBytes - idle.maxRssBytes;
    const additionalMemoryBytes = (recording.maxPrivateBytes ?? recording.maxRssBytes) - (idle.maxPrivateBytes ?? idle.maxRssBytes);
    const pass = additionalCpu <= limits.cpuFraction * 100 && additionalMemoryBytes <= limits.ramBytes;
    return { pair: index, order: index % 2 === 1 ? ['idle', 'recording'] : ['recording', 'idle'],
      idle, recording, recorded, additionalCpuPercent: round(additionalCpu), additionalCpuPercentOfOneCore: round(additionalCpuOfOneCore),
      additionalMemoryBytes, additionalRssBytes, pass };
  } finally {
    const exited = child && child.exitCode === null && child.pid ? once(child, 'exit').catch(() => undefined) : null;
    if (cdp) await cdp.send('Browser.close').catch(() => undefined);
    await browser?.close().catch(() => undefined);
    if (exited) {
      await Promise.race([exited, wait(3500)]);
      if (child.exitCode === null) child.kill();
      await Promise.race([exited, wait(2000)]);
    }
    assert.equal(dirname(await realpath(scratch)), parent);
    assert.ok(basename(scratch).startsWith('tracepack-bench-'));
    await rm(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

try {
  const pair = process.argv.slice(2).find((argument) => argument !== '--rapid-switch');
  const selected = pair === undefined ? null : Number(pair);
  assert.ok(selected === null || (Number.isSafeInteger(selected) && selected >= 1 && selected <= phases));
  const results = [];
  for (let index = selected ?? 1; index <= (selected ?? phases); index += 1) {
    try { results.push(await runPair(index)); }
    catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      results.push({ pair: index, pass: false, timedOut: /timeout|за \d+ секунд/i.test(message), error: message });
    }
    console.log(JSON.stringify(results.at(-1)));
  }
  const measured = results.filter(({ recording }) => recording);
  const meanCpu = measured.reduce((total, { recording, idle }) =>
    total + (recording.cpuPercentOfOneCore - idle.cpuPercentOfOneCore) / logicalProcessors, 0) / measured.length;
  const peakMemory = Math.max(0, ...measured.map(({ additionalMemoryBytes }) => additionalMemoryBytes));
  const budgetPassed = measured.length === results.length && meanCpu <= limits.cpuFraction * 100 && peakMemory <= limits.ramBytes;
  console.log(JSON.stringify({
    workload: { tabs: tabCount, inputsPerTab: ticks, visitInputs, intervalMs, browser: executable, logicalProcessors },
    cpu: 'Разница суммы CPU процессов из CDP SystemInfo.getProcessInfo в долях времени всех доступных логических процессоров. Доля одного ядра выведена отдельно.',
    memory: 'Разница максимумов суммы приватных рабочих наборов Windows. Также выводится суммарный RSS, где общие страницы могут учитываться несколько раз. Без счётчика Windows предел применяется к RSS.',
    p95: 'Время синхронного dispatch вместе с обработчиками страницы. Чистое время DOM-захвата проверяет performance.spec.ts.',
    limits: { additionalCpuPercent: limits.cpuFraction * 100, additionalMemoryBytes: limits.ramBytes },
    pairs: results.length,
    passed: results.filter(({ pass }) => pass).length,
    timedOut: results.filter(({ timedOut }) => timedOut).length,
    averageAdditionalCpuPercent: round(meanCpu),
    peakAdditionalMemoryBytes: peakMemory,
    budgetPassed,
  }));
  if (!budgetPassed) process.exitCode = 1;
} finally {
  site.closeAllConnections();
  await new Promise((resolve) => site.close(resolve));
}
