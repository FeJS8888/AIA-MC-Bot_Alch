import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/core/events.js";
import { NativeDistribution } from "../src/native/distribution.js";

test("repeated warnings allow a repair request and block the failed action and its dependencies", async () => {
  const events = new EventBus();
  let requests = 0;
  const action = { type: "staircase_up", params: { direction: "x", steps: 3 } };
  const task = { id: "surface-exit", title: "出口", goal: "上到地表", actions: [action] };
  const alternate = { type: "staircase_up", params: { direction: "z", steps: 3 } };
  const d = new NativeDistribution({ eventBus: events, provider: { createAutomationPlan: async ({ noThink }) => { requests++; assert.equal(noThink, true); return { tasks: [{ ...task, actions: [requests === 1 ? action : alternate] }] }; } }, memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null });
  events.emit("action-warning", { action, task, taskId: task.id, warning: { code: "missing_item", message: "缺少搭路方块" } });
  const stable = { status: { dimension: "overworld", pos: [1.5, 64, 2.5] }, inventory: { items: [{ name: "dirt", count: 3 }] } };
  const held = await d.replan(stable, {});
  assert.deepEqual(held.tasks, []);
  events.emit("action-warning", { action, task, taskId: task.id, warning: { code: "missing_item", message: "缺少搭路方块" } });
  assert.equal(d.warningBlocked.code, "missing_item");
  const blocked = await d.replan(stable, { repair: true });
  assert.deepEqual(blocked.tasks, []);
  assert.equal(requests, 1, "a changed position should release the warning gate for reassessment");
  const repaired = await d.replan(stable, { repair: true });
  assert.deepEqual(repaired.tasks[0].actions, [alternate]);
});

test("an ascent material warning does not dispatch a stone-gathering prerequisite", async () => {
  const events = new EventBus();
  const d = new NativeDistribution({ eventBus: events, provider: { createAutomationPlan: async () => ({ tasks: [{ id: "exit", title: "上行", actions: [{ type: "mine_vein", params: { types: ["stone"], targetCount: 16 } }, { type: "staircase_up", params: { direction: "z", steps: 8 } }] }] }) }, memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null });
  d.lastFailure = { action: { type: "staircase_up", params: { direction: "z", steps: 8 } }, error: { code: "missing_item", message: "缺少搭路方块" }, at: Date.now() };
  d.warningRetryAt = 0;
  const plan = await d.replan({ status: { alive: true, dimension: "overworld", pos: [0.5, 64, 0.5] }, inventory: { items: [] } }, {});
  assert.equal(plan.tasks[0].actions[0].type, "staircase_up");
  assert.equal(plan.tasks[0].actions[0].params.direction, "z");
  assert.ok(!plan.tasks.some(task => task.actions.some(action => action.type === "mine_vein")));
});

test("distribution filters a repeated navigation recovery that already ended at the same cell", async () => {
  const events = new EventBus();
  const recovery = { type: "navigation_recover", params: { target: [11, 64, -6] } };
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => ({ tasks: [{ title: "continue", actions: [recovery, { type: "chop_tree", params: { targetCount: 8 } }] }] }) },
    memory: { snapshot: () => ({}) },
    memoryArchive: { contextSnapshot: () => ({}) },
    filePath: null
  });
  events.emit("action-end", { source: "action:recovery", action: recovery, result: { reached: true, pos: [11, 64, -6] } });
  const plan = await d.replan({ status: { alive: true, ready: true, dimension: "overworld", pos: [11.6, 64, -5.3] }, inventory: { items: [] } }, {});
  assert.deepEqual(plan.tasks[0].actions, [{ type: "chop_tree", params: { targetCount: 8 } }]);
  assert.match(plan.rationale, /过滤刚在同一位置完成的无位移导航恢复/);
});

test("nighttime surface state deterministically sends the bot underground without an LLM request", async () => {
  const events = new EventBus();
  let modelCalls = 0;
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => { modelCalls++;return { tasks: [] }; } },
    memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null
  });
  const plan = await d.replan({
    status: { alive: true, ready: true, is_day: false, pos: [0.5, 64, 0.5], dimension: "overworld" },
    inventory: { items: [] }, spatial: { columns: [{ known: true, walkable: true, direction: "-z" }] }
  }, {});
  assert.equal(modelCalls, 0);
  assert.deepEqual(plan.tasks[0].actions, [{ type: "staircase_down", params: { direction: "-z", steps: 8 } }]);
});

