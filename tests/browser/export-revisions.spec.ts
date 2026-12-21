import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page, TestInfo } from '@playwright/test';
import { loadTracepack } from '../fixtures/browser/extension.js';
import { readZip } from '../fixtures/zip.js';
import type { EventDraft, JsonObject, TraceEvent } from '../../src/schema/events.js';
import type { ExportSnapshot } from '../../src/export/revisions.js';
import { RULES_VERSION } from '../../src/derive/bundle.js';

async function seed(page: Page, targetBytes: number, process?: string, fieldText?: string) {
  return page.evaluate(async ({ targetBytes, previous, fieldText }) => {
    const { openTracepackCore, uuidv7 } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
    const core = await openTracepackCore();
    const session = uuidv7();
    const process = previous ?? uuidv7();
    const ids: string[] = [];
    let bytes = 0;
    const draft = (type: string, data: JsonObject): EventDraft => {
      const event = { v: 1, id: uuidv7(), ts: Date.now(), session, process, take: previous ? 2 : 1,
        tab: 1, window: 1, frame: 'f0', nav: uuidv7(), surface: 'browser', type, data, dropped: null };
      ids.push(event.id);
      bytes += new TextEncoder().encode(JSON.stringify({ ...event, seq: ids.length })).length;
      return event;
    };
    try {
      await core.log.append([{ event: draft('session.start', { goal: 'Объём тестовой записи' }) }]);
      const prepared = await core.vault.prepareValue({ id: uuidv7(), raw: 'synthetic@example.invalid', origin: { kind: 'typed' } });
      await core.log.append([{ event: draft('fixture.value', { value: prepared.value }), values: [prepared] }]);
      if (fieldText !== undefined) {
        const field = await core.vault.prepareValue({ id: uuidv7(), raw: fieldText, origin: { kind: 'typed' } });
        const element = { tag: 'textarea', role: 'textbox', name: 'Комментарий к проверке', text: null,
          attrs: { id: 'notes' }, path: 'form#fixture > textarea#notes', anchors: [], shadow: [], frame_chain: [],
          rect: [0, 0, 100, 30], neighbors: { label: 'Комментарий к проверке', prev_text: null },
          candidates: [], fp: 'sha1:' + '0'.repeat(40) };
        await core.log.append([{ event: draft('input', { element, value: field.value, inputType: 'insertText', value_truncated: false }),
          values: [field] }]);
      }
      if (targetBytes) await core.log.append([{ event: draft('fixture.note', { text: 'Уведомление для legacy-report@example.invalid получено.' }) }]);
      const input = { text: 'Readable local fixture text / '.repeat(250), cookie: 'private-test-cookie' };
      while (bytes < targetBytes) {
        const batch = [];
        while (bytes < targetBytes && batch.length < 64) batch.push({ event: draft('fixture.note', input) });
        await core.log.append(batch);
      }
      const recorded = ids.length;
      await core.log.append([{ event: draft('session.stop', {
        sealed: true, incomplete: true, recorded, reason: 'budget', stop_detail: { kind: 'budget.queue', count: 1 },
      }) }]);
      return { session, process, bytes, ids, through: ids.length, ref: prepared.value.raw_ref! };
    } finally { core.close(); }
  }, { targetBytes, previous: process ?? null, fieldText });
}

async function downloads(page: Page) {
  return page.evaluate(async () => (await chrome.downloads.search({})).map(({ id, state, filename, url }) => ({
    id, state, filename, local: url.startsWith('data:application/zip'),
  })).sort((a, b) => a.id - b.id));
}

async function clickArchive(page: Page, info: TestInfo, button = '#export') {
  const before = (await downloads(page)).at(-1)?.id ?? -1;
  await page.locator(button).click();
  await expect(page.locator('#message')).toHaveText(/байт/, { timeout: 60_000 });
  const current = async () => (await downloads(page)).filter(({ id }) => id > before);
  await expect.poll(async () => { const items = await current(); return items.length > 0 && items.every((x) => x.state === 'complete'); })
    .toBe(true);
  return Promise.all((await current()).map(async ({ filename, local }) => {
    const path = relative(info.outputPath('downloads'), filename);
    if (!local || !path || path.startsWith('..') || isAbsolute(path)) throw new Error('Загрузка оказалась вне тестового профиля.');
    return readFile(filename);
  }));
}

