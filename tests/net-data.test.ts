import { describe, expect, it } from 'vitest';
import { isExactRequestUrl, isWireNetwork, networkRecords, responseHeaders, textBody, xhrJsonBody } from '../src/capture/net-data.js';
import type { WireNetwork } from '../src/capture/net-data.js';

function packet(overrides: Partial<WireNetwork> = {}): WireNetwork {
  return {
    kind: 'fetch', method: 'GET', url: 'https://api.example.test/items?id=42', status: 200,
    started: 1_000, duration: 20, request: null, response: null, losses: [], ...overrides,
  };
}

function netData(input: WireNetwork): Record<string, unknown> {
  const record = networkRecords(input).find((entry) => entry.type === 'net');
  if (!record) throw new Error('Expected a network record');
  return record.data;
}

describe('network evidence', () => {
  it('сохраняет повторные параметры urlencoded в порядке отправки', () => {
    const records = networkRecords(packet({ method: 'POST', request: textBody(
      'filter=all&view=table&filter=recent&empty=&filter=all', 'application/x-www-form-urlencoded',
    ) }));
    expect(records[0]?.data.req_shape).toEqual(['filter[]', 'view', 'empty']);
    const request = records[0]?.values?.find(({ path }) => path.join('/') === 'body_values/req');
    expect(JSON.parse(request!.raw)).toEqual({ filter: ['all', 'recent', 'all'], view: 'table', empty: '' });
    expect(records.some(({ type }) => type === 'dropped')).toBe(false);
  });

  it('сохраняет только полученные статус и безопасные заголовки при остановке наблюдения', () => {
    const headers = responseHeaders('Text/Plain; charset=utf-8; private=fixture', '125');
    expect(headers).toEqual({ 'content-type': 'text/plain', 'content-length': 125 });
    expect(responseHeaders('text/fixture@example.test', '9e8')).toEqual({});
    const partial = packet({ headers, headersAt: 1_010, captureState: 'inflight', losses: ['net.inflight'] });
    expect(isWireNetwork(partial)).toBe(true);
    expect(netData(partial)).toMatchObject({ status: 200, capture_state: 'inflight', headers_at: 1_010,
      response_headers: headers, response_body_status: 'unavailable', transport_effect: 'read' });
    expect(isWireNetwork({ ...partial, headers: { 'set-cookie': 'fixture' } })).toBe(false);
    expect(isWireNetwork({ ...partial, status: null })).toBe(false);
    expect(isWireNetwork({ ...partial, headersAt: 1_021 })).toBe(false);
    expect(isWireNetwork({ ...partial, captureState: 'unknown' })).toBe(false);
  });

  it('снимает ограниченный снимок разобранного XHR JSON без вызова геттеров и toJSON страницы', () => {
    const value = { ok: true, rows: [{ id: 25 }], accessToken: 'credential-fixture',
      get label() { throw new Error('Вызван геттер страницы'); },
      toJSON() { throw new Error('Вызван сериализатор страницы'); },
      large: 'x'.repeat(1_000_000) };
    const body = xhrJsonBody(value);
    expect(body?.truncated).toBe(true);
    expect(body?.text).not.toContain('credential-fixture');
    expect(body?.text).not.toContain('accessToken');
    expect(body?.text?.length).toBeLessThan(160);
    const data = netData(packet({ response: body }));
    expect(data).toMatchObject({ response_body_status: 'truncated', res_shape: { ok: 'boolean', rows: [{ id: 'number' }] } });
    expect(netData(packet({ response: xhrJsonBody({ ok: true, rows: [{ id: 25 }] }) }))).toMatchObject({
      response_body_status: 'captured', res_shape: { ok: 'boolean', rows: [{ id: 'number' }] },
    });
    for (const primitive of [0, false, 'null', '']) {
      expect(netData(packet({ response: xhrJsonBody(primitive) })).response_body_status).toBe('captured');
    }
    expect(xhrJsonBody(null)).toBeNull();
    expect(netData(packet({ response: xhrJsonBody(null) })).response_body_status).toBe('unavailable');
  });

  it('distinguishes JSON null, empty, captured, invalid JSON, and a truncated body', () => {
    expect(netData(packet({ response: textBody('null', 'application/json') })).response_body_status).toBe('json_null');
    expect(netData(packet({ response: textBody('', 'application/json') })).response_body_status).toBe('empty');
    expect(netData(packet({ response: textBody('{"ok":true}', 'application/json') })).response_body_status).toBe('captured');

    const invalidRecords = networkRecords(packet({ response: textBody('{broken', 'application/json') }));
    expect(invalidRecords[0]?.data.response_body_status).toBe('unavailable');
    expect(invalidRecords[1]?.data).toMatchObject({ kind: 'net.response_body.partial', net: invalidRecords[0]?.id });

    const invalidRequestRecords = networkRecords(packet({ request: textBody('{broken', 'application/json') }));
    expect(invalidRequestRecords[1]?.data).toMatchObject({
      kind: 'net.request_body.partial', net: invalidRequestRecords[0]?.id,
    });

    const truncated = textBody('x'.repeat(100_000), 'text/plain');
    const truncatedRecords = networkRecords(packet({ response: truncated }));
    expect(truncatedRecords[0]?.data.response_body_status).toBe('truncated');
    expect(truncatedRecords[1]?.data).toMatchObject({ kind: 'net.response_body.partial', net: truncatedRecords[0]?.id });
  });

  it('uses source evidence for absent bodies and links capture losses to the network event', () => {
    expect(netData(packet({ responseOutcome: 'empty' })).response_body_status).toBe('empty');
    expect(netData(packet({ status: null, responseOutcome: 'empty' })).response_body_status).toBe('unavailable');
    expect(netData(packet({ responseOutcome: 'unavailable' })).response_body_status).toBe('unavailable');

    const records = networkRecords(packet({ losses: ['net.response_body.budget'], responseOutcome: 'unavailable' }));
    expect(records[1]?.data).toMatchObject({ kind: 'net.response_body.budget', net: records[0]?.id });
  });

  it('marks request URL exactness only when privacy filtering preserves the normalized URL', () => {
    const exact = 'https://api.example.test/items?id=42';
    expect(isExactRequestUrl(exact, exact)).toBe(true);
    expect(isExactRequestUrl('https://api.example.test/items?password=secret')).toBe(false);
    expect(isExactRequestUrl('https://user:pass@api.example.test/items')).toBe(false);
    expect(isExactRequestUrl('https://api.example.test/items#section')).toBe(false);
    expect(isExactRequestUrl('https://api.example.test/alice@example.test')).toBe(false);

    expect(netData(packet({ requestUrlExact: true })).request_url_exact).toBe(true);
    expect(netData(packet({ url: 'https://api.example.test/items?password=secret', requestUrlExact: true }))
      .request_url_exact).toBeUndefined();
  });

  it('validates the optional capture evidence fields on the wire', () => {
    expect(isWireNetwork(packet({ responseOutcome: 'unavailable', requestUrlExact: true }))).toBe(true);
    expect(isWireNetwork({ ...packet(), responseOutcome: 'captured' })).toBe(false);
  });
});
