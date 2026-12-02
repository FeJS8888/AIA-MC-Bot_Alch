import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { NativeBridge } from "../src/native/bridge.js";

test("crafting uses the nearby discovered table position instead of a stale distant table", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "tmp", "mc-nearby-table-"));
  const inventory = new Map([["cobblestone", 3], ["stick", 2]]);
  const table = [2, 64, 0];
  const position = [0.5, 64, 0.5];
  let craftTable;
  let movementCalls = 0;
  const api = { async request(url, { body = {} } = {}) {
    if (url === "/status") return { ok: true, result: { alive: true, ready: true, health: 20, pos: position, dimension: "overworld" } };
    if (url === "/inventory") return { ok: true, result: { items: [...inventory].filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })), empty_slots: 30 } };
    if (url === "/find_blocks") return { ok: true, result: { blocks: [{ name: "crafting_table", pos: table, dist: 2 }] } };
    if (url === "/get_block") return { ok: true, result: { name: body.pos.join(",") === table.join(",") ? "crafting_table" : body.pos[1] < 64 ? "stone" : "air", diggable: true } };
    if (url === "/craft") {
      craftTable = body.table;
      inventory.set("cobblestone", 0);
      inventory.set("stick", 0);
      inventory.set("stone_pickaxe", 1);
      return { ok: true, result: { crafted: "stone_pickaxe" } };
    }
    if (url === "/move_to") { movementCalls++; return { ok: true, result: { pos: position } }; }
    throw new Error(`unexpected ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile: path.join(dir, "state.json"), executable: process.env.NATIVE_TEST_EXE });
  try {
    const result = await bridge.run("craft", { item: "stone_pickaxe", count: 1 }).promise;
    assert.deepEqual(craftTable, table);
    assert.equal(movementCalls, 0);
    assert.equal(result.result.crafted, "stone_pickaxe");
    assert.equal(inventory.get("stone_pickaxe"), 1);
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
