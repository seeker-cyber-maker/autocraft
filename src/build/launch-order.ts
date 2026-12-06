// The workspace launcher's start order (src/build/workspace-launch.ts envPass), apart from the launcher so the wait line
// (src/sched/wait-line.ts) places a requested workspace by the same function without loading the launcher. Pure.
import type { WorkspaceRow } from "../data/build/types.ts";

/**
 * The order a pass starts `requested` workspaces in, over its live rows: item sessions' workspaces (`session`) before any other, so
 * a claimed run's own comes to the slot its claim counted as free (src/build/slot-promises.ts), then by id (the oldest request
 * first). With workspace_wait_park (`bound` given: the state of each row's bound call), within each of the two groups a workspace
 * whose call a Task Runner already leased starts first: its session waits for it. Stable. Pure; the wait line places a requested
 * workspace by it.
 */
export function launchOrder<W extends Pick<WorkspaceRow, "id">>(rows: readonly W[], bound: ((w: W) => "queued" | "leased" | null) | null, session: (w: W) => boolean): W[] {
  const byId = [...rows].sort((a, b) => a.id - b.id);
  const leasedFirst = bound ? byId.sort((a, b) => Number(bound(b) === "leased") - Number(bound(a) === "leased")) : byId;
  return leasedFirst.sort((a, b) => Number(session(b)) - Number(session(a)));
}
