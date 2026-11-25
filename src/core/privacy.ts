import type { ValueRef } from '../schema/events.js';

export interface ValueContext {
  readonly surface?: 'field' | 'clipboard' | 'header' | 'api' | 'url';
  readonly name?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
}

interface ValueClassification {
  readonly class: ValueRef['class'];
  readonly retainRaw: boolean;
}

const PRIVATE_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'cookie2', 'set-cookie', 'set-cookie2',
]);
const SECRET_NAME = /(?:^|\W|_)(?:password|passwd|passcode|pin|otp|token|secret|auth(?:orization)?|cookie|api[\s_-]?key)(?:$|\W|_)/i;
const PASSWORD_NAME = /(?:^|\W|_)(?:password|passwd)(?:$|\W|_)/i;
const PRIVATE_HEADER_TEXT = /(?:^|[\r\n])[\t ]*(?:authorization|proxy-authorization|cookie2?|set-cookie2?)[\t ]*:/i;
const PII_NAME = /(?:^|\W|_)(?:e?mail|phone|mobile|telephone|address|passport|ssn|surname|birthdate|first[\s_-]?name|last[\s_-]?name|full[\s_-]?name)(?:$|\W|_)/i;
const PII_AUTOCOMPLETE = /(?:^|\s)(?:name|(?:given|additional|family)-name|email|tel(?:-[\w-]+)?|street-address|address-line[1-3]|postal-code|bday(?:-\w+)?|cc-(?:name|number|exp(?:-month|-year)?))(?:$|\s)/i;
const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code|cc-csc)(?:$|\s)/i;
const SECRET_TEXT = /\b(?:bearer|basic)\s+[A-Za-z0-9+/_=.-]{6,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const TOKEN_TEXT = /\b(?:gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{12,}|sk-[a-z0-9_-]{16,}|ya29\.[a-z0-9_-]{12,}|y[01]_[a-z0-9_-]{12,}|AQAD-[a-z0-9_-]{12,})/i;
const EMAIL_TEXT = /[^\s@]{1,64}@[^\s@.]{1,63}(?:\.[^\s@.]{1,63}){1,4}/u;
const PHONE_TEXT = /^\+?[\d(). -]{7,25}$/;

export function classifyValue(raw: string, context: ValueContext = {}): ValueClassification {
  const name = context.name?.trim() ?? '';
  const inputType = context.inputType?.trim().toLowerCase();
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const autocomplete = context.autocomplete ?? '';
  if (inputType === 'password' || PASSWORD_NAME.test(words) || /(?:^|\s)(?:current|new)-password(?:$|\s)/i.test(autocomplete)
    || (context.surface === 'header' && PRIVATE_HEADERS.has(name.toLowerCase())) || PRIVATE_HEADER_TEXT.test(raw)) {
    return { class: 'secret', retainRaw: false };
  }
  if (SECRET_NAME.test(words) || SECRET_AUTOCOMPLETE.test(autocomplete) || SECRET_TEXT.test(raw) || TOKEN_TEXT.test(raw)) {
    return { class: 'secret', retainRaw: true };
  }
  const possiblePhone = PHONE_TEXT.test(raw.trim()) && raw.replace(/\D/g, '').length >= 7;
  if (inputType === 'email' || inputType === 'tel' || PII_NAME.test(words) || name.toLowerCase() === 'name'
    || PII_AUTOCOMPLETE.test(autocomplete) || (raw.includes('@') && EMAIL_TEXT.test(raw)) || possiblePhone) {
    return { class: 'pii', retainRaw: true };
  }
  return { class: 'plain', retainRaw: true };
}
