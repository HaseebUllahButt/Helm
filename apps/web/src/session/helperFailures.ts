// Whether the owner still has to see a helper's failure.
//
// A helper on another machine is marked seen in its lead's record of it
// (`remoteHelpers`), never in its own: reading its own mark kept a failure
// the owner had dismissed opening every time (2026-11-11).

type Delegation = {
  dismissedFailureAt?: number; finishedAt?: number;
  toldFor?: number; notifiedSeq?: number; consumedSeq?: number; toldSeq?: number;
};
type Remote = Delegation & { id: string; told?: boolean };

export function failureUnseen(helper: { id: string; delegation?: Delegation | null }, remote: Remote[] = []): boolean {
  const away = remote.find((record) => record.id === helper.id);
  const record = away ?? helper.delegation;
  if (!record || away?.told) return false;
  const end = record.finishedAt ?? 0;
  // Match session-delegation.js, including older saved results.
  const told = record.toldFor !== undefined ? record.toldFor === end
    : (record.notifiedSeq ?? 0) > 0 || (record.consumedSeq ?? 0) > 0 || (record.toldSeq ?? 0) > 0;
  return !told && record.dismissedFailureAt !== end;
}
