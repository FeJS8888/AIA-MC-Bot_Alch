import { analyzeCraftingPlan } from "../action/crafting-tree.js";
import { needsSurfaceForWood, surfaceAscentActions } from "./surface-access.js";

const PICKAXES = ["wooden", "stone", "iron", "diamond", "netherite"];
const DIRECTIONS = ["x", "-x", "z", "-z"];
const WOOD_TYPES = ["oak", "spruce", "birch", "jungle", "acacia", "dark_oak", "mangrove", "cherry", "pale_oak"];

function orderedCraftActions(plan, inventory) {
  const stock = new Map();
  for (const item of inventory.items || []) {
    const name = String(item.name || "").replace(/^minecraft:/, "");
    stock.set(name, (stock.get(name) || 0) + Number(item.count || 0));
  }
  const woodScore = wood => (stock.get(`${wood}_planks`) || 0)
    + 4 * ((stock.get(`${wood}_log`) || 0) + (stock.get(`${wood}_wood`) || 0));
  const woodType = WOOD_TYPES.reduce((best, wood) => woodScore(wood) > woodScore(best) ? wood : best, "oak");
  const steps = [];
  const visit = node => {
    for (const child of node.children || []) visit(child);
    if (!["craft", "smelt"].includes(node.type) || !node.recipe) return;
    const amount = Math.max(1, Number(node.crafts || 1) * Number(node.outputPerCraft || 1));
    if (node.type === "smelt") {
      const source = node.recipe.inputs?.[0]?.item;
      if (source) steps.push({ type: "smelt", item: source, count: amount });
      return;
    }
    const item = node.item === "planks" ? `${woodType}_planks` : node.item;
    steps.push({ type: "craft", item, count: amount });
  };
  visit(plan.tree);

  const actions = [];
  for (const step of steps) {
    const last = actions.at(-1);
    if (step.type === "smelt") {
      actions.push({ type: "workshop", params: { mode: "smelt", item: step.item, count: step.count } });
    } else if (last?.type === "workshop" && last.params.mode === "craft") {
      last.params.items.push({ item: step.item, count: step.count });
    } else {
      actions.push({ type: "workshop", params: { mode: "craft", items: [{ item: step.item, count: step.count }] } });
    }
  }
  return actions;
}

export function isCovered(snapshot) {
  const column = snapshot.spatial?.ownColumn;
  if (!column || !snapshot.status?.pos || !snapshot.spatial?.origin
      || !snapshot.status.pos.every((value, axis) => Math.floor(value) === snapshot.spatial.origin[axis])) return false;
  const top = column.slice(-2);
  return top.some(cell => /^(?:stone|deepslate|cobbled_deepslate|cobblestone|dirt|grass_block|granite|andesite|diorite|tuff|netherrack|.*_planks)$/.test(cell.name));
}

