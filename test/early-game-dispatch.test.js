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

function addSoilObservation(observed, soilPos, above = ".") {
  const origin = observed.status.pos.map(Math.floor);
  const dx = soilPos[0] - origin[0], dz = soilPos[2] - origin[2];
  const row = dz + 2, column = dx + 2;
  const makeRows = symbol => Array.from({ length: 5 }, (_, z) =>
    Array.from({ length: 5 }, (_, x) => x === 2 && z === 2 ? "@" : symbol).join("")
  );
  const soilRows = makeRows("?");
  const soilChars = soilRows[row].split(""); soilChars[column] = "#"; soilRows[row] = soilChars.join("");
  const aboveRows = makeRows("?");
  const aboveChars = aboveRows[row].split(""); aboveChars[column] = above; aboveRows[row] = aboveChars.join("");
  observed.spatial = {
    origin,
    dimension: observed.status.dimension,
    observedAt: Date.now(),
    slices: [
      { y: soilPos[1], rows: soilRows },
      { y: soilPos[1] + 1, rows: aboveRows }
    ]
  };
  return observed;
}

test("the local opening progresses from empty inventory to an iron pickaxe", () => {
  const stages = [
    [{}, "chop_tree"],
    [{ oak_log: 3 }, "chop_tree"],
    [{ oak_log: 12 }, "wooden_pickaxe"],
    [{ wooden_pickaxe: 1, stick: 2 }, "chop_tree"],
    [{ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, cobblestone: 3, stick: 2, crafting_table: 1 }, "stone_pickaxe"],
    [{ stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 }, "mine_vein"],
    [{ stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, raw_iron: 3, cobblestone: 8 }, "furnace"],
    [{ stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, raw_iron: 3, furnace: 1, charcoal: 1 }, "raw_iron"],
    [{ stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, iron_ingot: 3, stick: 2, crafting_table: 1 }, "iron_pickaxe"]
  ];
  for (const [inventory, expected] of stages) {
    const action = selectEarlyGameWork(snapshot(inventory), { earlyGameTillDone: true, earlyGameSeedPlanted: true }).actions[0];
    const actual = action.type === "workshop" && action.params.items ? action.params.items.at(-1).item : action.params.item || action.type;
    assert.equal(actual, expected);
  }
  const ironOnly = selectEarlyGameWork(snapshot({ iron_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 }), { earlyGameTillDone: true, earlyGameSeedPlanted: true });
  assert.equal(ironOnly.actions[0].type, "chop_tree");
  const woodenFirst = selectEarlyGameWork(snapshot({ stone_pickaxe: 1, oak_log: 12 }));
  assert.equal(woodenFirst.title, "制作木镐");
  assert.equal(woodenFirst.actions[0].params.items.at(-1).item, "wooden_pickaxe");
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

test("after wood tools and seed collection, the opening prioritizes one hoe till over stone tools", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  observed.blocks = { blocks: { grass_block: { nearest: [1, 79, 0], dist: 1 } } };
  addSoilObservation(observed, [1, 79, 0]);
  const task = selectEarlyGameWork(observed);
  assert.equal(task.title, "耕一格表层土");
  assert.deepEqual(task.actions[0], {
    type: "interact", params: { pos: [1, 79, 0], item: "wooden_hoe" }
  });
  assert.equal(task.actions.filter(action => action.type === "interact").length, 1);
});

test("the opening mines nearby grass for seeds before tilling or planting", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  observed.blocks = { blocks: {
    short_grass: { nearest: [1, 80, 0], dist: 1 },
    grass_block: { nearest: [1, 79, 0], dist: 1 }
  } };
  addSoilObservation(observed, [1, 79, 0]);
  const task = selectEarlyGameWork(observed);
  assert.equal(task.title, "挖草收集小麦种子");
  assert.deepEqual(task.actions[0], { type: "collect_seeds", params: { radius: 10, maxGrass: 12 } });
});

test("surface seed search runs even when grass is missing from the resource summary", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1 });
  const task = selectEarlyGameWork(observed);
  assert.equal(task.title, "挖草收集小麦种子");
  const cooling = selectEarlyGameWork(observed, {
    earlyGameSeedSearchAt: Date.now(), earlyGameSeedSearchPos: [0, 80, 0]
  });
  assert.notEqual(cooling?.title, "挖草收集小麦种子");
});

test("after the single till is confirmed, the opening plants seeds at that same position", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 });
  const task = selectEarlyGameWork(observed, { earlyGameTillDone: true, earlyGameTillPos: [2, 79, 0] });
  assert.equal(task.title, "在耕地种下小麦种子");
  assert.deepEqual(task.actions[0], { type: "interact", params: { pos: [2, 79, 0], item: "wheat_seeds" } });
});

test("the opening returns to the recorded tilled tile before planting when it is far away", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 }, { pos: [518.5, 72, 151.5] });
  const task = selectEarlyGameWork(observed, { earlyGameTillDone: true, earlyGameTillPos: [843, 68, 400] });
  assert.equal(task.title, "返回旧耕地播种");
  assert.deepEqual(task.actions[0], { type: "move_to", params: { target: [845, 69, 400], construct: false } });
});

