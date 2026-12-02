import { createServer } from "node:http";
import { networkInterfaces } from "node:os";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UI_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../ui");
const ASSETS = new Map([
  ["/", ["observer.html", "text/html; charset=utf-8"]],
  ["/observer.css", ["observer.css", "text/css; charset=utf-8"]],
  ["/observer.js", ["observer.js", "text/javascript; charset=utf-8"]]
]);

export function detectRadminHost(interfaces = networkInterfaces()) {
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!/radmin/i.test(name)) continue;
    const address = addresses?.find(entry => entry.family === "IPv4" && !entry.internal);
    if (address) return address.address;
  }
  return null;
}

export function sanitizeObservation(snapshot = {}) {
  const environment = snapshot.environment || {};
  const status = environment.status || {};
  const inventory = environment.inventory || {};
  const task = snapshot.execution?.task || snapshot.workQueue?.task || null;
  const actions = Array.isArray(task?.actions) ? task.actions : [];
  const actionIndex = Number(snapshot.execution?.actionIndex || 0);
  const hostiles = (environment.entities || [])
    .filter(entity => entity.hostile || entity.is_hostile || ["hostile", "monster"].includes(entity.type))
    .slice(0, 12)
    .map(entity => ({ name: String(entity.name || entity.type || "未知生物").slice(0, 48), pos: entity.pos, dist: entity.dist }));
  const recent = (snapshot.runtimeEvents || []).slice(-24).map(event => ({
    at: Number(event.at || event.timestamp || 0),
    type: String(event.type || "event").slice(0, 40),
    action: typeof event.action?.type === "string" ? event.action.type : undefined,
    code: String(event.error?.code || event.warning?.code || "").slice(0, 48) || undefined
  }));
  return {
    observedAt: Number(environment.observedAt || 0),
    status: {
      username: String(status.username || ""),
      pos: Array.isArray(status.pos) ? status.pos.slice(0, 3).map(Number) : null,
      dimension: String(status.dimension || ""),
      health: Number(status.health || 0),
      food: Number(status.food || 0),
      oxygen: Number(status.oxygen ?? 20),
      alive: Boolean(status.alive),
      ready: Boolean(status.ready),
      isDay: status.is_day,
      blockLight: Number(status.block_light || 0),
      skyLight: Number(status.sky_light || 0),
      held: inventory.held?.name || status.held?.name || null,
      armor: Object.fromEntries(Object.entries(inventory.armor || {}).map(([slot, item]) => [slot, item?.name || null]))
    },
    inventory: (inventory.items || []).map(item => ({ name: String(item.name || "").slice(0, 64), count: Number(item.count || 0) }))
      .filter(item => item.name && item.count > 0),
    execution: {
      status: String(snapshot.execution?.status || snapshot.status || "offline"),
      task: task ? { title: String(task.title || "自动化任务").slice(0, 120), goal: String(task.goal || "").slice(0, 180) } : null,
      action: actions[actionIndex]?.type || null,
      queueLength: Array.isArray(snapshot.workQueue?.pending) ? snapshot.workQueue.pending.length : 0
    },
    automation: {
      busyRatio: Number(snapshot.automation?.busyRatio || 0),
      automatedMs: Number(snapshot.automation?.automatedMs || 0),
      waitingMs: Number(snapshot.automation?.waitingMs || 0)
    },
    hostiles,
    recent
  };
}

export class ObserverServer {
  constructor({ store, host, port = 4174 }) {
    this.store = store;
    this.host = host;
    this.port = port;
    this.server = null;
  }

  async start() {
    if (this.server) return this.address();
    this.server = createServer(async (req, res) => {
      const url = new URL(req.url || "/", `http://${this.host}`);
      const headers = {
        "Cache-Control": "no-store",
        "Content-Security-Policy": "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
        "X-Content-Type-Options": "nosniff",
        "Referrer-Policy": "no-referrer"
      };
      if (req.method !== "GET") {
        const body = JSON.stringify({ ok: false, error: "只读观察入口仅支持 GET" });
        res.writeHead(405, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        res.end(body);
        return;
      }
      if (url.pathname === "/api/observe") {
        res.writeHead(200, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: true, observation: sanitizeObservation(this.store.snapshot()) }));
        return;
      }
      const asset = ASSETS.get(url.pathname);
      if (!asset) {
        const body = JSON.stringify({ ok: false, error: "Not Found" });
        res.writeHead(404, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        res.end(body);
        return;
      }
      try {
        const content = await readFile(path.join(UI_ROOT, asset[0]));
        res.writeHead(200, { ...headers, "Content-Type": asset[1] });
        res.end(content);
      } catch {
        res.writeHead(503, { ...headers, "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ ok: false, error: "观察页面资源不可用" }));
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.port, this.host, resolve);
    });
    return this.address();
  }

  address() {
    const address = this.server?.address();
    return typeof address === "object" && address ? `http://${this.host}:${address.port}` : null;
  }

  async stop() {
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise(resolve => server.close(resolve));
  }
}
