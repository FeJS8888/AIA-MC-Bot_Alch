import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/core/events.js";
import { NativeDistribution } from "../src/native/distribution.js";
import { NativeExecutor } from "../src/native/executor.js";

const fishbone = { type: "fishbone_mine", params: { laneId: "recorded-4", stopWhen: ["lane_complete", "danger", "no_tool"] } };
const finish = { type: "mark_anchor", params: { name: "lane-end" } };
const ascent = { type: "staircase_up", params: { direction: "x", steps: 3 } };
const chop = { type: "chop_tree", params: { targetCount: 8, radius: 24, exploreSteps: 4 } };
const material = (name, count, slot) => ({ name, count, slot });
const ironStock = [material("iron_ingot", 3), material("stick", 2), material("crafting_table", 1)];
const stockWithPick = [material("iron_pickaxe", 1)];

function snapshot(items = [], extras = {}) {
  const { status, inventory, ...other } = extras;
  return {
    status: { alive: true, ready: true, on_ground: true, health: 20, dimension: "overworld", pos: [0.5, -55, 0.5], ...status },
    inventory: { items, empty_slots: 8, ...inventory },
    entities: [],
    ...other
  };
}

function fixture() {
  const events = new EventBus();
  let modelCalls = 0;
  const outputs = [];
  events.on("distribution-output", ({ plan }) => outputs.push(plan));
  const distribution = new NativeDistribution({
    eventBus: events, filePath: null, memory: { snapshot: () => ({}) },
    memoryArchive: { contextSnapshot: () => ({}) },
    provider: { async createAutomationPlan() {
      modelCalls++;
      return { tasks: [{ title: "inspect", actions: [{ type: "inspect_state" }] }] };
    } }
  });
  const fail = (code, action = fishbone, actions = [action, finish], warning = false) => {
    const task = { id: "previous-work", title: "Previous work", actions };
    const data = { task, taskId: task.id, action };
    if (warning) events.emit("action-warning", { ...data, warning: { code } });
    else events.emit("action-error", { ...data, error: { code, message: code } });
  };
  return { events, distribution, fail, outputs, get modelCalls() { return modelCalls; } };
}

test("cave preset waits across uncertain observations and preserves the original dependency chain", async () => {
  const f = fixture();
  const cave = { type: "explore_cave", params: { caveId: "corridor-12", maxNodes: 8 } };
  f.fail("cave_threat_blocked", cave, [cave, finish], true);
  for (const observed of [
    snapshot(stockWithPick, { entities: undefined }),
    snapshot(stockWithPick, { status: { nearest_hostile: { dist: 12 } } }),
    snapshot(stockWithPick, { entities: [{ type: "hostile", pos: [1, -55, 1], visible: false }] }),
    snapshot(stockWithPick, { entities: [{ type: "hostile" }] }),
    snapshot(stockWithPick, { observedAt: Date.now() - 6000 }),
    snapshot(stockWithPick, { status: { dimension: "nether" } }),
    snapshot(stockWithPick, { status: { health: 3 } })
  ]) {
    const plan = await f.distribution.replan(observed, { repair: true });
    assert.equal(plan.preset, "cave-resume");
    assert.deepEqual(plan.tasks, []);
  }
  const plan = await f.distribution.replan(snapshot(stockWithPick), {
    repair: true, nativeState: { combat: { protection: { active: true } } }
  });
  assert.equal(plan.preset, "cave-resume");
  assert.deepEqual(plan.tasks[0].actions, [cave, finish]);
  assert.equal(f.modelCalls, 0);
});

test("repeated cave warnings cool down before reissuing the same job", async () => {
  const f = fixture();
  f.fail("cave_threat_blocked", fishbone, [fishbone, finish], true);
  f.fail("cave_threat_blocked", fishbone, [fishbone, finish], true);
  const observed = snapshot(stockWithPick);
  assert.deepEqual((await f.distribution.replan(observed, { repair: true })).tasks, []);
  f.distribution.warningRetryAt = 0;
  assert.equal((await f.distribution.replan(observed, { repair: true })).preset, "cave-resume");
  assert.equal(f.modelCalls, 0);
});

