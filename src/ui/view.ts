import { CONTROL_CHANNEL } from '../capture/protocol.js';

export function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error('Элемент интерфейса не найден.');
  return element as T;
}

async function send<T>(op: string, fields: Record<string, unknown>): Promise<T> {
  const reply = await chrome.runtime.sendMessage({ channel: CONTROL_CHANNEL, op, ...fields }) as
    { ok: boolean; value?: T; error?: string } | undefined;
  if (!reply?.ok) throw new Error(reply?.error ?? 'Связь с воркером прервана.');
  return reply.value as T;
}

// Ограничиваем ожидание только для чтения. Запись и экспорт нельзя повторять
// по таймауту, пока воркер может ещё выполнять исходную команду.
export async function request<T>(op: string, fields: Record<string, unknown> = {}): Promise<T> {
  const pending = send<T>(op, fields);
  if (!['status', 'history', 'snapshots', 'revisions', 'references', 'field-texts', 'field-preview'].includes(op)) return pending;
  const delay = op === 'status' ? 6000 : ['references', 'field-texts', 'field-preview'].includes(op) ? 30_000 : 12_000;
  let deadline: number | undefined;
  const timeout = new Promise<never>((_, reject) => {
    deadline = window.setTimeout(() => reject(new Error('Время ожидания истекло. Повторите запрос.')), delay);
  });
  try { return await Promise.race([pending, timeout]); }
  finally { window.clearTimeout(deadline); }
}

// Повторный опрос не должен заставлять диктор объявлять тот же статус.
export function setText(element: HTMLElement, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

export function hint(element: HTMLElement, text: string): void {
  setText(element, text);
  element.hidden = !text;
}

const notice = byId('notice');

export function announce(anchor: HTMLElement, text: string, error = false): void {
  anchor.after(notice);
  notice.dataset.error = String(error);
  hint(notice, text);
  if (error) notice.scrollIntoView({ block: 'nearest' });
}

export function clearNotice(): void {
  hint(notice, '');
}
