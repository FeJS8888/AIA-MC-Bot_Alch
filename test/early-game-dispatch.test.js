import test from "node:test";
import assert from "node:assert/strict";
import { selectEarlyGameWork } from "../src/native/early-game.js";
import { NativeDistribution } from "../src/native/distribution.js";
import { EventBus } from "../src/core/events.js";

function snapshot(stock = {}, status = {}, covered = false) {
  return {
    status: { alive: true, ready: true, is_day: true, health: 20, dimension: "overworld", pos: [0.5, 80, 0.5], ...status },
    inventory: { items: Object.entries(stock).map(([name, count]) => ({ name, count })) },
    spatial: covered ? { origin: [0, 80, 0], ownColumn: [{ name: "stone" }, { name: "stone" }] } : undefined
  };
}

test("the local opening progresses from empty inventory to an iron pickaxe", () => {
  const stages = [
    [{}, "chop_tree"],
    [{ oak_log: 3 }, "chop_tree"],
    [{ oak_log: 12 }, "wooden_pickaxe"],
    [{ wooden_pickaxe: 1, stick: 2 }, "mine_vein"],
    [{ wooden_pickaxe: 1, cobblestone: 3, stick: 2, crafting_table: 1 }, "stone_pickaxe"],
    [{ stone_pickaxe: 1 }, "mine_vein"],
    [{ stone_pickaxe: 1, raw_iron: 3, cobblestone: 8 }, "furnace"],
    [{ stone_pickaxe: 1, raw_iron: 3, furnace: 1, charcoal: 1 }, "raw_iron"],
    [{ stone_pickaxe: 1, iron_ingot: 3, stick: 2, crafting_table: 1 }, "iron_pickaxe"]
  ];
  for (const [inventory, expected] of stages) {
    const action = selectEarlyGameWork(snapshot(inventory)).actions[0];
    const actual = action.type === "workshop" && action.params.items ? action.params.items.at(-1).item : action.params.item || action.type;
    assert.equal(actual, expected);
  }
  assert.equal(selectEarlyGameWork(snapshot({ iron_pickaxe: 1 })), null);
});

test("opening craft dispatches recipe products in DAG dependency order after gathering twelve logs", () => {
  const task = selectEarlyGameWork(snapshot({ oak_log: 12 }));
  assert.equal(task.actions.length, 1);
  assert.deepEqual(task.actions[0], {
    type: "workshop",
    params: { mode: "craft", items: [
      { item: "oak_planks", count: 4 },
      { item: "crafting_table", count: 1 },
      { item: "oak_planks", count: 4 },
      { item: "oak_planks", count: 4 },
      { item: "stick", count: 4 },
      { item: "wooden_pickaxe", count: 1 }
    ] }
  });
});

test("a nearby crafting table is treated as an available DAG station", () => {
  const observed = snapshot({ oak_log: 12 });
  observed.facilities = { blocks: [{ name: "crafting_table", dist: 3, pos: [2, 80, 0] }] };
  const task = selectEarlyGameWork(observed);
  assert.equal(task.actions[0].type, "workshop");
  assert.equal(task.actions[0].params.items.at(-1).item, "wooden_pickaxe");
  assert.equal(task.actions[0].params.items.some(item => item.item === "crafting_table"), false);
});

test("opening log collection targets twelve even when the crafting DAG needs fewer", () => {
  const task = selectEarlyGameWork(snapshot({ oak_log: 2 }));
  assert.equal(task.actions[0].type, "chop_tree");
  assert.equal(task.actions[0].params.targetCount, 12);
});

test("the opening gathers twelve logs before crafting wooden tools", () => {
  for (const stock of [{}, { oak_log: 3 }, { oak_log: 11 }]) {
    const task = selectEarlyGameWork(snapshot(stock));
    assert.equal(task.actions[0].type, "chop_tree");
    assert.equal(task.actions[0].params.targetCount, 12);
  }
  assert.equal(selectEarlyGameWork(snapshot({ oak_log: 12 })).actions[0].type, "workshop");
});

