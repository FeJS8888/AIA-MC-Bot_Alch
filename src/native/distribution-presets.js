import { analyzeCraftingPlan } from "../action/crafting-tree.js";
import { canContinueWithoutHealing } from "./distribution-context.js";
import { needsSurfaceForWood, surfaceAscentActions } from "./surface-access.js";

const STAIR_HEADINGS = new Map([["x", [1, 0]], ["-x", [-1, 0]], ["z", [0, 1]], ["-z", [0, -1]]]);
const MINING = new Set(["fishbone_mine", "staircase_up", "staircase_down"]);
const CAVE_WORK = new Set([...MINING, "explore_cave"]);
const PICKAXES = /^(wooden|golden|stone|copper|iron|diamond|netherite)_pickaxe$/;
const position = value => Array.isArray(value) && value.length === 3 && value.every(Number.isFinite);
const itemName = item => String(item?.name || "").replace(/^minecraft:/, "");
const sameCell = (a, b) => position(a) && position(b) && a.every((v, axis) => Math.floor(v) === Math.floor(b[axis]));

export function distributionSafetyHold(status) {
  return status?.alive === false || status?.ready === false || status?.in_water
    || status?.submerged || status?.in_lava || status?.on_fire || status?.on_ground === false;
}

function clearOfHostiles(snapshot, radius) {
  const { status, entities } = snapshot;
  if (!Array.isArray(entities)) return false;
  const nearby = status.nearest_hostile;
  if (nearby != null && (!Number.isFinite(nearby.dist) || nearby.dist <= radius)) return false;
  return !entities.some(entity =>
    (entity.hostile || entity.is_hostile || ["hostile", "monster"].includes(entity.type))
    && (!position(entity.pos) || Math.hypot(...entity.pos.map((v, axis) => v - status.pos[axis])) <= radius));
}

function safeStairHeadings(snapshot, now) {
  const { status, spatial } = snapshot;
  if (!sameCell(status.pos, spatial?.origin) || spatial.dimension !== status.dimension
      || !Number.isFinite(spatial.observedAt) || now - spatial.observedAt > 15000
      || spatial.observedAt > now || !Array.isArray(spatial.columns)) return [];
  return spatial.columns.filter(column => {
    const delta = STAIR_HEADINGS.get(column.direction);
    return column.known === true && column.stepUpWalkable === true
      && delta?.[0] === column.dx && delta?.[1] === column.dz;
  }).map(column => column.direction);
}

function craftStock(items, facilities, current) {
  const seen = new Set();
  const stock = items.filter(item => {
    if (!itemName(item) || !Number.isInteger(item.count) || item.count < 1) return false;
    if (!Number.isInteger(item.slot) || item.slot < 0) return true;
    if (seen.has(item.slot)) return false;
    seen.add(item.slot);
    return true;
  });
  if (Array.isArray(facilities?.blocks) && facilities.blocks.some(block => itemName(block) === "crafting_table" && position(block.pos)
      && Math.hypot(...block.pos.map((v, axis) => v - current[axis])) <= 4)) {
    stock.push({ name: "crafting_table", count: 1 });
  }
  // Native craft expands recipes. A separate smelting operation needs its own
  // furnace and fuel checks and cannot be implied by this crafting preset.
  return { items: stock.filter(item => itemName(item) !== "raw_iron") };
}

function remainingTask(failure, continuation) {
  const task = failure.task || continuation;
  const actions = task?.actions;
  const failedAction = failure.action;
  const exact = actions?.indexOf(failedAction) ?? -1;
  const matches = actions?.map((action, index) => ({ action, index })).filter(({ action }) => action.type === failedAction.type
    && JSON.stringify(action.params || {}) === JSON.stringify(failedAction.params || {})) || [];
  const index = exact >= 0 ? exact : matches.length === 1 ? matches[0].index : -1;
  return { ...task, actions: index >= 0 ? actions.slice(index) : [failedAction] };
}

export function selectDistributionPreset(snapshot, { failure, continuation, nativeState, blocked, now }) {
  if (!failure?.action) return null;
  const { action, error } = failure;
  const { status, inventory } = snapshot;
  const observationAge = snapshot.observedAt == null ? 0 : now - snapshot.observedAt;
  const canAct = observationAge >= 0 && observationAge <= 5000
    && status?.ready === true && status.alive === true && status.on_ground === true
    && status.dimension === "overworld" && position(status.pos)
    && (status.health >= 6 || canContinueWithoutHealing(status, nativeState))
    && !distributionSafetyHold(status);
  const calm = canAct && clearOfHostiles(snapshot, 12);
  const resume = remainingTask(failure, continuation);
  if (error?.code === "cave_threat_blocked" && CAVE_WORK.has(action.type)) {
    return calm
      ? { id: "cave-resume", title: "威胁已离开，续跑原矿洞任务", task: resume }
      : { id: "cave-resume", hold: "等待矿洞周围的威胁解除和地面状态确认" };
  }
  if (!calm || !Array.isArray(inventory?.items)) return null;

  if (action.type === "chop_tree" && error?.code === "resource_unavailable" && needsSurfaceForWood(snapshot)) {
    const ascent = surfaceAscentActions(snapshot, blocked);
    if (ascent.length) return {
      id: "surface-wood-recovery", title: "先上行到地表，再补木料并续跑原任务",
      task: { ...resume, actions: [...ascent, ...resume.actions] }
    };
  }

  const carried = [...inventory.items, inventory.held, inventory.offhand].filter(Boolean);
  const hasPick = carried.some(item => PICKAXES.test(itemName(item)) && item.count !== 0);
  if (MINING.has(action.type) && ["fishbone_no_tool", "missing_tool"].includes(error?.code) && !hasPick) {
    const stock = craftStock(inventory.items, snapshot.facilities, status.pos);
    const item = ["iron_pickaxe", "stone_pickaxe", "wooden_pickaxe"]
      .find(name => analyzeCraftingPlan(name, 1, stock).ok);
    if (item && Number(inventory.empty_slots) > 0 && resume.actions.length < 16) {
      const craft = { type: "craft", params: { item, count: 1 } };
      if (!blocked(craft)) return {
        id: "replace-pickaxe", title: "按现有材料补镐并续跑原矿道",
        task: { ...resume, actions: [craft, ...resume.actions] }
      };
    }
  }

  if (action.type === "staircase_up" && error?.code === "missing_item" && hasPick) {
    const candidates = safeStairHeadings(snapshot, now)
      .filter(direction => direction !== action.params?.direction)
      .map(direction => ({ ...action, params: { ...action.params, direction } }));
    const alternate = candidates.find(candidate => !blocked(candidate));
    if (alternate) return {
      id: "natural-ascent", title: "从已确认的天然台阶方向继续上行",
      task: { ...resume, actions: [alternate, ...resume.actions.slice(1)] }
    };
  }
  return null;
}
