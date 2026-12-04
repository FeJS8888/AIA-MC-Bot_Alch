const SURFACE_RESOURCE_Y = 48;
const TREE_GATHER_Y = 64;
const DIRECTIONS = ["x", "-x", "z", "-z"];

export function needsSurfaceForWood(snapshot) {
  const status = snapshot?.status || snapshot;
  const y = Math.floor(status?.pos?.[1]);
  if (!Number.isFinite(y)) return false;
  if (y < SURFACE_RESOURCE_Y) return true;
  if (y >= 160) return false;
  const upperColumn = snapshot?.spatial?.ownColumn?.slice(-2) || [];
  return upperColumn.some(cell => /^(?:stone|deepslate|cobbled_deepslate|cobblestone|dirt|grass_block|granite|andesite|diorite|tuff|netherrack|.*_planks)$/.test(cell.name || ""));
}

export function surfaceAscentActions(snapshot, blocked = () => false, force = false) {
  const status = snapshot?.status || snapshot;
  const y = Math.floor(status?.pos?.[1]);
  if (!Number.isFinite(y) || (!force && !needsSurfaceForWood(snapshot))) return [];

  const spatial = snapshot.spatial;
  const atObservedOrigin = Array.isArray(spatial?.origin) && spatial.origin.length === 3
    && spatial.origin.every((value, axis) => value === Math.floor(snapshot.status.pos[axis]))
    && spatial.dimension === status.dimension
    && Number.isFinite(spatial.observedAt)
    && Date.now() - spatial.observedAt >= 0 && Date.now() - spatial.observedAt <= 15000;
  const observedDirections = atObservedOrigin && Array.isArray(spatial.columns)
    ? spatial.columns.filter(column => column.known === true && column.stepUpWalkable === true
      && DIRECTIONS.includes(column.direction)
      && ((column.direction === "x" && column.dx === 1 && column.dz === 0)
        || (column.direction === "-x" && column.dx === -1 && column.dz === 0)
        || (column.direction === "z" && column.dx === 0 && column.dz === 1)
        || (column.direction === "-z" && column.dx === 0 && column.dz === -1)))
      .map(column => column.direction)
    : [];
  const directions = [...new Set([...observedDirections, ...DIRECTIONS])];
  const targetY = y < SURFACE_RESOURCE_Y ? TREE_GATHER_Y : y + 8;
  let remaining = targetY - y;
  const actions = [];
  while (remaining > 0) {
    const steps = Math.min(64, remaining);
    const direction = directions.find(candidate => !blocked({
      type: "staircase_up", params: { direction: candidate, steps }
    }));
    if (!direction) return [];
    actions.push({ type: "staircase_up", params: { direction, steps } });
    remaining -= steps;
  }
  return actions;
}