test('popup закрепляет версию, показывает позднее восстановление, сравнивает попытки и обновляет vault', async ({}, info) => {
  test.setTimeout(120_000);
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    const first = await seed(popup, 0);
    await popup.goto(new URL('popup.html', popup.url()).href);
    await expect(popup.locator('#revision')).toHaveValue(String(first.through));
    await expect(popup.locator('#revision option:checked')).toContainText('неполная запись');
    await expect(popup.locator('#stop-detail')).toContainText('До остановки сохранено событий · 2');
    await expect(popup.locator('#runtime')).toContainText('правила ' + RULES_VERSION);
    const [initial] = await clickArchive(popup, info);
    const head = await popup.evaluate(async ({ session, process }) => {
      const { openTracepackCore, uuidv7 } = await import(chrome.runtime.getURL('core.js')) as typeof import('../../src/core/index.js');
      const core = await openTracepackCore();
      const common = { v: 1, ts: Date.now(), session, process, take: 1, tab: 1, window: 1,
        frame: 'f0', nav: uuidv7(), surface: 'browser', dropped: null };
      const action = { ...common, id: uuidv7(), type: 'fixture.late', data: {} };
      const marker = { ...common, id: uuidv7(), type: 'session.recovered', data: { incomplete: true } };
      try { return (await core.log.append([{ event: action }, { event: marker }]))[1]!.seq; } finally { core.close(); }
    }, { session: first.session, process: first.process });
    await expect(popup.locator('#revision-note')).toContainText('доступна версия до события №' + head);
    await expect(popup.locator('#revision-note')).toContainText('включить поздние события');
    await expect(popup.locator('#revision')).toHaveValue(String(first.through));
    expect((await clickArchive(popup, info))[0]!.equals(initial!)).toBe(true);
    await popup.locator('#revision').selectOption(String(head));
    const [recovered] = await clickArchive(popup, info);
    const archive = readZip(recovered!);
    expect(JSON.parse(archive.get('manifest.json')!.toString()).revisions[0]).toMatchObject({ through: head, incomplete: true });
    expect(archive.get('steps.json')!.toString()).toContain('fixture.late');
    await popup.locator('#revision').selectOption(String(first.through));
    const second = await seed(popup, 0, first.process);
    await expect(popup.locator('#compare option')).toHaveCount(2);
    await popup.locator('#compare').selectOption(second.session);
    const paired = readZip((await clickArchive(popup, info))[0]!);
    expect(JSON.parse(paired.get('manifest.json')!.toString()).revisions.map((x: ExportSnapshot) => [x.session, x.through]))
      .toEqual([[first.session, first.through], [second.session, second.through]]);
    await popup.locator('#private summary').click();
    await expect(popup.locator('#reference option')).toHaveCount(2);
    await popup.locator('#reference').selectOption(first.ref);
    popup.once('dialog', (dialog) => dialog.accept());
    const [revealedBytes] = await clickArchive(popup, info, '#reveal');
    const disclosed = readZip(revealedBytes!);
    expect(disclosed.get('disclosure.json')!.toString()).toContain('synthetic@example.invalid');
    expect(disclosed.get('export.log')!.toString()).toContain('export.reveal');
    popup.once('dialog', (dialog) => dialog.accept());
    expect((await clickArchive(popup, info, '#reveal'))[0]!.equals(revealedBytes!)).toBe(true);
    const disclosures = (await extension.control<TraceEvent[]>('inspect', { session: first.session })).filter((event) => event.type === 'export.reveal');
    expect(disclosures).toHaveLength(2);
    expect(disclosures[1]!.data.original_receipt).toBe(disclosures[0]!.id);
    popup.once('dialog', (dialog) => dialog.accept());
    await popup.locator('#purge').click();
    await expect(popup.locator('#reference option')).toHaveCount(1);
    await expect(popup.locator('#reveal')).toBeDisabled();
    await popup.reload();
    await expect(popup.locator('#session')).toHaveValue(second.session);
    await expect(popup.locator('#compare')).toHaveValue('');
    await popup.locator('#history-panel > summary').click();
    await expect(popup.locator('#receipt')).toBeVisible();
    await expect(popup.locator('#download-scope')).toHaveText('Попытка 1 · до события №' + first.through
      + '. Сравнение с попыткой 2 · до события №' + second.through);
    await expect(popup.locator('#message')).toContainText('С раскрытием');
    await expect(popup.locator('#show-download')).toBeVisible();
    await popup.locator('#history-panel > summary').click();
    await popup.locator('#session').selectOption(first.session);
    await popup.locator('#private summary').click();
    await expect(popup.locator('#reference option')).toHaveText('Нет доступных значений');
    expect(await extension.control('references', { session: second.session })).toMatchObject([{ ref: second.ref }]);
    await popup.locator('#session').selectOption(second.session);
    await expect(popup.locator('#reference option')).toHaveCount(2);
    await extension.control('purge', { session: second.session });
    await expect(popup.locator('#reference option')).toHaveCount(1);
    await expect(popup.locator('#reference option')).toHaveText('Нет доступных значений');
  } finally { await extension.context.close(); }
});

