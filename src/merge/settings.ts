// A repo's merge train settings (REPO_SETTINGS merge_quiet_minutes, merge_hold_minutes, merge_runs, merge_beta), read and set by the
// server CLI (`merge settings`), the dashboard API (POST /api/repos/merge-settings) and MCP set_merge_settings. The train reads them
// each pass (src/merge/train/params.ts), so a change counts from the repo's next pass.
import { freshConfig, REPO_SETTINGS, saveSettings, settingKey, type SettingPatch } from "../data/control/index.ts";
import type { Db } from "../db/index.ts";
import type { TrainSettings } from "./train/types.ts";

const DEFS = [REPO_SETTINGS.mergeQuietMinutes, REPO_SETTINGS.mergeHoldMinutes, REPO_SETTINGS.mergeRuns, REPO_SETTINGS.mergeBeta, REPO_SETTINGS.mergeDryRun, REPO_SETTINGS.mergeCheck];

/** The values each setting accepts; the readers in src/data/control/settings.ts fall back to the default outside them. */
export const MERGE_SETTING_RANGES = {
  quietMinutes: { min: 0, max: 30, whole: true },
  holdMinutes: { min: 1, max: 120, whole: true },
  runs: { min: 1, max: 8, whole: true },
  beta: { min: 0, max: 10, whole: false },
} as const;

/** A change of some of the settings; `holdMinutes: "auto"` goes back to the repo's CI time / 6, clamped to 5–15 minutes. */
export type MergeSettingsPatch = { quietMinutes?: number; holdMinutes?: number | "auto"; runs?: number; beta?: number };

/** Why `p` cannot be saved, or null. */
export function mergeSettingsProblem(p: MergeSettingsPatch): string | null {
  if (p.quietMinutes === undefined && p.holdMinutes === undefined && p.runs === undefined && p.beta === undefined) return "no setting given";
  for (const [k, r] of Object.entries(MERGE_SETTING_RANGES) as [keyof typeof MERGE_SETTING_RANGES, (typeof MERGE_SETTING_RANGES)[keyof typeof MERGE_SETTING_RANGES]][]) {
    const v = p[k];
    if (v === undefined || (k === "holdMinutes" && v === "auto")) continue;
    if (typeof v !== "number" || !Number.isFinite(v) || v < r.min || v > r.max || (r.whole && !Number.isInteger(v))) {
      return `${k} must be ${r.whole ? "a whole number" : "a number"} from ${r.min} to ${r.max}${k === "holdMinutes" ? `, or "auto"` : ""}`;
    }
  }
  return null;
}

/** A repo's train settings with its merge switches: the queue's dry run (src/merge/dry-run.ts) and the merge check (src/merge/check.ts). */
export type MergeRepoSettings = TrainSettings & { dryRun: boolean; check: boolean };

/** The merge settings of each of `repos`, read past any snapshot. */
export async function mergeSettingsOf(db: Db, repos: readonly string[]): Promise<Map<string, MergeRepoSettings>> {
  const cfg = await freshConfig(db, repos.flatMap((repo) => DEFS.map((d) => settingKey(d.name, repo))));
  return new Map(repos.map((repo) => {
    const c = cfg.repo(repo);
    return [repo, { quietMinutes: c.mergeQuietMinutes, holdMinutes: c.mergeHoldMinutes, runs: c.mergeRuns, beta: c.mergeBeta, dryRun: c.mergeDryRun, check: c.mergeCheck }] as const;
  }));
}

/** Saves `p` for `repo` (audited as `merge-settings`) and returns the settings before and after. Throws the problem when `p` is invalid. */
export async function saveMergeSettings(db: Db, repo: string, p: MergeSettingsPatch, by: string): Promise<{ was: MergeRepoSettings; now: MergeRepoSettings }> {
  const problem = mergeSettingsProblem(p);
  if (problem) throw new Error(problem);
  const was = (await mergeSettingsOf(db, [repo])).get(repo)!;
  const rows: SettingPatch[] = [];
  if (p.quietMinutes !== undefined) rows.push({ key: REPO_SETTINGS.mergeQuietMinutes.name, repo, value: String(p.quietMinutes) });
  if (p.holdMinutes !== undefined) rows.push({ key: REPO_SETTINGS.mergeHoldMinutes.name, repo, value: p.holdMinutes === "auto" ? null : String(p.holdMinutes) });
  if (p.runs !== undefined) rows.push({ key: REPO_SETTINGS.mergeRuns.name, repo, value: String(p.runs) });
  if (p.beta !== undefined) rows.push({ key: REPO_SETTINGS.mergeBeta.name, repo, value: String(p.beta) });
  await saveSettings(db, rows, by, { action: "merge-settings", target: repo, details: p });
  return { was, now: (await mergeSettingsOf(db, [repo])).get(repo)! };
}

/** One line: `quiet 2 min, hold auto (C / 6, 5–15 min), 4 runs, beta 1`. */
export function mergeSettingsText(s: TrainSettings): string {
  return `quiet ${s.quietMinutes} min, hold ${s.holdMinutes === null ? "auto (C / 6, 5–15 min)" : `${s.holdMinutes} min`}, ${s.runs} run${s.runs === 1 ? "" : "s"} at most, beta ${s.beta}`;
}
