import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { NativeBridge } from "../src/native/bridge.js";

test("crafting DAG replans planks consumed while converting logs into missing sticks", async () => {
  const dir = await mkdtemp(path.join(process.cwd(), "tmp", "mc-craft-dag-"));
  const inventory = new Map([["spruce_log", 10], ["stick", 1], ["crafting_table", 1]]);
  const placed = new Map();
  const crafts = [];
  const position = [0.5, 64, 0.5];
  const api = { async request(url, { body = {} } = {}) {
    if (url === "/status") return { ok: true, result: { alive: true, ready: true, health: 20, pos: position, dimension: "overworld" } };
    if (url === "/inventory") return { ok: true, result: { items: [...inventory].filter(([, count]) => count > 0).map(([name, count]) => ({ name, count })), empty_slots: 30 } };
    if (url === "/find_blocks") return { ok: true, result: { blocks: [] } };
    if (url === "/get_block") {
      const key = body.pos.join(",");
      return { ok: true, result: { name: placed.get(key) || (body.pos[1] < 64 ? "stone" : "air"), diggable: true } };
    }
    if (url === "/place") {
      placed.set(body.pos.join(","), body.item);
      inventory.set(body.item, inventory.get(body.item) - 1);
      return { ok: true, result: { placed: body.item, pos: body.pos } };
    }
    if (url === "/dig") {
      const block = placed.get(body.pos.join(","));
      placed.delete(body.pos.join(","));
      if (block) inventory.set(block, (inventory.get(block) || 0) + 1);
      return { ok: true, result: { dug: block } };
    }
    if (url === "/craft") {
      const item = body.item;
      crafts.push(item);
      const take = (name, amount) => {
        assert.ok((inventory.get(name) || 0) >= amount, `missing ${amount} ${name}`);
        inventory.set(name, inventory.get(name) - amount);
      };
      if (item === "spruce_planks") { take("spruce_log", 1);inventory.set(item, (inventory.get(item) || 0) + 4); }
      else if (item === "stick") { take("spruce_planks", 2);inventory.set(item, (inventory.get(item) || 0) + 4); }
      else if (item === "wooden_pickaxe") { take("spruce_planks", 3);take("stick", 2);inventory.set(item, 1); }
      else throw new Error(`unexpected craft ${item}`);
      return { ok: true, result: { crafted: item } };
    }
    if (url === "/move_to") return { ok: true, result: { pos: position } };
    throw new Error(`unexpected ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile: path.join(dir, "state.json"), executable: process.env.NATIVE_TEST_EXE });
  try {
    const result = await bridge.run("craft", { item: "wooden_pickaxe", count: 1 }).promise;
    assert.deepEqual(crafts, ["spruce_planks", "stick", "spruce_planks", "wooden_pickaxe"]);
    assert.equal(result.result.crafted, "wooden_pickaxe");
    assert.equal(inventory.get("wooden_pickaxe"), 1);
  } finally {
    bridge.close();
    await rm(dir, { recursive: true, force: true });
  }
});
