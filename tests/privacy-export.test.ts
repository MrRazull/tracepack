import { describe, expect, it } from 'vitest';
import { isCredentialKey, safeUrl, sanitizeMetadata } from '../src/capture/privacy.js';
import { classifyValue } from '../src/core/privacy.js';
import { repairBundle } from '../src/derive/repair.js';
import { redactEvent } from '../src/derive/redact.js';
import { isTraceEvent } from '../src/schema/events.js';
import type { TraceEvent } from '../src/schema/events.js';

const uuid = '018f0000-0000-7000-8000-000000000001';
const session = '018f0000-0000-7000-8000-000000000002';
const syntheticSecret = 'SYNTHETIC_SIG_ABC123';
const syntheticPerson = 'SYNTH PERSON RED';
const domSig = 'sha1:' + 'a'.repeat(40);
const fingerprint = {
  tag: 'button', role: 'button', name: 'Save order', text: null,
  attrs: { id: 'save-order', name: 'customer' }, path: '#save-order',
  anchors: [{ kind: 'role', sig: domSig }], shadow: [], frame_chain: ['f0'],
  rect: [0, 0, 10, 10] as [number, number, number, number],
  neighbors: { label: 'Order', prev_text: null }, candidates: [], fp: 'sha1:' + 'b'.repeat(40),
};
const state = {
  step: uuid, url_before: 'https://tracepack.test/orders?filter=open', url_after: 'https://tracepack.test/orders?filter=done',
  appeared: [], disappeared: [], changed: [{ sig: 'sha1:' + 'c'.repeat(40), before: 'pending', after: 'complete' }],
  settled_ms: 0, net_refs: [], truncated: false,
};

function event(): TraceEvent {
  return {
    v: 1, id: uuid, ts: 1_730_000_000_000, session, process: 'synthetic-process', take: 1, tab: 1, window: 1,
    frame: 'f0', nav: 'synthetic-nav', surface: 'top', type: 'annotate',
    data: {
      kind: 'payment', sig: syntheticSecret, name: syntheticPerson,
      element: fingerprint, state,
      drag: { source: { ...fingerprint, name: 'Source row' }, target: { ...fingerprint, name: 'Drop zone' } },
      custom_payload: { future_field: 'keep-unknown', kind: 'payment', sig: syntheticSecret },
    },
    dropped: null, seq: 1,
  };
}