test("a broken pickaxe produces one ordered recipe and the unmodified original mining objective", async () => {
  const f = fixture();
  f.fail("fishbone_no_tool", fishbone, [finish, fishbone, finish]);
  f.distribution.modelBlocked = { code: "llm_budget_exhausted" };
  const observed = snapshot([material("minecraft:iron_ingot", 3), material("oak_log", 2)]);
  const [plan, joined] = await Promise.all([f.distribution.replan(observed), f.distribution.replan(observed)]);
  assert.equal(plan, joined);
  assert.equal(f.outputs.length, 1);
  assert.equal(plan.preset, "replace-pickaxe");
  assert.deepEqual(plan.tasks[0].actions, [
    { type: "craft", params: { item: "iron_pickaxe", count: 1 } }, fishbone, finish
  ]);
  assert.equal(f.modelCalls, 0);
});

test("underground tree failure climbs to the surface, retries wood collection, and preserves task dependencies", async () => {
  const f = fixture();
  f.fail("resource_unavailable", chop, [chop, fishbone, finish], true);
  f.distribution.modelBlocked = { code: "llm_budget_exhausted" };
  const plan = await f.distribution.replan(snapshot(stockWithPick));
  assert.equal(plan.preset, "surface-wood-recovery");
  assert.deepEqual(plan.tasks[0].actions, [
    { type: "staircase_up", params: { direction: "x", steps: 64 } },
    { type: "staircase_up", params: { direction: "x", steps: 55 } },
    chop, fishbone, finish
  ]);
  assert.equal(f.modelCalls, 0);
});

test("tree failures at a surface position do not trigger an ascent loop", async () => {
  const f = fixture();
  f.fail("resource_unavailable", chop, [chop, fishbone, finish], true);
  const plan = await f.distribution.replan(snapshot(stockWithPick, { status: { pos: [0.5, 64, 0.5] } }), { repair: true });
  assert.equal(plan.preset, undefined);
  assert.equal(f.modelCalls, 1);
});

test("unknown, insufficient, duplicated, or inaccessible ingredients cannot trigger the replacement recipe", async () => {
  for (const observed of [
    snapshot([material("raw_iron", 8), ...ironStock.slice(1)]),
    snapshot([material("iron_ingot", 2, 9), ...ironStock.slice(1)], { inventory: { held: material("iron_ingot", 2, 9) } }),
    snapshot(ironStock, { inventory: { empty_slots: 0 } }),
    snapshot(ironStock, { inventory: { held: material("iron_pickaxe", 1, 36) } }),
    snapshot(ironStock.slice(0, 2), { facilities: { blocks: [{ name: "crafting_table", pos: [12, -55, 0] }] } }),
    snapshot(ironStock, { entities: undefined })
  ]) {
    const f = fixture();
    f.fail("fishbone_no_tool");
    const plan = await f.distribution.replan(observed);
    assert.equal(plan.preset, undefined);
    assert.equal(f.modelCalls, 1);
  }
});

test("native execution drops dependent mining on recipe failure and resumes it only after successful crafting", async () => {
  for (const succeeds of [false, true]) {
    const f = fixture();
    f.fail("fishbone_no_tool");
    const ran = [];
    const executor = new NativeExecutor({
      eventBus: f.events,
      bridge: { run(type) {
        ran.push(type);
        const promise = type === "craft" && !succeeds
          ? Promise.reject(Object.assign(new Error("materials changed"), { code: "missing_ingredients" }))
          : Promise.resolve({ result: type === "fishbone_mine" ? { stopReason: "lane_complete" } : {}, state: {} });
        return { promise };
      } }
    });
    const idle = new Promise(resolve => f.events.on("native-idle", resolve));
    executor.enqueuePlan(await f.distribution.replan(snapshot(ironStock)));
    await idle;
    assert.deepEqual(ran, succeeds ? ["craft", "fishbone_mine", "mark_anchor"] : ["craft"]);
    assert.equal(executor.queueLength, 0);
    assert.equal(f.modelCalls, 0);
  }
});

const up = (direction, dx, dz) => ({ known: true, stepUpWalkable: true, direction, dx, dz });
const currentSpace = columns => ({
  origin: [0, -55, 0], dimension: "overworld", observedAt: Date.now(), columns
});

