import test from "node:test";
import assert from "node:assert/strict";
import { ObserverServer, detectRadminHost, sanitizeObservation } from "../src/debug/observer-server.js";

test("read-only observation exposes gameplay data without model prompts or secrets", () => {
  const observation = sanitizeObservation({
    environment: {
      observedAt: 1000,
      status: { username: "Alch", pos: [1.5, 64, -2], dimension: "overworld", health: 18, food: 16, ready: true, alive: true, held: { name: "iron_pickaxe" } },
      inventory: { items: [{ name: "iron_ingot", count: 3 }, { name: "air", count: 0 }], armor: { head: null, chest: { name: "iron_chestplate" } }, held: { name: "iron_pickaxe" } },
      entities: [{ type: "hostile", name: "zombie", dist: 4.2, pos: [3, 64, -2] }]
    },
    execution: { status: "running", actionIndex: 0, task: { title: "挖矿", goal: "采集铁矿", actions: [{ type: "mine_vein" }] } },
    runtimeEvents: [{ at: 900, type: "action-warning", action: { type: "dig" }, warning: { code: "out_of_reach" }, message: "private text" }],
    tokenUsage: { apiKey: "private-key" },
    llmCalls: [{ prompt: "private prompt" }],
    sessionBudget: { token: "private-token" }
  });
  assert.equal(observation.status.username, "Alch");
  assert.deepEqual(observation.inventory, [{ name: "iron_ingot", count: 3 }]);
  assert.equal(observation.hostiles[0].name, "zombie");
  assert.equal(observation.execution.action, "mine_vein");
  const serialized = JSON.stringify(observation);
  assert.doesNotMatch(serialized, /private-key|private prompt|private-token|private text/);
});

test("observer serves only the read-only page and observation API", async () => {
  const server = new ObserverServer({ store: { snapshot: () => ({ environment: { status: { ready: true, alive: false } } }) }, host: "127.0.0.1", port: 0 });
  const address = await server.start();
  try {
    const page = await fetch(address);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
    const observation = await fetch(`${address}/api/observe`).then(response => response.json());
    assert.equal(observation.ok, true);
    assert.equal(observation.observation.status.ready, true);
    const control = await fetch(`${address}/api/runtime/reset`).then(response => response.json());
    assert.deepEqual(control, { ok: false, error: "Not Found" });
    const mutation = await fetch(`${address}/api/observe`, { method: "POST" }).then(response => response.json());
    assert.equal(mutation.ok, false);
  } finally {
    await server.stop();
  }
});

test("observer host detection selects only an Radmin IPv4 address", () => {
  assert.equal(detectRadminHost({
    Ethernet: [{ family: "IPv4", internal: false, address: "192.168.1.5" }],
    "Radmin VPN": [{ family: "IPv4", internal: false, address: "26.1.2.3" }]
  }), "26.1.2.3");
  assert.equal(detectRadminHost({ Ethernet: [{ family: "IPv4", internal: false, address: "192.168.1.5" }] }), null);
});
