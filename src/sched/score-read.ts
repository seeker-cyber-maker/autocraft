// What the scheduler's score (src/sched/score.ts) reads beside the task: the estimates and merge odds (each cached per Db by its
// reader), τ and the strict setting, and the live units of each resource the cost counts. Task Runner units come from the runner
// snapshot a routing pass already holds (withRunnerUnits), kept here for the leader pass, which reads none; workspace and build
// slots from the build environments, read at most once per UNITS_TTL_MS.
import type { Db } from "../db/index.ts";
import { loadEnvs, type EnvRecord } from "../data/build/index.ts";
import { readConfig, SETTINGS } from "../data/control/index.ts";
import type { RunnerSnapshot } from "../data/runners/types.ts";
import { loadEstimates, loadMergeOdds, type MergeOddsRow } from "../data/sched/index.ts";
import { envSettings } from "../build/envs.ts";
import { freshReady, slotsLimitOf, takesCalls } from "../remote/view.ts";
import { DEFAULT_UNITS, MERGE_STAGES, MIN_ODDS_SAMPLES, type CostResource, type MergeStage, type ScoreCtx } from "./score.ts";

/** How long the build environments' slots are reused. */
export const UNITS_TTL_MS = 60_000;
/** The smallest learned p_merge: a stage that merged nothing lately still ages. */
export const ODDS_FLOOR = 0.05;

const envUnits = new WeakMap<Db, { at: number; units: Promise<Pick<ScoreCtx["units"], "workspace" | "build">> }>();
const runnerUnits = new WeakMap<Db, number>();

/** The calls the fresh, ready Task Runners of maintainers and operators run at once in their slots (each up to its Max calls at once). */
export function inferenceUnits(s: RunnerSnapshot, nowMs: number): number {
  return s.runners.filter((r) => takesCalls(r) && freshReady(s, r, nowMs)).reduce((n, r) => n + slotsLimitOf(r), 0);
}

/** The workspace slots of the session environments and the build slots of the online build environments (the warm producer's left out). */
export function envUnitsOf(envs: readonly EnvRecord[]): Pick<ScoreCtx["units"], "workspace" | "build"> {
  let workspace = 0, build = 0;
  for (const e of envs) {
    if (!e.enabled) continue;
    const warmWriter = e.kind === "kubernetes" && envSettings(e).warmWriter;
    if (warmWriter) continue;
    if (e.kind === "kubernetes") workspace += Math.max(0, envSettings(e).workspaceSlots);
    if (e.online && !e.pausedReason && e.capabilities) build += Math.max(0, e.slots);
  }
  return { workspace: workspace || DEFAULT_UNITS.workspace, build: build || DEFAULT_UNITS.build };
}

function loadEnvUnits(db: Db, nowMs: number): Promise<Pick<ScoreCtx["units"], "workspace" | "build">> {
  const hit = envUnits.get(db);
  if (hit && nowMs - hit.at < UNITS_TTL_MS) return hit.units;
  const units = loadEnvs(db, { nowMs }).then(envUnitsOf);
  const entry = { at: nowMs, units };
  envUnits.set(db, entry);
  void units.catch(() => { if (envUnits.get(db) === entry) envUnits.delete(db); });
  return units;
}

/** The learned p_merge of each stage with at least MIN_ODDS_SAMPLES samples, at least ODDS_FLOOR. */
export function oddsOf(rows: readonly MergeOddsRow[]): Map<MergeStage, number> {
  const out = new Map<MergeStage, number>();
  for (const r of rows) {
    if (!(MERGE_STAGES as readonly string[]).includes(r.stage) || r.n < MIN_ODDS_SAMPLES) continue;
    out.set(r.stage as MergeStage, Math.max(ODDS_FLOOR, Math.min(1, r.merged / r.n)));
  }
  return out;
}

/**
 * The score's context at `nowMs`, with the Task Runner units the last routing pass of this process counted (withRunnerUnits).
 * Reads at most 4 statements in one wave, fewer while the caches hold.
 */
export async function loadScoreContext(db: Db, nowMs: number): Promise<ScoreCtx> {
  const [estimates, odds, cfg, env] = await db.together(() => Promise.all([
    loadEstimates(db, nowMs), loadMergeOdds(db, nowMs), readConfig(db, [SETTINGS.schedTauMinutes.name, SETTINGS.schedStrictPeopleFirst.name]), loadEnvUnits(db, nowMs),
  ]));
  const units: Record<CostResource, number> = { ...env, inference: runnerUnits.get(db) || DEFAULT_UNITS.inference };
  return { tauMs: cfg.schedTauMinutes * 60_000, strict: cfg.schedStrictPeopleFirst, estimates, odds: oddsOf(odds), units };
}

/** `ctx` with the Task Runner units counted from a routing pass's `snapshot`, which are also kept for the passes without one. */
export function withRunnerUnits(db: Db, ctx: ScoreCtx, snapshot: RunnerSnapshot, nowMs: number): ScoreCtx {
  const n = inferenceUnits(snapshot, nowMs);
  runnerUnits.set(db, n);
  return { ...ctx, units: { ...ctx.units, inference: n || DEFAULT_UNITS.inference } };
}
