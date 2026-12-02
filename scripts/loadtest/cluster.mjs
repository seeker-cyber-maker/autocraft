// The load test's cluster stand-in: the server src/build/kube-fake.ts talks to (AUTOCRAFT_KUBE_FAKE=<url>). Pods, volumes,
// ConfigMaps and EndpointSlices live in memory. A pod turns Running with every container ready `startMs` after its create
// (the cluster's pod start, scaled). Exec answers the workspace helper (`/opt/ws/ws`) with success: `untar` and `put` say ok,
// every `run` exits 0 with no output (so a tree never holds a change), other commands exit 1 with no output.
//
//   node scripts/loadtest/cluster.mjs <port> <startMs>      standalone; or import { startCluster }
import { createHash } from "node:crypto";
import { createServer } from "node:http";

const iso = () => new Date().toISOString();
const NODES = 6;

/** A label selector of the forms `k=v`, `k==v`, `k!=v`, `k`, `!k`, comma-joined. */
function matches(labels = {}, selector = "") {
  for (const part of selector.split(",").map((s) => s.trim()).filter(Boolean)) {
    let m;
    if ((m = /^([^!=]+)!=(.*)$/.exec(part))) { if (labels[m[1]] === m[2]) return false; }
    else if ((m = /^([^!=]+)==?(.*)$/.exec(part))) { if (labels[m[1]] !== m[2]) return false; }
    else if (part.startsWith("!")) { if (part.slice(1) in labels) return false; }
    else if (!(part in labels)) return false;
  }
  return true;
}