test("the hoe task rejects known covered soil and defers unknown geometry to the native preflight", () => {
  const covered = snapshot({ wooden_pickaxe: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  covered.blocks = { blocks: { grass_block: { nearest: [1, 79, 0], dist: 1 } } };
  addSoilObservation(covered, [1, 79, 0], "#");
  assert.equal(selectEarlyGameWork(covered).title, "制作木锄");

  const unknown = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  unknown.blocks = { blocks: { grass_block: { nearest: [1, 79, 0], dist: 1 } } };
  assert.equal(selectEarlyGameWork(unknown).title, "耕一格表层土");
});

test("the opening does not till a second time when it already owns a wooden hoe", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  observed.blocks = { blocks: { grass_block: { nearest: [1, 79, 0], dist: 1 } } };
  addSoilObservation(observed, [1, 79, 0]);
  const task = selectEarlyGameWork(observed, { earlyGameTillDone: true });
  assert.equal(task.title, "取得石镐石料");
  assert.equal(task.actions.some(action => action.type === "interact"), false);
});

test("the opening skips hoe tilling when no suitable soil is nearby", () => {
  const observed = snapshot({ wooden_pickaxe: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  observed.blocks = { blocks: { grass_block: { nearest: [8, 79, 0], dist: 8 } } };
  assert.equal(selectEarlyGameWork(observed).title, "制作木锄");
});

test("the one-time till returns underground workers to the surface before stone progression", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, stone_pickaxe: 1, cobblestone: 12 }, { pos: [0.5, 25, 0.5] });
  observed.spatial = { ownColumn: Array.from({ length: 6 }, () => ({ name: "stone" })) };
  const task = selectEarlyGameWork(observed);
  assert.equal(task.title, "耕地前返回地表");
  assert.equal(task.actions[0].type, "staircase_up");
  assert.equal(task.actions.some(action => action.type === "interact"), false);
});

test("a bounded ascent that stops below surface level continues before stone work", () => {
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 }, { pos: [0.5, 49, 0.5] });
  const task = selectEarlyGameWork(observed);
  assert.equal(task.title, "耕地前返回地表");
  assert.equal(task.actions[0].type, "staircase_up");
});

test("the distribution accepts the local hoe task's interact action", async () => {
  const eventBus = new EventBus();
  const dispatch = new NativeDistribution({ eventBus, earlyGame: true, provider: {}, filePath: null });
  dispatch.warningBlocked = { key: "old mining failure" };
  dispatch.lastFailure = { action: { type: "mine_vein" }, error: { code: "resource_unavailable" } };
  dispatch.continuingTask = { id: "old-stone-task", actions: [{ type: "mine_vein" }] };
  dispatch.resumeExact = true;
  const observed = snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, oak_planks: 4, stick: 2, crafting_table: 1 });
  observed.blocks = { blocks: { grass_block: { nearest: [1, 79, 0], dist: 1 } } };
  addSoilObservation(observed, [1, 79, 0]);
  const plan = await dispatch.replan(observed, { nextTask: true });
  assert.equal(plan.tasks[0].title, "耕一格表层土");
  assert.equal(plan.tasks[0].actions[0].type, "interact");
});

test("a warning hold still allows bounded opening wood recovery after a death", async () => {
  const dispatch = new NativeDistribution({ eventBus: new EventBus(), earlyGame: true, provider: {}, filePath: null });
  dispatch.warningBlocked = { key: "stale failure" };
  const plan = await dispatch.replan(snapshot());
  assert.equal(plan.tasks[0].actions[0].type, "chop_tree");
  assert.equal(plan.tasks[0].actions[0].params.targetCount, 12);
});

test("night above Y=40 uses actual overhead cover before requesting descent", () => {
  const stock = { stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 };
  const done = { earlyGameTillDone: true, earlyGameSeedPlanted: true };
  assert.equal(selectEarlyGameWork(snapshot(stock, { is_day: false }, true), done).actions[0].type, "mine_vein");
  assert.equal(selectEarlyGameWork(snapshot(stock, { is_day: false }), done).actions[0].type, "staircase_down");
});

test("after tool loss, use spare materials to replace the pickaxe before mining", () => {
  const stock = { crafting_table: 1, iron_ingot: 3, stick: 2 };
  assert.equal(selectEarlyGameWork(snapshot(stock)).actions[0].type, "chop_tree");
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

  const stone = selectEarlyGameWork(snapshot({ wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1, cobblestone: 3, stick: 2, crafting_table: 1 }, night), { earlyGameTillDone: true, earlyGameSeedPlanted: true }).actions[0];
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
  const observed = snapshot({ stone_pickaxe: 1, wooden_pickaxe: 1, wooden_hoe: 1, wheat_seeds: 1 });
  dispatch.executorNativeState = { earlyGameTillDone: true, earlyGameSeedPlanted: true };
  const [task] = (await dispatch.replan(observed, { nativeState: dispatch.executorNativeState })).tasks;
  eventBus.emit("action-warning", { action: task.actions[0], taskId: task.id, task, warning: { code: "resource_unavailable" } });
  const [alternate] = (await dispatch.replan(observed, { repair: true, nativeState: dispatch.executorNativeState })).tasks;
  assert.equal(alternate.actions[0].type, "staircase_down");
  assert.equal(alternate.actions[0].params.ironTarget, 3);

  const action = alternate.actions[0];
  const failedDirection = action.params.direction;
  eventBus.emit("action-start", { task: alternate, action });
  action.params.steps = 2;
  eventBus.emit("action-warning", { action, taskId: alternate.id, task: alternate, warning: { code: "path_not_found" } });
  const [recovery] = (await dispatch.replan(observed, { repair: true, nativeState: dispatch.executorNativeState })).tasks;
  assert.notEqual(recovery.actions[0].params.direction, failedDirection);
});
