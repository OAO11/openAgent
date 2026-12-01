import type { AppSettings } from "../settings";
import type { BackupApplyOutcome } from "./index";

// The desktop setter queues persistSettings(previous, normalizedNext). A native
// system-only restore has already committed; its state adoption is not another edit.
const committed = new WeakSet<AppSettings>();

export function adoptRestoredSystem(previous: AppSettings, patch: NonNullable<BackupApplyOutcome["systemOnlyPatch"]>): AppSettings {
  committed.add(previous);
  return { ...previous, system: { ...previous.system, ...patch } };
}

export function consumeRestoredSystem(previous: AppSettings): boolean {
  return committed.delete(previous);
}
