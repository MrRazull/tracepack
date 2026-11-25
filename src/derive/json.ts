import type { JsonObject, JsonValue } from '../schema/events.js';

export function jsonObject(value: JsonValue | undefined): JsonObject | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
}

function canonical(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key]!) ]));
  }
  return value;
}

export function stableJson(value: JsonValue): string {
  return JSON.stringify(canonical(value));
}

const encoder = new TextEncoder();
export function byteSize(value: string): number {
  return encoder.encode(value).byteLength;
}