test("nighttime policy does not interrupt work that has already reached the underground", async () => {
  const events = new EventBus();
  let modelCalls = 0;
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => { modelCalls++;return { rationale: "continue underground", tasks: [{ title: "mine", actions: [{ type: "fishbone_mine", params: { laneId: "1" } }] }] }; } },
    memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null
  });
  const plan = await d.replan({ status: { alive: true, ready: true, is_day: false, pos: [0.5, 12, 0.5], dimension: "overworld" }, inventory: { items: [] } }, {});
  assert.equal(modelCalls, 1);
  assert.equal(plan.tasks[0].actions[0].type, "fishbone_mine");
});

test("low-health unequipped bot descends for shelter even during daytime", async () => {
  const events = new EventBus();
  let modelCalls = 0;
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => { modelCalls++;return { tasks: [] }; } },
    memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null
  });
  const plan = await d.replan({
    status: { alive: true, ready: true, is_day: true, health: 6.5, pos: [0.5, 64, 0.5], dimension: "overworld" },
    inventory: { items: [{ name: "snowball", count: 14 }], armor: {} },
    spatial: { columns: [{ known: true, walkable: true, direction: "x" }] }
  }, {});
  assert.equal(modelCalls, 0);
  assert.equal(plan.tasks[0].actions[0].type, "staircase_down");
});

test("unavailable healing releases a stalled workarea gate for one reassessment", async () => {
  const events = new EventBus();
  let calls = 0;
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => {
      calls++;
      return { tasks: [{ title: "继续地下资源工作", actions: [{ type: "mine_vein", params: { types: ["iron_ore"], targetCount: 3 } }] }] };
    } },
    memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null
  });
  d.workareaBlocked = { key: JSON.stringify({ direction: "x", name: "shelter" }), completed: 25, checked: true };
  d.lastFailure = { error: { code: "workarea_stalled" }, at: Date.now() };
  const plan = await d.replan({
    status: { alive: true, ready: true, health: 6.5, food: 17, on_ground: true, dimension: "overworld", pos: [179.5, 1, 6.5] },
    inventory: { items: [] }
  }, { nativeState: { combat: { healingDeferred: { health: 6.5, food: 17, dimension: "overworld" } } } });
  assert.equal(calls, 1);
  assert.equal(d.workareaBlocked, null);
  assert.equal(plan.tasks[0].actions[0].type, "mine_vein");
});

test("low-health bot without food exits a trial chamber through the safest observed walkable neighbor", async () => {
  const events = new EventBus();
  let modelCalls = 0;
  const d = new NativeDistribution({
    eventBus: events,
    provider: { createAutomationPlan: async () => { modelCalls++; return { tasks: [] }; } },
    memory: { snapshot: () => ({}) }, memoryArchive: { contextSnapshot: () => ({}) }, filePath: null
  });
  const plan = await d.replan({
    status: { alive: true, ready: true, health: 6.5, food: 17, on_ground: true, dimension: "overworld", pos: [179.5, 1, 16.5], nearest_hostile: { name: "skeleton", pos: [179.4, -14, 23.2] } },
    inventory: { items: [] },
    blocks: { blocks: { trial_spawner: { nearest: [189, 6, 4], dist: 11 }, vault: { nearest: [184, 2, 11], dist: 6 } } },
    spatial: {
      origin: [179, 1, 16],
      columns: [
        { direction: "-x", dx: -1, dz: 0, known: true, walkable: true },
        { direction: "-z", dx: 0, dz: -1, known: true, walkable: true },
        { direction: "x", dx: 1, dz: 0, known: true, walkable: false },
        { direction: "z", dx: 0, dz: 1, known: true, walkable: false }
      ]
    }
  }, { nativeState: { combat: { healingDeferred: { health: 6.5, food: 17, dimension: "overworld" } } } });
  assert.equal(modelCalls, 0);
  assert.deepEqual(plan.tasks[0].actions, [{ type: "move_to", params: { target: [178, 1, 16], construct: false } }]);
});
