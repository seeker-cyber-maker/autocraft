// Infra classes by layer (design 3.5): the layer that raised a failure says what it is, never the message text. T1.7.
// Each layer with a health check has a probe here; the item step runs them and stores what they find
// (src/runner/core-health.ts), and an infra wait reads the stored result, so every job sees the same health.
import type { Db } from "../db/index.ts";
import { KubeError, passingStatus } from "../build/kube-api.ts";
import { isLockTimeout, isConflict } from "../db/errors.ts";
import type { HealthLayer, InfraLayer } from "../task/contract.ts";

/** An error raised by one of AutoCraft's layers, carrying that layer. Layers throw it; nothing parses messages. */
export class InfraError extends Error {
  readonly layer: InfraLayer;
  constructor(layer: InfraLayer, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InfraError";
    this.layer = layer;
  }
}

/** The layer of a failure, or null for a work failure. */
export function infraLayerOf(error: unknown): InfraLayer | null {
  if (error instanceof InfraError) return error.layer;
  // The workspace's pod or the exec connection to it failed (src/build/workspaces.ts WorkspaceInfraError, named so this module loads no layer).
  if (error instanceof Error && error.name === "WorkspaceInfraError") return "workspace";
  // A cluster API call that failed for a moment (no connection, a timeout, a refused connection, a 5xx or 429): the cluster's;
  // a refusal (403, 404, 422) is not.
  if (error instanceof KubeError) return passingStatus(error.status) ? "cluster" : null;
  // A lock timeout, serialization failure or deadlock that outlasted the write's own retries: contention a later try outlives.
  if (isLockTimeout(error) || isConflict(error)) return "database";
  // A write GitHub's write budget held back (src/github/write.ts WritePacedError, named so this module loads no writer): the
  // github layer's, never a failed try of the work.
  if (error instanceof Error && error.name === "WritePacedError") return "github";
  // A serializable write that kept meeting other writes (src/db/write-mode.ts SerializationGaveUp): contention, which a later
  // try outlives, never AutoCraft's own fault.
  return error instanceof Error && error.name === "SerializationGaveUp" ? "database" : null;
}

/** A layer's health check: true when the layer works now. A throw, or no answer within PROBE_TIMEOUT_MS, counts as failing. */
export type LayerProbe = (db: Db) => Promise<boolean>;

/** Longest a health check may take. */
export const PROBE_TIMEOUT_MS = 15_000;

// The checks load their layer's code when they run: the modules that raise InfraError sit below this one.

/** The environment item sessions run in resolves (exactly one) and its own health check does not fail. */
async function sessionEnvUsable(db: Db): Promise<boolean> {
  const [{ sessionEnv }, { loadEnvs }] = await Promise.all([import("../task/workspace.ts"), import("../data/build/index.ts")]);
  const id = await sessionEnv(db);
  const env = (await loadEnvs(db, { enabled: true })).find((e) => e.id === id);
  return !!env && env.health?.state !== "fail";
}

/**
 * The layers the design names that have a check of their own: the database answers; the cluster API lists the pods of the
 * cluster environment; GitHub answers an authenticated rate read; the workspace and pod layers have a usable session
 * environment. `runner`, `call`, `lint` and `network` have none: a failure there belongs to one Task Runner, call or log, and
 * its infra wait ends at the hourly re-check (INFRA_RECHECK_MS), which tries the work again.
 */
const probes = new Map<InfraLayer, LayerProbe>([
  ["database", async (db) => {
    const { freshConfig, SETTINGS } = await import("../data/control/index.ts");
    await freshConfig(db, [SETTINGS.coreV2.name]);
    return true;
  }],
  ["cluster", async (db) => {
    const [{ inClusterApi }, { loadEnvs }, { envSettings }, { workspaceEnvSelector }] = await Promise.all([
      import("../build/kube-api.ts"), import("../data/build/index.ts"), import("../build/envs.ts"), import("../build/workspace-pods.ts"),
    ]);
    const api = inClusterApi();
    if (!api) return false;
    const env = (await loadEnvs(db, { enabled: true })).find((e) => e.kind === "kubernetes");
    // No cluster environment: nothing to reach (the workspace layer names that).
    if (!env) return true;
    await api.listPods(envSettings(env).namespace, workspaceEnvSelector(env.id));
    return true;
  }],
  ["github", async (db) => {
    const [{ loadTrackedRepos }, { coreRate }] = await Promise.all([import("../data/control/index.ts"), import("../task/review/diff.ts")]);
    const owner = [...(await loadTrackedRepos(db)).keys()].find((r) => r.includes("/"))?.split("/")[0];
    return owner === undefined || (await coreRate(owner)) !== null;
  }],
  ["workspace", sessionEnvUsable],
  ["pod", sessionEnvUsable],
]);

/** Replaces a layer's health check (tests and the simulator). */
export function registerLayerProbe(layer: InfraLayer, probe: LayerProbe): void {
  probes.set(layer, probe);
}

/** The layers that have a health check. */
export const probedLayers = (): InfraLayer[] => [...probes.keys()];

/** Runs the health checks of those `layers` that have one, beside each other. */
export async function probeLayers(db: Db, layers: readonly InfraLayer[]): Promise<Map<InfraLayer, boolean>> {
  const checked = [...new Set(layers)].filter((l) => probes.has(l));
  const results = await Promise.all(checked.map(async (l) => {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS); });
    try {
      return await Promise.race([probes.get(l)!(db).catch(() => false), late]);
    } finally {
      clearTimeout(timer);
    }
  }));
  return new Map(checked.map((l, i) => [l, results[i]!]));
}

/**
 * Whether a layer is healthy, for the end of an infra wait: `harness` while no fault of AutoCraft's own stands; any other
 * layer by what its health check found when the item step last ran it. A layer never checked passes: its wait ends by the
 * hourly re-check (and, for the workspace, a ready workspace), which tries the work again.
 */
export async function layerHealthy(layer: HealthLayer, db: Db): Promise<boolean> {
  const { harnessHealthy, storedLayerHealthy } = await import("../runner/core-health.ts");
  return layer === "harness" ? await harnessHealthy(db) : await storedLayerHealthy(db, layer);
}