// Inventory is authoritative for prerequisites, including after death or
// tool breakage. The long-term progress ledger is intentionally independent.
export function selectEarlyGameWork(snapshot, nativeState, failedActions = new Set()) {
  const { status, inventory } = snapshot;
  if (!status?.ready || !status.alive || !inventory || !Array.isArray(status.pos)) return null;
  if (status.in_water || status.submerged || status.in_lava || status.on_fire) return null;
  const stock = new Map();
  for (const item of inventory.items || []) {
    const name = String(item.name).replace(/^minecraft:/, "");
    stock.set(name, (stock.get(name) || 0) + Number(item.count || 0));
  }
  const count = name => stock.get(name) || 0;
  const ownsPickaxe = (...materials) => materials.some(material => count(material + "_pickaxe") > 0 ||
    inventory.held?.name === material + "_pickaxe");
  const ownedTier = PICKAXES.findLastIndex(name => ownsPickaxe(name));
  const tier = Math.max(ownedTier, ownsPickaxe("copper") ? 1 : ownsPickaxe("golden") ? 0 : -1);
  const total = pattern => [...stock].reduce((sum, [name, amount]) => sum + (pattern.test(name) ? amount : 0), 0);
  const logs = total(/_log$/);
  const wood = logs * 4 + total(/_planks$/);
  const stone = count("cobblestone") + count("cobbled_deepslate") + count("blackstone");
  const stockIron = count("iron_ingot");
  const rawIron = count("raw_iron");
  const fuel = (count("coal") + count("charcoal")) * 8 + wood * 1.5 + count("stick") * 0.5;
  const craft = item => ({ type: "craft", params: { item, count: 1 } });
  const workshopCraft = plan => orderedCraftActions(plan, inventory);
  const mine = (types, targetCount, exploreSteps) => ({
    type: "mine_vein", params: { types, targetCount, radius: 9, exploreSteps, localSearch: true }
  });
  const choose = (title, ...actions) => {
    const action = actions.find(item => !failedActions.has(JSON.stringify(item)));
    return action ? { title, actions: [action] } : null;
  };
  const direction = snapshot.spatial?.columns?.find(column => column.known && column.walkable)?.direction;
  const headings = [...new Set([direction, ...DIRECTIONS].filter(Boolean))];
  const stairs = (type, steps) => headings.map(direction => ({ type, params: { direction, steps } }));
  const covered = isCovered(snapshot);
  const [, y] = status.pos;
  const openAtNight = status.dimension === "overworld" && status.is_day === false && !covered && y >= 45;
  const topUpWood = (target, exploreSteps = 4) => ({ type: "chop_tree", params: { targetCount: target, radius: 32, exploreSteps } });
  const nearbyFacilities = (snapshot.facilities?.blocks || []).filter(block => block.dist <= 8).map(block => block.name);
  const planningInventory = {
    ...inventory,
    items: [...(inventory.items || []), ...["crafting_table", "furnace"]
      .filter(name => nearbyFacilities.includes(name) && !stock.has(name))
      .map(name => ({ name, count: 1 }))]
  };
  const woodPlan = analyzeCraftingPlan("wooden_pickaxe", 1, planningInventory);
  const rawLogDeficit = plan => plan.missing
    .filter(entry => entry.item === "log" && entry.reason === "raw_resource")
    .reduce((sum, entry) => sum + entry.missing, 0);
  const woodGatherTaskFor = (plan, exploreSteps = 4) => {
    const deficit = rawLogDeficit(plan);
    if (!deficit) return null;
    const action = topUpWood(Math.max(3, logs + deficit), exploreSteps);
    return failedActions.has(JSON.stringify(action)) ? null : action;
  };
  const woodGatherTask = (exploreSteps = 4) => woodGatherTaskFor(woodPlan, exploreSteps);
  const woodTask = (title, action) => {
    if (!action) return null;
    if (needsSurfaceForWood(snapshot)) {
      const ascent = surfaceAscentActions(snapshot, candidate => failedActions.has(JSON.stringify(candidate)));
      if (ascent.length) return { title: "先返回地表，再补充配方所需木料", actions: ascent };
      return null;
    }
    return failedActions.has(JSON.stringify(action)) ? null : { title, actions: [action] };
  };
  const failedWorkshop = plan => workshopCraft(plan).some(action => failedActions.has(JSON.stringify(action)));

  if (tier >= 2) {
    if (openAtNight) return choose("夜间转入地下作业", ...stairs("staircase_down", 4));
    const owns = name => count(name) > 0 || [inventory.held, inventory.offhand, ...Object.values(inventory.armor || {})]
      .some(item => String(item?.name).replace(/^minecraft:/, "") === name);
    const ironOrBetter = part => ["iron", "diamond", "netherite"].some(material => owns(material + "_" + part));
    const missing = [["chestplate", 8], ["leggings", 7], ["helmet", 5], ["boots", 4]]
      .filter(([part]) => !ironOrBetter(part) && !owns("copper_" + part));
    if (!missing.length || count("copper_ingot") + count("raw_copper") < 4) return null;
    if (!["axe", "shovel", "sword"].every(ironOrBetter) || !owns("shield") || count("torch") < 8) return null;
    const options = missing.filter(([, cost]) => count("copper_ingot") >= cost).map(([part]) => craft("copper_" + part));
    const deficit = missing.reduce((sum, [, cost]) => sum + cost, 0) - count("copper_ingot");
    const batch = Math.min(deficit, count("raw_copper"), Math.floor(fuel));
    const furnaceNearby = (snapshot.facilities?.blocks || []).some(block => block.name === "furnace" && block.dist <= 8);
    if (batch > 0 && (count("furnace") || furnaceNearby)) options.push({ type: "workshop", params: { mode: "smelt", item: "raw_copper", count: batch } });
    return choose("利用现有铜料补齐探索护甲", ...options);
  }
  if (tier === -1) {
    for (const item of ["iron_pickaxe", "stone_pickaxe"]) {
      const plan = analyzeCraftingPlan(item, 1, planningInventory);
      if (plan.ok && !failedWorkshop(plan)) return { title: `按配方 DAG 顺序合成${item === "iron_pickaxe" ? "铁镐" : "石镐"}`, actions: workshopCraft(plan) };
    }
    if (woodPlan.ok && logs >= 12) {
      const actions = workshopCraft(woodPlan);
      if (!failedWorkshop(woodPlan)) return { title: "按配方 DAG 顺序合成木镐", actions };
    }
  }
  if (tier === 0 && stone >= 3 && (count("stick") >= 2 || wood >= 2)) {
    const plan = analyzeCraftingPlan("stone_pickaxe", 1, planningInventory);
    if (plan.ok && !failedWorkshop(plan)) return { title: "按配方 DAG 顺序合成石镐", actions: workshopCraft(plan) };
    if (!plan.ok && failedWorkshop(plan)) return null;
    const action = woodGatherTaskFor(plan);
    if (action) return woodTask("取得石镐 DAG 所需的木料", action);
  }
  if (tier === 1 && stockIron >= 3 && (count("stick") >= 2 || wood >= 2)) {
    const plan = analyzeCraftingPlan("iron_pickaxe", 1, planningInventory);
    if (plan.ok && !failedWorkshop(plan)) return { title: "按配方 DAG 顺序合成铁镐", actions: workshopCraft(plan) };
    if (!plan.ok && failedWorkshop(plan)) return null;
    const action = woodGatherTaskFor(plan);
    if (action) return woodTask("取得铁镐 DAG 所需的木料", action);
  }
  const hostileDistance = Number(status.nearest_hostile?.dist ?? Infinity);
  if (tier === -1 && openAtNight && status.health >= 16 && hostileDistance > 8) {
    const action = topUpWood(12, 0);
    const task = action ? { title: "夜间按 DAG 缺口补开局木料", actions: [action] } : null;
    if (task && !failedActions.has(JSON.stringify(action))) return woodTask(task.title, action);
  }
  if (openAtNight || (!covered && Number(status.health) < 10 && y >= 45)) {
    const task = tier >= 0 ? choose("进入遮蔽处", ...stairs("staircase_down", 4)) : null;
    if (task) return task;
  }
  if (tier === -1) {
    const origin = status.pos.map(Math.floor);
    const columns = origin.every((value, axis) => value === snapshot.spatial?.origin?.[axis])
      ? snapshot.spatial.columns || [] : [];
    const climbs = columns.filter(column => column.stepUpWalkable && Number.isFinite(column.dx) && Number.isFinite(column.dz))
      .map(column => ({ type: "move_to", params: {
        target: [Math.floor(status.pos[0]) + column.dx, Math.floor(y) + 1, Math.floor(status.pos[2]) + column.dz],
        construct: false
      } }));
    const action = logs < 12 ? topUpWood(12) : woodGatherTask();
    if (action) {
      const task = woodTask("取得开局 12 个原木", action);
      if (task) return task;
    }
    return needsSurfaceForWood(snapshot) ? null : choose("取得第一批木料", ...climbs);
  }
  if (tier === 0) {
    if (stone < 3) return choose("取得石镐石料", mine(["stone", "deepslate"], 3, 2), ...stairs("staircase_down", 3));
    const plan = analyzeCraftingPlan("stone_pickaxe", 1, planningInventory);
    if (plan.ok && !failedWorkshop(plan)) return { title: "按配方 DAG 顺序合成石镐", actions: workshopCraft(plan) };
    if (failedWorkshop(plan)) return null;
    const action = woodGatherTaskFor(plan);
    if (action) return woodTask("补齐石镐 DAG 木料", action);
    return null;
  }
  if (stockIron >= 3) {
    const plan = analyzeCraftingPlan("iron_pickaxe", 1, planningInventory);
    if (plan.ok && !failedWorkshop(plan)) return { title: "按配方 DAG 顺序合成铁镐", actions: workshopCraft(plan) };
    if (failedWorkshop(plan)) return null;
    const action = woodGatherTaskFor(plan);
    return woodTask("补齐铁镐 DAG 木料", action);
  }
  const needed = 3 - stockIron;
  const furnaceNearby = (snapshot.facilities?.blocks || []).some(block => block.name === "furnace" && block.dist <= 8);
  const hasFurnace = count("furnace") > 0 || furnaceNearby;
  const smelt = { type: "workshop", params: { mode: "smelt", item: "raw_iron", count: needed } };
  const pending = Object.values(nativeState?.smeltBatches || {}).find(batch => batch?.input === "raw_iron" && batch.output === "iron_ingot" && batch.complete === false && Number.isInteger(batch.requested));
  if (pending) {
    const task = choose("继续原炉熔铁", { ...smelt, params: { ...smelt.params, target: pending.pos, count: pending.requested } });
    if (task) return task;
  }
  if (rawIron >= needed && hasFurnace && fuel >= needed) return choose("熔炼首批铁锭", smelt);
  if (rawIron >= needed && !hasFurnace) {
    return stone >= 8 ? choose("合成熔炉", craft("furnace")) :
      choose("补齐熔炉石料", mine(["stone", "deepslate"], 8, 2), ...stairs("staircase_down", 3));
  }
  if (rawIron >= needed && fuel < needed) return choose("补首批熔铁燃料", mine(["coal_ore", "deepslate_coal_ore"], 1, 3),
    ...(status.is_day !== false || covered ? [topUpWood(logs + 2)] : []));
  return choose("采集首批铁矿", mine(["iron_ore", "deepslate_iron_ore"], needed, 2),
    ...stairs("staircase_down", y > 20 ? 6 : 3).map(action => ({
      ...action, params: { ...action.params, ironTarget: needed }
    })),
    mine(["iron_ore", "deepslate_iron_ore"], needed, 6));
}
