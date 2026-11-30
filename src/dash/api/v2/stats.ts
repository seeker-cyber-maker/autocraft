// The work half of the Stats page, from tasks and task_runs: what ran in the last 7 days and how it ended. GET /api/v2/stats
import { taskStats } from "../../../data/views/funnel.ts";
import type { TaskKind } from "../../../task/contract.ts";
import type { Req } from "../../types.ts";
import { visibleRepos } from "../visible.ts";
import type { Db } from "../../../db/index.ts";
import { reader } from "./common.ts";
import type { StatsResponse } from "./shapes.ts";

const DAYS = 7;

export async function get(db: Db, req: Req): Promise<StatsResponse> {
  const repos = await visibleRepos(db, req);
  const r = await reader(db, req);
  const now = Date.now();
  const s = await taskStats(db, repos, new Date(now - DAYS * 24 * 3600_000).toISOString());
  return { now: new Date(now).toISOString(), days: DAYS, kinds: s.kinds.map((k) => ({ ...k, kind: k.kind as TaskKind })), queued: s.queued, running: s.running, cost: r.staff ? s.cost : null, ...(r.staff && s.costUnreported > 0 && { costUnreported: s.costUnreported }) };
}
