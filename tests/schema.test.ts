import { readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import type { AnySchema } from "ajv";
import {
  isEventDraft,
  isTraceEvent,
  isUuidV7,
  isValueRef,
  type JsonValue,
  type TraceEvent,
  type ValueRef,
} from "../src/schema/events.js";

const schemaUrl = new URL("../src/schema/events.schema.json", import.meta.url);
const schema = JSON.parse(readFileSync(schemaUrl, "utf8")) as AnySchema;
const ajv = new Ajv2020({ allErrors: true, strict: true, strictTypes: false });
const validateSchema = ajv.compile(schema);

const goldenTraceNames = [
  "clipboard-tabs.json",
  "spa-api-form.json",
  "dashboard-filters.json",
] as const;

function readFixture(name: string): unknown {
  const url = new URL(`./fixtures/traces/${name}`, import.meta.url);
  return JSON.parse(readFileSync(url, "utf8")) as unknown;
}

function readGoldenTrace(name: (typeof goldenTraceNames)[number]): TraceEvent[] {
  const fixture = readFixture(name);
  if (!Array.isArray(fixture) || !fixture.every(isTraceEvent)) {
    throw new Error(`Синтетическая трасса ${name} содержит событие с неверным конвертом`);
  }
  return fixture;
}

function schemaAccepts(value: unknown): boolean {
  return validateSchema(value) === true;
}

function asJsonObject(value: JsonValue | undefined): Record<string, JsonValue> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value;
}