test("the local opening returns to tree-gathering height before requesting logs underground", () => {
  const task = selectEarlyGameWork(snapshot({}, { pos: [0.5, 8, 0.5] }));
  assert.equal(task.actions[0].type, "staircase_up");
  assert.equal(task.actions[0].params.steps, 56);
  assert.equal(task.actions.at(-1).type, "staircase_up");
  assert.equal(selectEarlyGameWork(snapshot({}, { pos: [0.5, 64, 0.5] })).actions[0].type, "chop_tree");

  const covered = snapshot({}, { pos: [0.5, 64, 0.5] });
  covered.spatial = { ownColumn: [{ name: "stone" }, { name: "stone" }, { name: "stone" }, { name: "stone" }, { name: "stone" }] };
  assert.deepEqual(selectEarlyGameWork(covered).actions, [
    { type: "staircase_up", params: { direction: "x", steps: 8 } }
  ]);
});

test("night above Y=40 uses actual overhead cover before requesting descent", () => {
  const stock = { stone_pickaxe: 1 };
  assert.equal(selectEarlyGameWork(snapshot(stock, { is_day: false }, true)).actions[0].type, "mine_vein");
  assert.equal(selectEarlyGameWork(snapshot(stock, { is_day: false })).actions[0].type, "staircase_down");
});

test("after tool loss, use spare materials to replace the pickaxe before mining", () => {
  const stock = { crafting_table: 1, iron_ingot: 3, stick: 2 };
  assert.equal(selectEarlyGameWork(snapshot(stock)).actions[0].type, "workshop");
  assert.equal(selectEarlyGameWork(snapshot(stock)).actions[0].params.items[0].item, "iron_pickaxe");
  const empty = snapshot({}, { is_day: false, nearest_hostile: { dist: 2 } });
  assert.equal(selectEarlyGameWork(empty).actions[0].type, "chop_tree");
});

test("a nighttime opening crafts the next pickaxe as soon as its materials are ready", () => {
  const night = { is_day: false, nearest_hostile: { dist: 16 } };
  const wooden = selectEarlyGameWork(snapshot({}, night)).actions[0];
  assert.equal(wooden.type, "chop_tree");
  assert.equal(wooden.params.exploreSteps, 0);

  const partial = selectEarlyGameWork(snapshot({ oak_log: 3 }, night)).actions[0];
  assert.equal(partial.type, "chop_tree");
  assert.equal(partial.params.targetCount, 12);
  assert.equal(partial.params.exploreSteps, 0);

  const stone = selectEarlyGameWork(snapshot({ wooden_pickaxe: 1, cobblestone: 3, stick: 2, crafting_table: 1 }, night)).actions[0];
  assert.equal(stone.type, "workshop");
  assert.equal(stone.params.items[0].item, "stone_pickaxe");
});

test("a completed wood DAG stops gathering, and a failed craft does not grow the chop target", () => {
  const inventory = snapshot({ oak_log: 52 });
  const action = selectEarlyGameWork(inventory).actions[0];
  assert.equal(action.type, "workshop");
  assert.equal(action.params.items.at(-1).item, "wooden_pickaxe");
  assert.equal(action.params.items.some(item => item.item === "oak_planks"), true);

  const failed = new Set([JSON.stringify(action)]);
  assert.equal(selectEarlyGameWork(inventory, undefined, failed), null);
});

test("a failed local search chooses a bounded iron descent even when the model is blocked", async () => {
  const eventBus = new EventBus();
  const dispatch = new NativeDistribution({ eventBus, earlyGame: true, provider: {}, filePath: null });
  dispatch.modelBlocked = { code: "llm_budget_exhausted" };
  const observed = snapshot({ stone_pickaxe: 1 });
  const [task] = (await dispatch.replan(observed)).tasks;
  eventBus.emit("action-warning", { action: task.actions[0], taskId: task.id, task, warning: { code: "resource_unavailable" } });
  const [alternate] = (await dispatch.replan(observed, { repair: true })).tasks;
  assert.equal(alternate.actions[0].type, "staircase_down");
  assert.equal(alternate.actions[0].params.ironTarget, 3);

  const action = alternate.actions[0];
  const failedDirection = action.params.direction;
  eventBus.emit("action-start", { task: alternate, action });
  action.params.steps = 2;
  eventBus.emit("action-warning", { action, taskId: alternate.id, task: alternate, warning: { code: "path_not_found" } });
  const [recovery] = (await dispatch.replan(observed, { repair: true })).tasks;
  assert.notEqual(recovery.actions[0].params.direction, failedDirection);
});