/** @param {{ port?: number, startMs: number, log?: (l: string) => void }} o */
export function startCluster(o) {
  const pods = new Map(); // `${ns}/${name}` -> pod
  const pvcs = new Map();
  const cms = new Map();
  const slices = new Map();
  const counts = { podCreates: 0, podDeletes: 0, execs: 0, ready: 0 };
  const key = (ns, name) => `${ns}/${name}`;
  const err = (status, message) => Object.assign(new Error(message), { status });
  const node = (i) => ({
    metadata: { name: `fake-node-${i}`, labels: { "kubernetes.io/hostname": `fake-node-${i}`, "kubernetes.io/arch": "amd64" } },
    status: { conditions: [{ type: "Ready", status: "True" }], allocatable: { cpu: "64", memory: "256Gi", "ephemeral-storage": "2000Gi", pods: "250" } },
  });
  let nextNode = 0;

  const api = {
    listPods: (ns, sel) => [...pods.values()].filter((p) => p.metadata.namespace === ns && matches(p.metadata.labels, sel)),
    createPod(ns, pod) {
      const name = pod?.metadata?.name;
      if (!name) throw err(422, "pod has no name");
      if (pods.has(key(ns, name))) throw err(409, `pods "${name}" already exists`);
      const nodeName = pod.spec?.nodeName ?? `fake-node-${nextNode++ % NODES}`;
      const p = structuredClone(pod);
      p.metadata = { ...p.metadata, namespace: ns, creationTimestamp: iso(), uid: createHash("sha1").update(`${ns}/${name}/${Date.now()}`).digest("hex") };
      p.spec = { ...p.spec, nodeName };
      p.status = { phase: "Pending", conditions: [{ type: "PodScheduled", status: "True", lastTransitionTime: iso() }] };
      pods.set(key(ns, name), p);
      counts.podCreates++;
      setTimeout(() => {
        if (pods.get(key(ns, name)) !== p) return;
        const startedAt = iso();
        p.status = {
          phase: "Running", startTime: startedAt, podIP: `10.42.${nextNode % 250}.${(counts.podCreates % 250) + 1}`, hostIP: "10.0.0.1",
          conditions: [{ type: "Ready", status: "True", lastTransitionTime: startedAt }],
          initContainerStatuses: (p.spec.initContainers ?? []).map((c) => ({ name: c.name, ready: true, state: { terminated: { exitCode: 0, reason: "Completed", finishedAt: startedAt } } })),
          containerStatuses: (p.spec.containers ?? []).map((c) => ({ name: c.name, ready: true, state: { running: { startedAt } } })),
        };
        counts.ready++;
      }, o.startMs).unref();
      return undefined;
    },
    deletePod(ns, name) { if (pods.delete(key(ns, name))) counts.podDeletes++; },
    podLog: () => "",
    listPvcs: (ns, sel) => [...pvcs.values()].filter((p) => p.metadata.namespace === ns && matches(p.metadata.labels, sel)),
    createPvc(ns, pvc) {
      const name = pvc?.metadata?.name;
      if (pvcs.has(key(ns, name))) throw err(409, `persistentvolumeclaims "${name}" already exists`);
      pvcs.set(key(ns, name), { ...structuredClone(pvc), metadata: { ...pvc.metadata, namespace: ns }, status: { phase: "Bound" } });
    },
    deletePvc(ns, name) { pvcs.delete(key(ns, name)); },
    getNode: (name) => { const i = Number(/^fake-node-(\d+)$/.exec(name)?.[1] ?? NaN); return i >= 0 && i < NODES ? node(i) : null; },
    canI: () => true,
    getConfigMap: (ns, name) => cms.get(key(ns, name)) ?? null,
    createConfigMap(ns, cm) { cms.set(key(ns, cm.metadata.name), { ...structuredClone(cm), metadata: { ...cm.metadata, resourceVersion: "1" } }); },
    patchConfigMap(ns, name, patch) {
      const cm = cms.get(key(ns, name));
      if (!cm) throw err(404, `configmaps "${name}" not found`);
      cm.data = { ...cm.data, ...patch.data };
      cm.metadata.resourceVersion = String(Number(cm.metadata.resourceVersion) + 1);
    },
    listConfigMaps: (ns, sel) => [...cms.entries()].filter(([k, c]) => k.startsWith(`${ns}/`) && matches(c.metadata.labels, sel)).map(([, c]) => c),
    getEndpointSlice: (ns, name) => slices.get(key(ns, name)) ?? { metadata: { name, resourceVersion: "1" }, endpoints: [] },
    patchEndpointSlice(ns, name, patch) {
      const s = slices.get(key(ns, name)) ?? { metadata: { name, resourceVersion: "1" } };
      slices.set(key(ns, name), { ...s, ...patch, metadata: { name, resourceVersion: String(Number(s.metadata.resourceVersion) + 1) } });
    },
    listNodes: () => Array.from({ length: NODES }, (_, i) => node(i)),
    listClusterPods: () => [...pods.values()].filter((p) => p.status?.phase !== "Succeeded" && p.status?.phase !== "Failed"),
    getQuota: () => [],
    nodeCpuUse: () => undefined,
    async exec(ns, name, _container, argv, { stdin }) {
      counts.execs++;
      const p = pods.get(key(ns, name));
      if (!p || p.status?.phase !== "Running") throw err(404, `pods "${name}" not found or not running`);
      const input = stdin ? Buffer.from(stdin, "base64") : Buffer.alloc(0);
      const out = (exitCode, text) => ({ exitCode, stdout: Buffer.from(text).toString("base64"), stderr: "" });
      await new Promise((r) => setTimeout(r, 20 + Math.random() * 30));
      if (argv[0] !== "/opt/ws/ws") return out(argv[0] === "head" ? 0 : 1, "");
      switch (argv[1]) {
        case "untar": return out(0, `WS ok ${createHash("sha1").update(input).digest("hex")}\n`);
        case "reseed": return out(0, `WS ok ${createHash("sha1").update(input).digest("hex")}\n`);
        case "run": return out(0, "WS exited 0 25 0\n");
        default: return out(0, "WS ok\n");
      }
    },
  };

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    let reply;
    try {
      if (req.url === "/state") reply = { ok: { ...counts, pods: pods.size, running: [...pods.values()].filter((p) => p.status?.phase === "Running").length } };
      else {
        const { method, args } = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        if (typeof api[method] !== "function") throw err(404, `fake cluster: no method ${method}`);
        reply = { ok: (await api[method](...(args ?? []))) ?? null };
      }
    } catch (e) {
      reply = { error: { status: e.status ?? 500, message: e.message } };
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(reply));
  });
  server.keepAliveTimeout = 30_000;
  return new Promise((ok) => server.listen(o.port ?? 0, "127.0.0.1", () => ok({
    url: `http://127.0.0.1:${server.address().port}`,
    counts: () => ({ ...counts, pods: pods.size }),
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(() => r()); }),
  })));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const c = await startCluster({ port: Number(process.argv[2] ?? 0), startMs: Number(process.argv[3] ?? 42_000) });
  console.log(`fake cluster on ${c.url}`);
}
