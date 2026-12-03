import { describe, expect, it } from 'vitest';
import { classifyValue, redactText } from '../src/core/privacy.js';
import { safeText, sanitizeMetadata } from '../src/capture/privacy.js';
import { derive, RULES_VERSION } from '../src/derive/bundle.js';
import { redact } from '../src/derive/redact.js';
import type { TraceEvent } from '../src/schema/events.js';

const phone = '+1 (202) 555-0146';
const email = 'fixture@example.invalid';
const token = 'ghp_' + 'X'.repeat(24);
const phrase = `Позвоните ${phone}, ответьте ${email}. Ключ ${token} принят.`;
const projected = 'Позвоните [redacted], ответьте [redacted]. Ключ [redacted] принят.';
const first = '018f0000-0000-7000-8000-000000000001';
const second = '018f0000-0000-7000-8000-000000000002';

describe('Приватность открытого текста', () => {
  it('маскирует отдельные совпадения и сохраняет слова вокруг них', () => {
    expect(classifyValue('Позвоните ' + phone).class).toBe('pii');
    expect(classifyValue(phrase).class).toBe('secret');
    expect(safeText(phrase)).toBe(projected);
    const data = { text: phrase, nested: [JSON.stringify({ label: phrase })] };
    const expected = { text: projected, nested: [JSON.stringify({ label: projected })] };
    expect(sanitizeMetadata(data)).toEqual(expected);
    expect(redact(data)).toEqual(expected);
    expect(redactText(projected)).toBe(projected);
    for (const number of ['+12025550146', '202-555-0146', '(202) 555-0146', '2025550146', '555-0146']) {
      expect(safeText('Call ' + number + ' tomorrow.')).toBe('Call [redacted] tomorrow.');
    }
    expect(safeText('Ответьте ' + email, 16)).not.toContain('fixture');
    expect(safeText('Контакт "test fixture"@example.invalid')).toBe('[redacted]');
    expect(safeText('Откройте https://fixture.invalid/list?oauth_token=synthetic-secret&filter=open.'))
      .toBe('Откройте https://fixture.invalid/list?filter=open.');
    expect(sanitizeMetadata({ [email]: 1, [token]: 2, count: 3 })).toEqual({ count: 3 });
    expect(redact({ [phone]: 1, [email]: 2, count: 3 })).toEqual({ count: 3 });
    expect(safeText('Call me at 5550146.')).toBe('Call me at [redacted].');
  });

  it('запрещает хранение паролей и приватных заголовков, включая эхо на странице', () => {
    for (const raw of ['HTTP result: Cookie: fixture=value', 'Rejected\nAuthorization: Bearer synthetic-value',
      'Ответ: пароль=вымышленный']) {
      expect(classifyValue(raw)).toEqual({ class: 'secret', retainRaw: false });
      expect(safeText(raw)).toBe('[redacted]');
    }
    expect(safeText('Ошибка Basic dGVzdDEyMzQ= обнаружена')).toBe('Ошибка [redacted] обнаружена');
  });

  it('сохраняет даты, идентификаторы, локаторы и целостность ссылок', () => {
    const sha = 'sha1:' + '0'.repeat(40);
    const hmac = 'hmac:' + '1'.repeat(64);
    const plain = 'Заказ №1234567890 от 2026-12-03 14:30, версия 03.12.2026. Узел 192.168.10.22.';
    const value = { hash: hmac, raw_ref: 'vault:' + first, class: 'plain', len: 1, origin: { kind: 'select' } };
    const data = { text: plain, sel: '[id="1234567890"]', fp: sha, step: first, net_refs: [second], value };
    expect(sanitizeMetadata(data)).toEqual(data);
    expect(redact(data)).toEqual(data);
    expect(classifyValue('1234567890', { name: 'orderId' }).class).toBe('plain');
    expect(classifyValue('1234567890', { name: 'customerId' }).class).toBe('plain');
    expect(classifyValue('2026-12-03').class).toBe('plain');
  });

  it('очищает исходную запись прежних версий правил перед построением файлов', () => {
    const basis = { v: 1, session: first, process: 'fixture', tab: 1, window: 1, take: 1, nav: 'n1',
      frame: 'f0', surface: 'top', dropped: null } as const;
    const events: TraceEvent[] = [
      { ...basis, id: first, seq: 1, ts: 1, type: 'annotate', data: { text: 'Проверка' } },
      { ...basis, id: second, seq: 2, ts: 2, type: 'notification',
        data: { kind: 'alert', change: 'changed', visible: true, step: first, text: phrase } },
      { ...basis, id: '018f0000-0000-7000-8000-000000000003', seq: 3, ts: 3, type: 'state', data: {
        step: first, url_before: '', url_after: '', appeared: [], disappeared: [], net_refs: [], truncated: false, settled_ms: 10,
        changed: [{ sig: 'sha1:' + '1'.repeat(40), before: 'Ожидание', after: JSON.stringify({ text: phrase }) }],
      } },
    ];
    for (const version of [1, 2, 3, 4, 5, 6, RULES_VERSION] as const) {
      const { files } = derive(events, version);
      for (const file of Object.values(files)) for (const marker of [phone, email, token]) expect(file).not.toContain(marker);
      expect(files['steps.json']).toContain(projected);
    }
    expect(events[1]!.data.text).toBe(phrase);
  });
});