test("ascent switches to an observed cardinal step and ignores contradictory or failed headings", async () => {
  const f = fixture();
  f.fail("missing_item", ascent);
  const observed = snapshot(stockWithPick, { spatial: currentSpace([
    up("x", 1, 0), up("-x", -1, 1), { ...up("-z", 0, -1), known: false }, up("z", 0, 1), up("-x", -1, 0)
  ]) });
  const plan = await f.distribution.replan(observed);
  assert.equal(plan.preset, "natural-ascent");
  assert.deepEqual(plan.tasks[0].actions, [{ ...ascent, params: { ...ascent.params, direction: "z" } }, finish]);
  const task = plan.tasks[0], action = task.actions[0];
  f.events.emit("action-start", { task, action });
  f.events.emit("action-error", { task, action, taskId: task.id, error: { code: "missing_item" } });
  f.fail("missing_item", ascent);
  const retry = await f.distribution.replan(observed);
  assert.equal(retry.tasks[0].actions[0].params.direction, "-x");
  assert.equal(f.modelCalls, 0);
});

test("stale and cross-dimension geometry or a cliff with no verified stair cannot trigger the ascent preset", async () => {
  const columns = [up("z", 0, 1)];
  for (const spatial of [
    { ...currentSpace(columns), observedAt: Date.now() - 16000 },
    { ...currentSpace(columns), origin: [1, -55, 0] },
    { ...currentSpace(columns), dimension: "nether" },
    currentSpace([{ ...columns[0], stepUpWalkable: false }])
  ]) {
    const f = fixture();
    f.fail("missing_item", ascent);
    await f.distribution.replan(snapshot(stockWithPick, { spatial }));
    assert.equal(f.modelCalls, 1);
    assert.equal(f.outputs[0].preset, undefined);
  }
});

test("hazards hold exact continuation and speculative planning without sending work or calling the model", async () => {
  const f = fixture();
  const task = { id: "same-lane", title: "Mine", actions: [fishbone, finish] };
  f.events.emit("action-start", { task, action: fishbone });
  for (const status of [{ alive: false }, { ready: false }, { in_lava: true }, { submerged: true }, { on_fire: true }, { on_ground: false }]) {
    const observed = snapshot(ironStock, { status });
    for (const nextTask of [false, true]) {
      assert.deepEqual((await f.distribution.replan(observed, { nextTask })).tasks, []);
    }
  }
  const resumed = await f.distribution.replan(snapshot(stockWithPick));
  assert.equal(resumed.tasks[0].id, task.id);
  assert.deepEqual(resumed.tasks[0].actions, task.actions);
  assert.equal(f.modelCalls, 0);
});

test("speculative planning does not enqueue a preset based on current inventory", async () => {
  const f = fixture();
  f.fail("fishbone_no_tool");
  const plan = await f.distribution.replan(snapshot(ironStock), { nextTask: true });
  assert.equal(plan.preset, undefined);
  assert.equal(f.modelCalls, 1);
});

test("persisted failures with indistinguishable repeated steps do not replay earlier steps", async () => {
  const f = fixture();
  f.fail("fishbone_no_tool", fishbone, [structuredClone(fishbone), finish, fishbone]);
  f.distribution.lastFailure = JSON.parse(JSON.stringify(f.distribution.lastFailure));
  const plan = await f.distribution.replan(snapshot(ironStock));
  assert.deepEqual(plan.tasks[0].actions, [
    { type: "craft", params: { item: "iron_pickaxe", count: 1 } }, fishbone
  ]);
  assert.equal(f.modelCalls, 0);
});

test("a dangerous observation cannot join an in-flight safe recovery plan", async () => {
  const f = fixture();
  f.fail("fishbone_no_tool");
  const safePlan = f.distribution.replan(snapshot(ironStock));
  const hazardPlan = await f.distribution.replan(snapshot(ironStock, { status: { in_lava: true } }));
  assert.deepEqual(hazardPlan.tasks, []);
  assert.equal((await safePlan).preset, "replace-pickaxe");
  assert.equal(f.modelCalls, 0);
});
