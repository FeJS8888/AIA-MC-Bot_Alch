import test from "node:test";
import assert from "node:assert/strict";
import { AIProvider } from "../src/llm/ai-provider.js";

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

test("AIProvider enforces two concurrent calls across layers and drains after failures", async () => {
  const gates = [];
  let active = 0, peak = 0;
  const provider = new AIProvider({
    async createStrategy() {
      active++; peak = Math.max(peak, active);
      const gate = deferred(); gates.push(gate);
      try { await gate.promise; return "strategy"; } finally { active--; }
    },
    async createTactics() {
      active++; peak = Math.max(peak, active);
      const gate = deferred(); gates.push(gate);
      try { await gate.promise; throw new Error("model failed"); } finally { active--; }
    },
    async createReflection() {
      active++; peak = Math.max(peak, active);
      const gate = deferred(); gates.push(gate);
      try { await gate.promise; return "reflection"; } finally { active--; }
    }
  });

  const strategy = provider.createStrategy({});
  const tac = provider.createTactics({});
  const reflection = provider.createReflection({});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gates.length, 2);
  assert.equal(provider.snapshot().active, 2);
  gates[0].resolve();
  await strategy;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(gates.length, 3);
  gates[1].resolve();
  await assert.rejects(tac, /model failed/);
  gates[2].resolve();
  assert.equal(await reflection, "reflection");
  assert.equal(peak, 2);
  assert.deepEqual(provider.snapshot(), { active: 0, maxConcurrent: 2, pending: 0, maxPending: 64 });
});

test("AIProvider prioritizes Tac and keeps Reflection at the bottom of the queue", async () => {
  const started = [], gates = [];
  const hold = name => async () => {
    started.push(name);
    const gate = deferred(); gates.push(gate);
    await gate.promise;
    return name;
  };
  const provider = new AIProvider({ createPlan: hold("distribution"), createStrategy: hold("strategic"), createTactics: hold("tac"), createReflection: hold("reflection") });
  const activeA = provider.createPlan({});
  const activeB = provider.createStrategy({});
  await new Promise(resolve => setImmediate(resolve));
  const reflection = provider.createReflection({});
  const tac = provider.createTactics({});
  gates[0].resolve(); gates[1].resolve();
  await Promise.all([activeA, activeB]);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, ["distribution", "strategic", "tac", "reflection"]);
  gates[2].resolve(); gates[3].resolve();
  await Promise.all([tac, reflection]);
});

test("AIProvider rejects overflow, cancels and expires queued calls without leaking slots", async () => {
  const gate = deferred();
  const provider = new AIProvider({
    async createPlan() { await gate.promise; return "ok"; },
    async createStrategy() { await gate.promise; return "queued"; },
    async createReflection() { return "low"; },
    async createTactics() { return "urgent"; }
  }, { maxConcurrent: 1, maxPending: 1, queueTimeoutMs: 15 });
  const active = provider.createPlan({});
  await new Promise(resolve => setImmediate(resolve));
  const expired = provider.createPlan({});
  await assert.rejects(provider.createReflection({}), error => error.code === "llm_queue_full");
  await assert.rejects(expired, error => error.code === "llm_queue_timeout");
  gate.resolve();
  assert.equal(await active, "ok");
  assert.equal(provider.snapshot().active, 0);

  const secondGate = deferred();
  const cancelledProvider = new AIProvider({ async createPlan() { await secondGate.promise; }, async createTactics() {} }, { maxConcurrent: 1 });
  const running = cancelledProvider.createPlan({});
  await new Promise(resolve => setImmediate(resolve));
  const controller = new AbortController();
  const queued = cancelledProvider.createTactics({ signal: controller.signal });
  controller.abort();
  await assert.rejects(queued, error => error.code === "llm_cancelled");
  secondGate.resolve();
  await running;
  assert.deepEqual(cancelledProvider.snapshot(), { active: 0, maxConcurrent: 1, pending: 0, maxPending: 64 });
});

test("urgent calls can replace the lowest priority queued reflection when the queue is full", async () => {
  const gate = deferred(), started = [];
  const provider = new AIProvider({
    async createPlan() { started.push("distribution"); await gate.promise; },
    async createReflection() { started.push("reflection"); },
    async createTactics() { started.push("tac"); }
  }, { maxConcurrent: 1, maxPending: 1 });
  const active = provider.createPlan({});
  await new Promise(resolve => setImmediate(resolve));
  const reflection = provider.createReflection({});
  const tac = provider.createTactics({});
  await assert.rejects(reflection, error => error.code === "llm_queue_preempted");
  gate.resolve();
  await Promise.all([active, tac]);
  assert.deepEqual(started, ["distribution", "tac"]);
});

test("AIProvider forwards cancellation to an active request and never permits more than two slots", async () => {
  let receivedSignal;
  const provider = new AIProvider({
    createPlan: async () => "first",
    createStrategy: async () => "second",
    createTactics: ({ signal }) => new Promise((resolve, reject) => {
      receivedSignal = signal;
      signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { code: "llm_cancelled" })), { once: true });
    })
  }, { maxConcurrent: 20 });
  assert.equal(provider.snapshot().maxConcurrent, 2);
  const first = provider.createPlan({});
  const second = provider.createStrategy({});
  await Promise.all([first, second]);
  const controller = new AbortController();
  const active = provider.createTactics({ signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(receivedSignal, controller.signal);
  controller.abort();
  await assert.rejects(active, error => error.code === "llm_cancelled");
  assert.equal(provider.snapshot().active, 0);
});
