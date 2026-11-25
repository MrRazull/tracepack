import { describe, expect, it } from 'vitest';
import { isExactRequestUrl, isWireNetwork, networkRecords, textBody } from '../src/capture/net-data.js';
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