describe('Privacy rules for capture and export', () => {
  it.each(['API key: example-only', 'token=example-only', 'Cookie=session-example', 'токен: пример'])(
    'защищает запись реквизита в обычном тексте (%s)', (sample) => {
      expect(classifyValue(sample).class).toBe('secret');
      expect(sanitizeMetadata({ text: sample })).toEqual({ text: '[redacted]' });
    },
  );

  it('recognizes credential aliases without matching generic keys', () => {
    for (const key of [
      'auth', 'authorization_code', 'session_key', 'password_reset_token', 'jwt', 'oauth_token',
      'clientSecret', 'set-cookie2', 'code_verifier', 'apiKey', 'sessionId',
    ]) expect(isCredentialKey(key), key).toBe(true);
    for (const key of ['auth', 'authorization_code', 'session_key', 'password_reset_token', 'jwt', 'oauth_token']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).class, key).toBe('secret');
    }
    for (const key of ['auth', 'authorization_code', 'session_key', 'jwt', 'oauth_token', 'clientSecret']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).retainRaw, key).toBe(true);
    }
    for (const key of ['password', 'password_reset_token']) {
      expect(classifyValue('SYNTHETIC_VALUE', { name: key }).retainRaw, key).toBe(false);
    }
    expect(classifyValue('SYNTHETIC_VALUE', { surface: 'header', name: 'authorization' }).retainRaw).toBe(false);
    expect(classifyValue('SYNTHETIC_VALUE', { surface: 'header', name: 'cookie' }).retainRaw).toBe(false);
    expect(classifyValue('Bearer SYNTHETIC_TOKEN_VALUE', {}).retainRaw).toBe(true);

    for (const key of ['key', 'username', 'request_key', 'sort', 'filter', 'authType', 'author']) {
      expect(isCredentialKey(key), key).toBe(false);
      expect(classifyValue('ordinary filter', { name: key }).class, key).toBe('plain');
    }
  });

  it('removes credential query values while keeping ordinary route filters', () => {
    const url = safeUrl('https://tracepack.test/orders?filter=status%3Aopen&sort=name'
      + '&auth=synthetic-auth&authorization_code=synthetic-code&session_key=synthetic-session'
      + '&password_reset_token=synthetic-reset&jwt=synthetic-jwt&oauth_token=synthetic-oauth');

    expect(url).toBe('https://tracepack.test/orders?filter=status%3Aopen&sort=name');
    expect(url).not.toContain('synthetic-');
  });

  it('keeps unknown JSON keys and structural DOM/state names and signatures', () => {
    const sanitized = sanitizeMetadata({
      kind: 'payment', sig: syntheticSecret, name: syntheticPerson,
      custom_payload: { future_field: 'keep-unknown', kind: 'payment', sig: syntheticSecret },
      element: fingerprint, state,
      drag: { source: { ...fingerprint, name: 'Source row' }, target: { ...fingerprint, name: 'Drop zone' } },
    });

    expect(sanitized).not.toHaveProperty('sig');
    expect(sanitized).toMatchObject({
      name: '[redacted]',
      custom_payload: { future_field: 'keep-unknown', kind: 'payment' },
      element: { name: 'Save order', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      state: { changed: [{ sig: 'sha1:' + 'c'.repeat(40) }] },
      drag: {
        source: { name: 'Source row', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
        target: { name: 'Drop zone', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      },
    });
  });

  it('redacts generic name and signature fields but retains DOM locator evidence', () => {
    const clean = redactEvent(event());

    expect(clean.data.sig).toBe('[redacted]');
    expect(clean.data.name).toBe('[redacted]');
    expect(clean.data.custom_payload).toEqual({ future_field: 'keep-unknown', kind: 'payment', sig: '[redacted]' });
    expect((clean.data.element as typeof fingerprint).name).toBe('Save order');
    expect((clean.data.element as typeof fingerprint).attrs.name).toBe('customer');
    expect((clean.data.element as typeof fingerprint).anchors[0]?.sig).toBe(domSig);
    expect((clean.data.state as typeof state).changed[0]?.sig).toBe('sha1:' + 'c'.repeat(40));
    expect(clean.data.drag).toMatchObject({
      source: { name: 'Source row', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
      target: { name: 'Drop zone', attrs: { name: 'customer' }, anchors: [{ sig: domSig }] },
    });
    expect(clean.session).toBe(session);
  });

  it('keeps the password-key guard for legacy key events', () => {
    const legacy: TraceEvent = { ...event(), type: 'key', data: {
      key: 'SYNTHETIC_PASSWORD_KEY', code: 'SYNTHETIC_PASSWORD_CODE', privacy: { password: true },
    } };
    expect(isTraceEvent(legacy)).toBe(true);

    const clean = redactEvent(legacy);
    expect(clean.data.key).toBe('[redacted]');
    expect(clean.data.code).toBe('');
  });

  it('does not put synthetic person or credential values into a repair export', () => {
    const output = repairBundle([event()], {
      step: uuid,
      expected: { kind: 'payment', sig: syntheticSecret, name: syntheticPerson },
      actual: { kind: 'payment', sig: syntheticSecret, name: syntheticPerson },
      network: [],
    });
    const parsed = JSON.parse(output) as { locator: { name: string; anchors: { sig: string }[] } };

    expect(output).not.toContain(syntheticSecret);
    expect(output).not.toContain(syntheticPerson);
    expect(parsed.locator.name).toBe('Save order');
    expect(parsed.locator.anchors[0]?.sig).toBe(domSig);
  });
});
