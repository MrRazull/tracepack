import { openDatabase } from './db.js';
import { createEventLog, purgeSessionRaw } from './log.js';
import type { EventLog } from './log.js';
import { createVault } from './vault.js';
import type { Vault } from './vault.js';

export { assertArtifactBudget, CAPTURE_LIMITS, CaptureBudget } from './budget.js';
export type { BudgetDecision, BudgetSample, OptionalCapture } from './budget.js';
export { createUuidV7, uuidv7 } from './ids.js';
export { makeDroppedEvent } from './log.js';
export type { AppendItem, AppendReceipt, EventLog, EventPosition, ReadSessionOptions } from './log.js';
export type { ValueContext } from './privacy.js';
export type { PreparedValue, RawValueInput, Vault } from './vault.js';

export interface TracepackCore {
  readonly log: EventLog;
  readonly vault: Vault;
  close(): void;
}

export async function openTracepackCore(): Promise<TracepackCore> {
  const db = await openDatabase();
  const { vault, staged } = createVault(db, (session) => purgeSessionRaw(db, session));
  const log = createEventLog(db, staged);
  return Object.freeze({ log, vault, close: () => db.close() });
}
