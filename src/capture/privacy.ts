import { classifyValue } from '../core/privacy.js';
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
const credentialKey = /^(?:authorization|proxy[-_]?authorization|(?:set[-_]?)?cookies?2?|(?:user[-_]?)?pass(?:word|wd)?|client[-_]?secret|(?:access[-_]?|refresh[-_]?|id[-_]?)?token|api[-_]?key|credential(?:s)?|session(?:[-_]?id)?|signature|sig|x[-_]?(?:amz|goog)[-_].+|samlresponse|oauth[-_]?code|otp|code[-_]?verifier)$/i;
const personalKey = /^(?:email|phone|mobile|full[-_]?name|first[-_]?name|last[-_]?name|passport|ssn|address)$/i;
const hidden = '[redacted]';

export function isCredentialKey(key: string): boolean {
  return credentialKey.test(key.trim());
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

/** Гигиена открытых метаданных, включая события более поздних версий. */
export function sanitizeMetadata(value: JsonValue): JsonValue {
  if (typeof value === 'string') {
    if (/^https?:\/\//i.test(value)) return safeUrl(value);
    return classifyValue(value).class === 'plain' ? value : hidden;
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sanitizeMetadata);
  // В якорях sig — подпись DOM, а в URL и телах тот же ключ может быть секретом.
  const anchor = typeof value.sig === 'string' && (typeof value.kind === 'string' || (Object.hasOwn(value, 'before') && Object.hasOwn(value, 'after')));
  return Object.fromEntries(Object.entries(value).filter(([key]) => (key === 'sig' && anchor) || !isCredentialKey(key)).map(([key, item]) => [
    key,
    personalKey.test(key) && typeof item === 'string' ? hidden : sanitizeMetadata(item),
  ]));
}
