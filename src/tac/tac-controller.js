import { EventBus } from "../core/events.js";
import { isDirectCombatThreat } from "./combat-target.js";
import { PveCombatScript } from "../skills/pve-combat.js";
import { TacticalSurvivalScript } from "../skills/tactical-survival.js";

const RESPONSES = new Set(["shield", "flee", "barricade", "shelter", "eat", "attack"]);
export function normalizeTactics(value = {}) {
  const raw = Array.isArray(value?.responses) ? value.responses : String(value?.responses || "").split(/[\s,，、|/]+/);
  return { urgent: value?.urgent === true, reason: String(value?.reason || ""), responses: [...new Set(raw.filter(r => RESPONSES.has(r)))].slice(0, 3) };
}
export class TacController {
  constructor({ api, worldModel, executor, eventBus = new EventBus(), intervalMs = 250, cooldownMs = 1500, provider = null, pve = null }) {
    Object.assign(this, { api, worldModel, executor, events: eventBus, intervalMs, cooldownMs });
    this.pve = pve || new PveCombatScript({ api, worldModel, executor });
    this.survival = new TacticalSurvivalScript({ api, worldModel, executor });
    this.timer = null; this.engaged = false; this.stopped = false;
    this.decision = null;
    this.lastEmergencyAt = new Map();
    this.recentAttackers = new Map();
    this.offEvent = worldModel.events.on("game-event", event => this.#onGameEvent(event).catch(error => this.#error(error)));
    this.offRespawn = eventBus.on("respawned", () => {
      this.lastEmergencyAt.clear();
      this.pve.skippedUntil?.clear();
      this.recentAttackers.clear();
      this.events.emit("tac-reset", { reason: "respawned" });
    });
  }
  #error(error) {
    if (!["dead", "cancelled", "interrupted", "busy"].includes(error?.code)) this.events.emit("runtime-warning", { type: "tac", error: { message: error.message, code: error.code } });
  }
  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => this.tick().catch(error => this.#error(error)), this.intervalMs);
  }
  stop() {
    this.stopped = true;
    clearInterval(this.timer); this.timer = null;
    this.offEvent?.(); this.offRespawn?.();
  }
  async tick() {
    if (this.stopped || this.engaged) return;
    const snapshot = this.worldModel.latest, status = snapshot.status;
    if (!status?.ready || !status.alive) return;
    const candidates = (snapshot.entities || []).map(e => (this.recentAttackers.get(e.id) || 0) > Date.now() ? { ...e, confirmed_attacker: true } : e);
    const hostile = candidates.find(e => ["hostile", "monster"].includes(e.type) && isDirectCombatThreat(status, e) && (this.pve.skippedUntil?.get(e.id) || 0) <= Date.now())
      || (isDirectCombatThreat(status, status.nearest_hostile) && (this.pve.skippedUntil?.get(status.nearest_hostile.id) || 0) <= Date.now() ? status.nearest_hostile : null);
    const hazard = status.in_lava ? "lava" : status.on_fire ? "fire" : status.submerged && status.oxygen < 80 ? "drowning" : null;
    if (hazard || hostile) return this.#emergency(hazard || "combat", hostile, null);
    if (status.blocking) await this.survival.run({ type: "posture", params: { shield: false } });
  }
  async #onGameEvent(event) {
    if (event.type === "death") { this.events.emit("death", event); return; }
    if (event.type === "hurt" && !this.engaged && !this.stopped) {
      const s = this.worldModel.latest;
      if (!s.status?.alive || !s.status?.ready) return;
      const id = event.likely_attacker?.id || event.likely_attacker?.entity_id || event.likely_attacker;
      const observed = (s.entities || []).find(e => e.id === id);
      if (observed) this.recentAttackers.set(observed.id, Date.now() + 15000);
      const attacker = observed && isDirectCombatThreat(s.status, { ...observed, confirmed_attacker: true }) ? { ...observed, confirmed_attacker: true } : null;
      await this.#emergency("hurt", attacker || null, null);
    }
  }
  async #emergency(kind, hostile, decision) {
    if (this.engaged || this.stopped || Date.now() - (this.lastEmergencyAt.get(kind) || 0) < this.cooldownMs) return;
    this.lastEmergencyAt.set(kind, Date.now()); this.engaged = true;
    this.events.emit("emergency", { kind, actions: [{ type: "pve_first_strike" }] });
    try {
      this.executor.cancelPending("Tac emergency priority");
      if (this.executor.busy) try { await Promise.race([this.executor.stop(), new Promise(resolve => setTimeout(resolve, 750))]); } catch {}
      if (this.stopped || !this.worldModel.latest.status?.alive) return;
      const lowHealth = Number(this.worldModel.latest.status?.health) <= 5;
      const strike = lowHealth ? { skipped: true } : await this.pve.firstStrike({ target: hostile, timeoutMs: 1000 });
      if (strike.skipped && hostile && !lowHealth) { this.events.emit("combat-skip", { kind, reason: strike.reason }); return; }
      const status = (await this.api.status()).result;
      if (!status?.alive || !status.ready || this.stopped) return;
      const responses = kind === "combat" || kind === "hurt"
        ? lowHealth || hostile?.name === "creeper" ? ["shield", "flee", "eat"] : strike.killed ? [] : ["shield"]
        : ["flee", "eat"];
      if (kind === "lava" || kind === "fire") {
        const inventory = (await this.api.inventory()).result;
        if (status.dimension === "overworld" && inventory?.items?.some(i => i.name === "water_bucket") && Array.isArray(status.pos)) {
          const pos = status.pos.map(Math.floor); pos[1]--;
          const block = await this.survival.block(pos);
          if (block?.name && !/^(?:air|cave_air|lava|water|flowing_lava|flowing_water)$/.test(block.name)) await this.survival.run({ type: "interact", params: { pos, item: "water_bucket" } });
        }
      }
      await this.survival.respond({ responses, hostile });
      if (this.stopped || !this.worldModel.latest.status?.alive) return;
      const extra = Array.isArray(decision?.responses) ? decision.responses.filter(r => RESPONSES.has(r) && !responses.includes(r)) : [];
      await this.survival.respond({ responses: extra, hostile });
      if (extra.includes("attack") && hostile && (await this.api.status()).result?.health >= 10) await this.pve.firstStrike({ target: hostile });
    } finally {
      this.engaged = false;
      this.events.emit("tac-idle", { kind });
    }
  }
}