test('popup требует перезагрузить несовпадающий и прежний воркер без диагностики', async ({}, info) => {
  test.setTimeout(75_000);
  const extension = await loadTracepack(info);
  try {
    for (const previous of ['offline', null, { version: '0.1.1', rules: 4 }]) {
      const popup = await extension.context.newPage();
      await popup.addInitScript((oldRuntime) => {
        if (location.protocol !== 'chrome-extension:') return;
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        Object.defineProperty(chrome.runtime, 'sendMessage', { value: async (message: { op: string }) => {
          if (message.op === 'status' && oldRuntime === 'offline') return undefined;
          const reply = await send(message);
          if (message.op === 'status') reply.value.runtime = oldRuntime;
          return reply;
        } });
      }, previous);
      await popup.goto(new URL('popup.html', extension.page.url()).href);
      const details = popup.locator('#runtime');
      await expect(details).toContainText(previous && previous !== 'offline' ? 'воркер 0.1.1 · правила 4' : 'версия воркера и правил неизвестна');
      if (previous === 'offline') {
        await expect(popup.locator('#connection-note')).toContainText('Расширение не ответило');
        await expect(popup.locator('#reconnect')).toBeEnabled();
      } else {
        await expect(details).toContainText('Перезагрузите Tracepack');
        await expect(details).toContainText('Ожидаемые правила ' + RULES_VERSION);
      }
      await expect(popup.locator('#start')).toBeDisabled();
      await popup.close();
    }
  } finally { await extension.context.close(); }
});

test('две попытки суммарно больше 5 МБ сохраняют обычный сравнительный ZIP', async ({}, info) => {
  test.setTimeout(120_000);
  const extension = await loadTracepack(info);
  const popup = extension.page;
  try {
    const first = await seed(popup, 2_800_000);
    const second = await seed(popup, 2_800_000, first.process);
    await popup.goto(new URL('popup.html', popup.url()).href);
    await popup.locator('#session').selectOption(first.session);
    await popup.locator('#compare').selectOption(second.session);
    const files = await clickArchive(popup, info);
    expect(files).toHaveLength(1);
    const archive = readZip(files[0]!);
    const evidence = JSON.parse(archive.get('steps.json')!.toString()).evidence as TraceEvent[];
    expect(evidence.map(({ id }) => id)).toEqual([...first.ids, ...second.ids]);
    expect(evidence.some((event) => JSON.stringify(event).includes('legacy-report@example.invalid'))).toBe(false);
  } finally { await extension.context.close(); }
});

