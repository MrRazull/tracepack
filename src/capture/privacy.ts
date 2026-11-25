import { classifyValue, isCredentialName } from '../core/privacy.js';
import { isElementFingerprint, isStateData } from '../schema/events.js';
import type { JsonValue } from '../schema/events.js';

const deniedSuffixes = [
  'sberbank.ru', 'sber.ru', 'tbank.ru', 'tinkoff.ru', 'alfabank.ru', 'vtb.ru', 'gazprombank.ru',
  'raiffeisen.ru', 'bankofamerica.com', 'chase.com', 'wellsfargo.com', 'citi.com', 'hsbc.com',
  'capitalone.com', 'revolut.com', 'wise.com', 'stripe.com', 'paypal.com', 'checkout.com',
  'squareup.com', 'adyen.com', 'yookassa.ru', 'yoomoney.ru', 'pay.yandex.ru', 'qiwi.com',
  'nhs.uk', 'mychart.com', 'epic.com', 'zocdoc.com', 'healthcare.gov', 'medlineplus.gov',
  'gosuslugi.ru', 'emias.info', 'sberhealth.ru', 'docdoc.ru', 'doctolib.fr',
];
const deniedLabel = /(?:^|[.-])(?:bank(?:ing)?|payments?|checkout|billing|medical|medicine|clinic|hospital|mychart)(?=[.-]|$)/i;
const personalKey = /^(?:email|phone|mobile|full[-_]?name|first[-_]?name|last[-_]?name|passport|ssn|address)$/i;
const hidden = '[redacted]';

export function isCredentialKey(key: string): boolean {
  return isCredentialName(key);
}

export function allowsCapture(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    const host = hostname.toLowerCase().replace(/\.$/, '');
    return (protocol === 'https:' || protocol === 'http:') && !deniedLabel.test(host)
      && !deniedSuffixes.some((domain) => host === domain || host.endsWith('.' + domain));
  } catch {
    return false;
  }
}

export function safeText(value: string, max = 192): string {
  const short = value.slice(0, max * 2).replace(/\s+/gu, ' ').trim();
  return classifyValue(short).class === 'plain' ? short.slice(0, max) : hidden;
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

export function safeUrl(input: string, base?: string): string {
  try {
    const url = new URL(input, base);
    if (!allowsCapture(url.href)) return '';
    const keep = new URLSearchParams();
    const authorizationFlow = /(?:oauth|authorize|callback|signin|login)/i.test(url.pathname);
    for (const [key, value] of url.searchParams) {
      if (isCredentialKey(key) || personalKey.test(key) || (authorizationFlow && /^(code|state)$/i.test(key))) continue;
      const classification = classifyValue(value, { surface: 'url', name: key });
      if (classification.class === 'plain' && !/https?:|[\r\n]/i.test(value) && key.length <= 64 && value.length <= 96) {
        keep.append(key, value);
      }
    }
    const segment = (part: string): string => {
      const clear = decode(part);
      return (classifyValue(clear).class === 'plain' && clear.length < 128) ? part : encodeURIComponent(hidden);
    };
    const pathname = url.pathname.split('/').map(segment).join('/');
    const query = keep.toString();
    const hash = /^#\/[\w/.-]{1,120}$/.test(url.hash) ? url.hash.split('/').map(segment).join('/') : '';
    if (url.origin.length + pathname.length > 384) return url.origin + '/';
    return url.origin + pathname + (query && query.length <= 160 ? '?' + query : '') + hash;
  } catch {
    return '';
  }
}

type MetadataContext = 'normal' | 'element-name' | 'element-attrs' | 'element-anchors' | 'element-anchor'
  | 'state-changed' | 'state-anchor' | 'structural-sig';

function isRecord(value: JsonValue): value is Record<string, JsonValue> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isElementAnchor(value: JsonValue): boolean {
  return isRecord(value) && typeof value.kind === 'string' && typeof value.sig === 'string';
}

function isStateChangedAnchor(value: JsonValue): boolean {
  return isRecord(value) && typeof value.sig === 'string' && Object.hasOwn(value, 'before') && Object.hasOwn(value, 'after');
}

function sanitize(value: JsonValue, field = '', context: MetadataContext = 'normal'): JsonValue {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return safeUrl(value);
    const structuralText = context === 'element-name' || context === 'element-attrs' || context === 'structural-sig';
    const classification = structuralText ? classifyValue(value) : classifyValue(value, { name: field });
    return classification.class === 'plain' ? value : hidden;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    if (context === 'element-anchors') return value.map((item) => sanitize(item, field, 'element-anchor'));
    if (context === 'state-changed') return value.map((item) => sanitize(item, field, 'state-anchor'));
    return value.map((item) => sanitize(item, field, context));
  }

  const element = isElementFingerprint(value);
  const state = isStateData(value);
  const structuralSig = (context === 'element-anchor' && isElementAnchor(value))
    || (context === 'state-anchor' && isStateChangedAnchor(value));
  return Object.fromEntries(Object.entries(value).filter(([key]) =>
    !(isCredentialKey(key) && !(key === 'sig' && structuralSig))).map(([key, item]) => {
    const childContext: MetadataContext = key === 'sig' && structuralSig ? 'structural-sig'
      : element && key === 'name' ? 'element-name'
      : element && key === 'attrs' ? 'element-attrs'
      : element && key === 'anchors' ? 'element-anchors'
      : state && key === 'changed' ? 'state-changed'
      : context === 'element-attrs' ? 'element-attrs'
      : 'normal';
    const sanitized = sanitize(item, key, childContext);
    return [key, personalKey.test(key) && typeof item === 'string' && childContext === 'normal' ? hidden : sanitized];
  }));
}

/** Гигиена открытых метаданных, включая события более поздних версий. */
export function sanitizeMetadata(value: JsonValue): JsonValue {
  return sanitize(value);
}
