import type { ValueRef } from '../schema/events.js';

export interface ValueContext {
  readonly surface?: 'field' | 'clipboard' | 'header' | 'api' | 'url';
  readonly name?: string;
  readonly inputType?: string;
  readonly autocomplete?: string;
  readonly personalField?: boolean;
}

interface ValueClassification {
  readonly class: ValueRef['class'];
  readonly retainRaw: boolean;
}

const PRIVATE_HEADERS = new Set([
  'authorization', 'proxy-authorization', 'cookie', 'cookie2', 'set-cookie', 'set-cookie2',
]);
const credentialWords = new Set([
  'authorization', 'password', 'passwd', 'pass', 'passcode', 'pin', 'otp', 'token', 'jwt', 'secret',
  'cookie', 'cookie2', 'cookies', 'cookies2', 'credential', 'credentials', 'session', 'signature', 'sig',
  'samlresponse',
]);
const keyQualifiers = new Set(['access', 'api', 'auth', 'client', 'encryption', 'private', 'refresh', 'secret', 'session', 'signing']);
const PASSWORD_NAME = /(?:^|\W|_)(?:password|passwd)(?:$|\W|_)/i;
const PRIVATE_HEADER_TEXT = /(?:^|[^\w-])(?:authorization|proxy-authorization|cookie2?|set-cookie2?)[\t ]*[:=]/i;
const PASSWORD_ASSIGNMENT = /(?:^|[^\p{L}\p{N}_-])(?:password|passwd|пароль)[\t ]*[:=]/iu;
const CREDENTIAL_ASSIGNMENT = /(?:^|[\s{,;&"'?])([a-z][a-z\d_-]{1,47}(?:[\t ]+[a-z][a-z\d_-]{1,23}){0,2}|токен|секрет)["']?[\t ]*[:=][\t ]*['"]?\S/giu;
const PII_NAME = /(?:^|\W|_)(?:e?mail|phone|mobile|telephone|address|passport|ssn|surname|birthdate|first[\s_-]?name|last[\s_-]?name|full[\s_-]?name)(?:$|\W|_)/i;
const PERSONAL_NAME_LABEL = /^(?:name|(?:given|family|contact|customer|recipient|applicant|legal) name|date of birth|имя(?: и фамилия| (?:контакта|клиента|получателя))?|фамилия и имя|отчество|ф\.?\s*и\.?\s*о\.?|фамилия имя отчество|дата рождения)$/iu;
const PERSONAL_FIELD_LABEL = /(?:^|[^\p{L}\p{N}])(?:почта|телефон|паспорт|фамилия|фио|адрес)(?=$|[^\p{L}\p{N}])/iu;
const PII_AUTOCOMPLETE = /(?:^|\s)(?:name|(?:given|additional|family)-name|email|tel(?:-[\w-]+)?|street-address|address-line[1-3]|postal-code|bday(?:-\w+)?|cc-(?:name|number|exp(?:-month|-year)?))(?:$|\s)/i;
const SECRET_AUTOCOMPLETE = /(?:^|\s)(?:current-password|new-password|one-time-code|cc-csc)(?:$|\s)/i;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/i;
const TOKEN_TEXT = /\b(?:bearer|basic)\s+[A-Za-z0-9+/_=.-]{6,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\b(?:gh[pousr]_[a-z0-9]{16,}|github_pat_[a-z0-9_]{20,}|xox[baprs]-[a-z0-9-]{12,}|sk-[a-z0-9_-]{16,}|ya29\.[a-z0-9_-]{12,}|y[01]_[a-z0-9_-]{12,}|AQAD-[a-z0-9_-]{12,})/gi;
const EMAIL_TEXT = /[\p{L}\p{N}._%+'!#$&*\-/=^{}|~]{1,64}@[\p{L}\p{N}_-]{1,63}(?:\.[\p{L}\p{N}_-]{1,63})+/gu;
// Сохраняет прежнюю закрытую обработку нестандартных и заключённых в кавычки адресов.
const OTHER_EMAIL = /[^\s@]{1,64}@[^\s@.]{1,63}(?:\.[^\s@.]{1,63}){1,4}/u;
const PHONE_TEXT = /(?<![\p{L}\p{N}_+-])(?:(?:\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./](?:\d{4}|\d{2}))(?!\d)|(?:\+[ \u00a0]?)?\(?\d(?:[ \u00a0\t().-]{0,3}\d){6,14}(?![\p{L}\p{N}_-]))/gu;
const DATE_TEXT = /^(?:\d{4}[-./ ]\d{1,2}[-./ ]\d{1,2}|\d{1,2}[-./ ]\d{1,2}[-./ ](?:\d{2}|\d{4}))$/;
const IDENTIFIER = /(?:^|[^\p{L}\p{N}])(?:id|ids|testid|order|invoice|ticket|record|ref(?:erence)?|sku|version|build|заказ[а-я]*|заявк[а-я]*|артикул|верси[а-я]*)(?:[\s_-]*(?:id|no\.?|number))?[\s"'=#№:.-]*$/iu;
const PHONE_LABEL = /(?:phone|mobile|tel(?:ephone)?|call|телефон[а-я]*|позвон[а-я]*|звон[а-я]*)(?:[\s_-]+(?:number|is|me|at|back|мне|на|номер)){0,3}[\s"'=#:.-]*$/iu;
const STRUCTURAL_ID = /^(?:(?:vault:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|sha1:[0-9a-f]{40}|hmac:[0-9a-f]{64})$/i;
export const REDACTED = '[redacted]';

function redactPhones(raw: string, field: string): string {
  if (!/\d{2}/.test(raw) || STRUCTURAL_ID.test(raw)) return raw;
  const identifier = IDENTIFIER.test(field.replace(/([a-z0-9])([A-Z])/g, '$1 $2'));
  return raw.replace(PHONE_TEXT, (match: string, offset: number) => {
    if (match.startsWith('+') || match.includes('(')) return REDACTED;
    if (DATE_TEXT.test(match) || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(match)) return match;
    const preceding = raw.slice(Math.max(0, offset - 48), offset);
    if (PHONE_LABEL.test(preceding)) return REDACTED;
    if (identifier || IDENTIFIER.test(preceding)) return match;
    // В свободном тексте короткие номера требуют группировки или телефонной подписи.
    const digits = match.replace(/\D/g, '');
    if (digits.length !== match.length || raw.trim() === match || digits.length === 10 || digits.length === 11) return REDACTED;
    return match;
  });
}

/** Распознаёт составные имена полей учётных данных. */
export function isCredentialName(value: string): boolean {
  const normalized = value.trim()
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase();
  const words = normalized.split(/[^a-z0-9]+/).filter(Boolean);
  if (words.length === 0) return false;
  if (words.some((word) => credentialWords.has(word))) return true;
  if (words.length === 1 && words[0] === 'auth') return true;
  if (words.includes('key') && words.some((word) => keyQualifiers.has(word))) return true;
  if ((words.includes('auth') || words.includes('oauth'))
    && words.some((word) => ['code', 'verifier', 'state'].includes(word))) return true;
  if (words.includes('code') && words.includes('verifier')) return true;
  return false;
}

export function isPersonalFieldLabel(label: string): boolean {
  const words = label.trim().replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[\s_-]+/gu, ' ').replace(/[\s:*]+$/gu, '')
    .replace(/\s*\((?:optional|required|необязательно|обязательно)\)$/iu, '');
  return PII_NAME.test(words) || PERSONAL_FIELD_LABEL.test(words) || PERSONAL_NAME_LABEL.test(words);
}

function fieldClass(context: ValueContext): ValueClassification | null {
  if (!context.name && !context.inputType && !context.autocomplete && !context.personalField) return null;
  const name = context.name?.trim() ?? '';
  const inputType = context.inputType?.trim().toLowerCase();
  const words = name.replace(/([a-z0-9])([A-Z])/g, '$1 $2');
  const autocomplete = context.autocomplete ?? '';
  // Пароли и Authorization/Cookie не попадают в vault; остальные секреты доступны только через явное раскрытие.
  if (isPasswordField(words, inputType, autocomplete)
    || (context.surface === 'header' && PRIVATE_HEADERS.has(name.toLowerCase()))) {
    return { class: 'secret', retainRaw: false };
  }
  if (isCredentialName(words) || SECRET_AUTOCOMPLETE.test(autocomplete)) {
    return { class: 'secret', retainRaw: true };
  }
  if (inputType === 'email' || inputType === 'tel' || PII_NAME.test(words) || name.toLowerCase() === 'name'
    || PII_AUTOCOMPLETE.test(autocomplete) || context.personalField) {
    return { class: 'pii', retainRaw: true };
  }
  return null;
}

export function isPasswordField(name: string, type: string | undefined, autocomplete: string | undefined): boolean {
  return type === 'password' || PASSWORD_NAME.test(name.replace(/([a-z0-9])([A-Z])/g, '$1 $2'))
    || /(?:^|\s)(?:current|new)-password(?:$|\s)/i.test(autocomplete ?? '');
}

function forbiddenText(raw: string): boolean {
  return (raw.includes(':') || raw.includes('=')) && (PRIVATE_HEADER_TEXT.test(raw) || PASSWORD_ASSIGNMENT.test(raw));
}

function hasCredentialAssignment(raw: string): boolean {
  if (!raw.includes(':') && !raw.includes('=')) return false;
  for (const [, name] of raw.matchAll(CREDENTIAL_ASSIGNMENT)) {
    if (name && (isCredentialName(name) || /^(?:токен|секрет)$/iu.test(name))) return true;
  }
  return false;
}

export function classifyValue(raw: string, context: ValueContext = {}): ValueClassification {
  const field = fieldClass(context);
  if (field?.retainRaw === false || forbiddenText(raw)) return { class: 'secret', retainRaw: false };
  TOKEN_TEXT.lastIndex = 0;
  if (field?.class === 'secret' || (raw.includes('-----') && PRIVATE_KEY.test(raw)) || TOKEN_TEXT.test(raw)
    || hasCredentialAssignment(raw)) return { class: 'secret', retainRaw: true };
  if (field?.class === 'pii' || (raw.includes('@') && OTHER_EMAIL.test(raw)) || redactPhones(raw, context.name ?? '') !== raw) {
    return { class: 'pii', retainRaw: true };
  }
  return { class: 'plain', retainRaw: true };
}

/** Убирает личные значения из открытой фразы до усечения и сериализации. */
export function redactText(raw: string, context: ValueContext = {}): string {
  if (fieldClass(context) || forbiddenText(raw) || (raw.includes('-----') && PRIVATE_KEY.test(raw)) || hasCredentialAssignment(raw)) return REDACTED;
  const tokens = raw.replace(TOKEN_TEXT, REDACTED);
  const emails = tokens.includes('@') ? tokens.replace(EMAIL_TEXT, REDACTED) : tokens;
  if (emails.includes('@') && OTHER_EMAIL.test(emails)) return REDACTED;
  return redactPhones(emails, context.name ?? '');
}