test('экспорт сравнения с длинной попыткой раскрывает выбранное поле только в описи', async ({}, info) => {
  test.setTimeout(120_000);
  const parent = await realpath(tmpdir());
  const profile = await mkdtemp(join(parent, 'tracepack-parts-'));
  let extension: Awaited<ReturnType<typeof loadTracepack>> | undefined;
  try {
    extension = await loadTracepack(info, profile);
    const popup = extension.page;
    const text = 'Проверочный текст для сравнения';
    const primary = await seed(popup, 0, undefined, text);
    const comparison = await seed(popup, 5_032_000, primary.process);
    await popup.goto(new URL('popup.html', popup.url()).href);
    await popup.locator('#session').selectOption(primary.session);
    await popup.locator('#compare').selectOption(comparison.session);
    await popup.locator('#private summary').click();
    await popup.getByRole('checkbox', { name: /Комментарий к проверке/ }).check();
    popup.once('dialog', (dialog) => dialog.accept());
    const disclosed = await clickArchive(popup, info, '#export-fields');
    expect(disclosed.length).toBeGreaterThan(1);
    const receipt = readZip(disclosed.at(-1)!);
    expect(JSON.parse(receipt.get('parts.manifest.json')!.toString()).revisions).toMatchObject([
      { session: primary.session, through: primary.through }, { session: comparison.session, through: comparison.through },
    ]);
    expect(JSON.parse(receipt.get('disclosure.json')!.toString()).inputs).toEqual([expect.objectContaining({ raw: text })]);
    for (const part of disclosed.slice(0, -1)) {
      expect([...readZip(part).values()].some((entry) => entry.includes(text))).toBe(false);
    }
    await expect(popup.locator('#message')).toContainText('С раскрытием');

    const plain = await clickArchive(popup, info);
    expect(plain).toHaveLength(disclosed.length);
    expect(readZip(plain.at(-1)!).has('parts.manifest.json')).toBe(true);
    for (const part of plain) {
      const archive = readZip(part);
      expect(archive.has('disclosure.json')).toBe(false);
      expect([...archive.values()].some((entry) => entry.includes(text))).toBe(false);
    }
    await expect(popup.locator('#message')).toContainText('Без раскрытия');
  } finally {
    await extension?.context.close();
    const resolved = await realpath(profile);
    expect(dirname(resolved)).toBe(parent);
    expect(basename(resolved)).toMatch(/^tracepack-parts-/);
    await rm(resolved, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
});

for (const mb of [5, 10, 16]) {
  test('popup выгружает все события и идентичную опись попытки около ' + mb + ' МБ', async ({}, info) => {
    test.setTimeout(150_000);
    const parent = await realpath(tmpdir());
    const profile = await mkdtemp(join(parent, 'tracepack-parts-'));
    let active: Awaited<ReturnType<typeof loadTracepack>> | undefined;
    try {
      const extension = await loadTracepack(info, profile);
      active = extension;
      const popup = extension.page;
      const attempt = await seed(popup, mb * 1_000_000 + 32_000);
      const outgoing: string[] = [];
      extension.context.on('request', (request) => { if (/^https?:/i.test(request.url())) outgoing.push(new URL(request.url()).origin); });
      await popup.goto(new URL('popup.html', popup.url()).href);
      if (mb === 5) {
        await popup.locator('#private summary').click();
        await popup.locator('#reference').selectOption(attempt.ref);
        popup.once('dialog', (dialog) => dialog.accept());
        const disclosed = await clickArchive(popup, info, '#reveal');
        expect(readZip(disclosed.at(-1)!).get('disclosure.json')!.toString()).toContain('synthetic@example.invalid');
        await expect(popup.locator('#message')).toContainText('С раскрытием');
      }
      const files = await clickArchive(popup, info);
      await expect(popup.locator('#message')).toContainText('опись и архивы');
      await expect(popup.locator('#message')).toContainText('Без раскрытия');
      expect(readZip(files.at(-1)!).has('disclosure.json')).toBe(false);
      const again = await clickArchive(popup, info);
      const digest = (file: Buffer) => createHash('sha256').update(file).digest('hex');
      expect(again.map(digest)).toEqual(files.map(digest));
      const manifestFile = readZip(files.at(-1)!).get('parts.manifest.json')!;
      const manifest = JSON.parse(manifestFile.toString()) as {
        events: number; revisions: ExportSnapshot[]; parts: { file: string; entry: string; from: number; through: number; sha256: string }[];
      };
      expect(manifest.revisions).toMatchObject([{ through: attempt.through, incomplete: true }]);
      expect(manifest.events).toBe(attempt.ids.length);
      expect(manifest.parts).toHaveLength(files.length - 1);
      const delivered = await downloads(popup);
      const directories = new Set(delivered.map(({ filename }) => dirname(filename)));
      expect(directories.size).toBe(mb === 5 ? 3 : 2);
      for (const directory of directories) {
        const names = delivered.filter(({ filename }) => dirname(filename) === directory).map(({ filename }) => basename(filename));
        expect(names).toEqual([...manifest.parts.map((part) => part.file), 'manifest.zip']);
      }
      const ids: string[] = [];
      for (const [index, part] of manifest.parts.entries()) {
        const buffer = files[index]!;
        expect(digest(buffer)).toBe(part.sha256);
        const journal = readZip(buffer).get(part.entry)!.toString();
        expect(journal).not.toContain('private-test-cookie');
        expect(journal).not.toContain('synthetic@example.invalid');
        expect(journal).not.toContain('legacy-report@example.invalid');
        const events = journal.trimEnd().split('\n').map((line) => JSON.parse(line) as TraceEvent);
        expect([events[0]!.seq, events.at(-1)!.seq]).toEqual([part.from, part.through]);
        ids.push(...events.map(({ id }) => id));
      }
      expect(ids).toEqual(attempt.ids);
      expect(outgoing).toEqual([]);
      await info.attach('parts.json', { contentType: 'application/json', body: JSON.stringify({
        bytes: attempt.bytes, events: ids.length, parts: manifest.parts.length, manifestSha256: digest(manifestFile),
      }) });
    } finally {
      await active?.context.close();
      expect(dirname(await realpath(profile))).toBe(parent);
      expect(basename(profile)).toMatch(/^tracepack-parts-/);
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  });
}
