// `merge`: a repo's merge train (its queue and cars), its report, its settings, its dry-run switch and its known flakes.
import { openDb } from "../db/open.ts";
import { addAudit, loadRepoScopes } from "../data/control/index.ts";
import { forgetFlake, loadTrain } from "../data/merge/index.ts";
import { itemId } from "../item/contract.ts";
import { views } from "../item/view.ts";
import type { Db } from "../db/index.ts";
import { queueOf } from "./adapter.ts";
import { mergeDryRun, setMergeDryRun } from "./dry-run.ts";
import { MERGE_CHECK_NAME, mergeCheckOn } from "./check.ts";
import { checksSummary, waitText } from "./car-feed.ts";
import { carLines, closeWaitNow, closeWaitText } from "./queue-view.ts";
import { loadMergeReport, reportText } from "./report.ts";
import { mergeSettingsOf, mergeSettingsText, saveMergeSettings, type MergeSettingsPatch } from "./settings.ts";

const USAGE = "usage: merge queue --repo R | merge report --repo R [--days N] [--json] | merge settings --repo R [--quiet M] [--hold M|auto] [--runs K] [--beta B]"
  + " | merge dry-run --repo R [on|off] | merge flakes --repo R forget <test or location>";

type Args = { sub: string; repo: string; days: number; json: boolean; settings: MergeSettingsPatch; rest: string[] };

function parse(args: string[]): Args {
  const [sub, ...more] = args;
  const out: Args = { sub: sub ?? "", repo: "", days: 14, json: false, settings: {}, rest: [] };
  const num = (v: string | undefined): number => (v === undefined || v.trim() === "" ? NaN : Number(v));
  for (let i = 0; i < more.length; i++) {
    const a = more[i]!;
    if (a === "--repo") out.repo = more[++i] ?? "";
    else if (a === "--days") out.days = Number(more[++i]);
    else if (a === "--json") out.json = true;
    else if (a === "--quiet") out.settings.quietMinutes = num(more[++i]);
    else if (a === "--hold") { const v = more[++i]; out.settings.holdMinutes = v === "auto" ? "auto" : num(v); }
    else if (a === "--runs") out.settings.runs = num(more[++i]);
    else if (a === "--beta") out.settings.beta = num(more[++i]);
    else out.rest.push(a);
  }
  if (!out.repo || !Number.isInteger(out.days) || out.days < 1 || out.days > 90) throw new Error(USAGE);
  if (out.sub !== "settings" && Object.keys(out.settings).length) throw new Error(USAGE);
  return out;
}

export const commands = {
  merge: {
    summary: "merge queue --repo R: the repo's queued PRs in merge order, its cars (car n, its integration PR, CI minutes left) and what the next car waits for; "
      + "merge report --repo R [--days N] [--json]: its merge report per day with the train's CI time, approval rate, ejection share, runner queue time, CI minutes, culprit accuracy and known flakes; "
      + "merge settings --repo R [--quiet M] [--hold M|auto] [--runs K] [--beta B]: show or set its train settings; "
      + "merge dry-run --repo R [on|off]: show or set its dry run; merge flakes --repo R forget E: forget one known flake",
    async run(args: string[]): Promise<void> {
      const a = parse(args);
      const db = await openDb();
      if (!(await loadRepoScopes(db, [a.repo])).has(a.repo)) throw new Error(`${a.repo} is not tracked`);
      if (a.sub === "queue" && !a.rest.length) {
        console.log(await queueText(db, a.repo, new Date()));
        return;
      }
      if (a.sub === "report" && !a.rest.length) {
        const r = await loadMergeReport(db, a.repo, a.days, new Date());
        console.log(a.json ? JSON.stringify(r, null, 2) : reportText(r));
        return;
      }
      if (a.sub === "settings" && !a.rest.length) {
        if (Object.keys(a.settings).length) {
          const r = await saveMergeSettings(db, a.repo, a.settings, "cli");
          console.log(`${a.repo}: was ${mergeSettingsText(r.was)}`);
        }
        console.log(`${a.repo}: ${mergeSettingsText((await mergeSettingsOf(db, [a.repo])).get(a.repo)!)}`);
        return;
      }
      if (a.sub === "flakes" && a.rest[0] === "forget" && a.rest.length === 2) {
        const entry = a.rest[1]!;
        if (!(await forgetFlake(db, a.repo, entry))) throw new Error(`${a.repo}: ${entry} is no known flake`);
        await addAudit(db, [{ login: "cli", action: "flake-forget", target: a.repo, details: { entry } }]);
        console.log(`${a.repo}: ${entry} forgotten: a failure of it counts as real until it flakes again`);
        return;
      }
      if (a.sub === "dry-run" && a.rest.length <= 1 && (!a.rest.length || a.rest[0] === "on" || a.rest[0] === "off")) {
        if (a.rest.length) await setMergeDryRun(db, a.repo, a.rest[0] === "on", "cli");
        const dry = await mergeDryRun(db, a.repo);
        console.log(`${a.repo}: merge queue ${dry ? "in dry run: nothing is pushed, opened or merged" : "live"}`);
        // No check is written in dry run: a ruleset that requires the check keeps every PR from merging, people's merges included.
        if (dry && (await mergeCheckOn(db, a.repo))) console.log(`${a.repo}: the "${MERGE_CHECK_NAME}" check is on and not posted in dry run; a ruleset that requires it blocks people's merges too`);
        return;
      }
      throw new Error(USAGE);
    },
  },
};

/** The repo's queue in merge order (each PR's car or place and its state line), its cars bottom first, and the close rule's wait. */
async function queueText(db: Db, repo: string, now: Date): Promise<string> {
  const [queue, train] = await Promise.all([queueOf(db, repo), loadTrain(db, repo)]);
  const [vs, cars, wait] = await Promise.all([views(db, queue.entries.map((e) => e.item)), carLines(db, train, now), closeWaitNow(db, queue, train, now)]);
  const carOf = new Map(cars.flatMap((c) => c.members.map((n) => [n, c] as const)));
  const lines = [`${repo}: ${queue.entries.length} PR${queue.entries.length === 1 ? "" : "s"} queued, ${cars.length} car${cars.length === 1 ? "" : "s"}; next car: ${closeWaitText(wait)}`];
  queue.entries.forEach((e, i) => {
    const car = carOf.get(e.item.number);
    const where = car ? `car ${car.index}${car.pr === null ? "" : ` (#${car.pr})`}` : "waiting";
    lines.push(`  ${i + 1}. #${e.item.number} ${e.redMain ? "red main, " : ""}${where}: ${vs.get(itemId(e.item))?.line ?? ""}`);
  });
  for (const c of cars) {
    const ci = c.minutesLeft === null ? "no CI yet" : `about ${c.minutesLeft} min of CI left`;
    lines.push(`  car ${c.index}${c.pr === null ? "" : ` (#${c.pr})`}: ${c.branch} (${c.state}, ${ci}): ${c.members.map((n) => `#${n}`).join(", ")}`);
    lines.push(`    waits on: ${waitText(c.wait)}; checks: ${checksSummary(c.checks)}`);
  }
  return lines.join("\n");
}