describe("Схема Tracepack v1 и проверки конверта", () => {
  it("принимает события трёх эталонных синтетических трасс", () => {
    for (const name of goldenTraceNames) {
      const trace = readGoldenTrace(name);
      expect(trace.length).toBeGreaterThan(0);
      expect(trace.every((event) => schemaAccepts(event)), ajv.errorsText(validateSchema.errors)).toBe(true);
      expect(trace[0]?.type).toBe("session.start");
      expect(trace.at(-1)?.type).toBe("session.stop");

      const sequences = trace.map((event) => event.seq);
      expect(sequences).toEqual(Array.from({ length: trace.length }, (_, index) => index));
      expect(trace.every((event) => isUuidV7(event.id))).toBe(true);
    }
  });

  it("различает черновик и сохранённое событие и сохраняет открытые поля", () => {
    const click = readGoldenTrace("clipboard-tabs.json").find((event) => event.type === "click");
    expect(click).toBeDefined();
    if (click === undefined) return;

    const { seq: _seq, ...draft } = click;
    expect(isEventDraft(draft)).toBe(true);
    expect(isTraceEvent(draft)).toBe(false);
    expect(isEventDraft({ ...draft, seq: 0 })).toBe(false);

    const extendedDraft = {
      ...draft,
      extension_meta: { future: true, labels: ["kept", 4] },
    };
    expect(isEventDraft(extendedDraft)).toBe(true);
    expect(schemaAccepts(extendedDraft)).toBe(true);
    expect(extendedDraft.extension_meta).toEqual({ future: true, labels: ["kept", 4] });

    const valueRef: ValueRef = {
      raw_ref: null,
      hash: `hmac:${"a".repeat(64)}`,
      class: "plain",
      len: 0,
      origin: { kind: "unknown" },
    };
    const jsonValue: JsonValue = { value: valueRef };
    expect(jsonValue).toEqual({ value: valueRef });
  });

  it("читает будущие версии и неизвестные типы через совместимый конверт", () => {
    const future = readFixture("future-v2-event.json");
    expect(isTraceEvent(future)).toBe(true);
    expect(schemaAccepts(future)).toBe(true);
    if (!isTraceEvent(future)) return;
    expect(future.v).toBe(2);
    expect(future.type).toBe("derive.annotation");
    expect(future.derive_meta).toEqual({ model: "fixture", revision: 2 });

    const dataWithKnownLookingKeys = {
      ...future,
      data: { value: "future-owned string", element: { version: 2, opaque: true } },
    };
    expect(isTraceEvent(dataWithKnownLookingKeys)).toBe(true);
    expect(schemaAccepts(dataWithKnownLookingKeys)).toBe(true);
    expect(dataWithKnownLookingKeys.data.value).toBe("future-owned string");

    const futureClickWithoutTarget = { ...future, type: "click", data: {} };
    expect(isTraceEvent(futureClickWithoutTarget)).toBe(false);
    expect(schemaAccepts(futureClickWithoutTarget)).toBe(false);
  });

  it("проверяет инварианты dropped и метаданных значения", () => {
    const base = readGoldenTrace("clipboard-tabs.json")[0];
    expect(base).toBeDefined();
    if (base === undefined) return;

    const zeroDrop = {
      ...base,
      type: "dropped",
      dropped: { count: 0, kind: "buffer" },
      data: { count: 0, kind: "buffer", context: { tab: 1 } },
    };
    expect(isTraceEvent(zeroDrop)).toBe(true);
    expect(schemaAccepts(zeroDrop)).toBe(true);

    const mismatchedDrop = {
      ...zeroDrop,
      dropped: { count: 1, kind: "buffer" },
    };
    expect(isTraceEvent(mismatchedDrop)).toBe(false);
    // Равенство двух полей проверяет валидатор событий.
    expect(schemaAccepts(mismatchedDrop)).toBe(true);

    const validValue: ValueRef = {
      raw_ref: null,
      hash: `hmac:${"b".repeat(64)}`,
      class: "plain",
      len: 1,
      origin: { kind: "typed" },
    };
    expect(isValueRef(validValue)).toBe(true);
    expect(isValueRef({ ...validValue, class: ["plain"] })).toBe(false);
    expect(isValueRef({ ...validValue, hash: "hmac:short" })).toBe(false);
  });

  it("читает новые уведомления и необязательные метаданные ответа в конверте v1", () => {
    const trace = readGoldenTrace("spa-api-form.json");
    const network = trace.find((event) => event.type === "net")!;
    const click = trace.find((event) => event.type === "click")!;
    const notification = { ...click, type: "notification", data: {
      step: click.id, kind: "status", change: "changed", visible: null, text: "Сохранено", future_field: { keep: true },
    } };
    const enriched = { ...network, data: { ...network.data, response_body_status: "json_null", request_url_exact: true } };
    for (const event of [network, enriched, notification]) {
      expect(schemaAccepts(event)).toBe(true);
      expect(isTraceEvent(event)).toBe(true);
    }
    for (const event of [
      { ...enriched, data: { ...enriched.data, response_body_status: "?" } },
      { ...enriched, data: { ...enriched.data, request_url_exact: 1 } },
      { ...notification, data: { ...notification.data, step: "?" } },
      { ...notification, data: { ...notification.data, text: "😀".repeat(161) } },
    ]) {
      expect(schemaAccepts(event)).toBe(false);
      expect(isTraceEvent(event)).toBe(false);
    }
  });

  it("проверяет размер state и суммарное число якорей", () => {
    const state = readGoldenTrace("dashboard-filters.json").find((event) => event.type === "state");
    expect(state).toBeDefined();
    if (state === undefined) return;

    const changed = state.data.changed;
    expect(Array.isArray(changed)).toBe(true);
    if (!Array.isArray(changed)) return;

    const overAnchorCap = {
      ...state,
      data: {
        ...state.data,
        appeared: Array.from({ length: 10 }, (_, index) => `anchor-${index}`),
        changed: [
          ...changed,
          ...Array.from({ length: 5 }, (_, index) => ({ sig: `changed-${index}`, before: null, after: index })),
        ],
      },
    };
    expect(isTraceEvent(overAnchorCap)).toBe(false);
    expect(schemaAccepts(overAnchorCap)).toBe(true);

    const overByteCap = {
      ...state,
      data: { ...state.data, note: "x".repeat(3000) },
    };
    expect(isTraceEvent(overByteCap)).toBe(false);
    expect(schemaAccepts(overByteCap)).toBe(true);
  });

  it("связывает постусловия и запросы с предшествующими действиями", () => {
    for (const name of goldenTraceNames) {
      const trace = readGoldenTrace(name);
      for (const [index, event] of trace.entries()) {
        const earlier = trace.slice(0, index);
        if (event.type === "state") {
          const step = earlier.find((candidate) => candidate.id === event.data.step);
          expect(["click", "input", "select", "submit", "key", "clipboard.paste"]).toContain(step?.type);
          const networkIds = earlier.filter((candidate) => candidate.type === "net").map((candidate) => candidate.id);
          expect(networkIds).toEqual(expect.arrayContaining(event.data.net_refs as string[]));
        }

        if (event.type === "net") {
          const initiatorData = asJsonObject(event.data.initiator);
          if (initiatorData === null) continue;
          const initiatorId = initiatorData.event;
          if (typeof initiatorId !== "string") {
            throw new Error("У сетевого события отсутствует UUID действия-инициатора");
          }
          const initiatingEvent = earlier.find((candidate) => candidate.id === initiatorId);
          expect(["click", "input", "select", "submit", "key"]).toContain(initiatingEvent?.type);
        }
      }
    }
  });

  it("сохраняет происхождение вставки и отпечаток источника при переходе между вкладками", () => {
    const trace = readGoldenTrace("clipboard-tabs.json");
    const copy = trace.find((event) => event.type === "clipboard.copy");
    const paste = trace.find((event) => event.type === "clipboard.paste");
    const link = trace.find((event) => event.type === "tab.link");
    if (!copy || !paste || !link) throw new Error("События переноса значения отсутствуют");
    const copied = copy.data.value;
    const pasted = paste.data.value;
    if (!isValueRef(copied) || !isValueRef(pasted)) throw new Error("Метаданные значения отсутствуют");

    expect(copy.tab).not.toBe(paste.tab);
    expect(link.data).toMatchObject({ source_tab: copy.tab, target_tab: paste.tab, source_event: copy.id });
    expect(pasted.hash).toBe(copied.hash);
    expect(pasted.origin).toMatchObject({
      kind: "clipboard", from: { tab: copy.tab, event: copy.id, el_fp: asJsonObject(copy.data.element)?.fp },
    });
  });
});
