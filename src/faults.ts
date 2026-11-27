// Deterministic crash points for recovery tests. Production code calls
// fault(point) at every durable-write boundary; nothing happens unless a test
// installs a hook (usually one that exits the process at a chosen point).
type FaultHook = (point: string) => void;
let hook: FaultHook | undefined;

export function setFaultHook(next: FaultHook | undefined): void {
  hook = next;
}

export function fault(point: string): void {
  hook?.(point);
}
