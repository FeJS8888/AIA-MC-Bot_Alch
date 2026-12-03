import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NativeBridge } from "../src/native/bridge.js";

test("mine_vein probes six faces and clears a connected same-type vein after reaching its target", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-ore-vein-"));
  const stateFile = path.join(dir, "state.json");
  const dug = new Set();
  const ores = new Map([["1,64,0", "iron_ore"], ["2,64,0", "iron_ore"], ["0,64,0", "copper_ore"]]);
  const getBlockCalls = new Set();
  const api = { async request(url, { body = {} } = {}) {
    if (url === "/status") return { ok: true, result: { alive: true, ready: true, health: 20, pos: [.5, 64, .5], dimension: "overworld", on_ground: true, held: { name: "iron_pickaxe", count: 1, slot: 36 } } };
    if (url === "/inventory") return { ok: true, result: { items: [{ name: "iron_pickaxe", count: 1, slot: 36 }, { name: "raw_iron", count: dug.size }], empty_slots: 30 } };
    if (url === "/find_blocks") return { ok: true, result: { blocks: dug.has("1,64,0") ? [] : [{ name: "iron_ore", pos: [1, 64, 0] }] } };
    if (url === "/get_block") {
      const key = body.pos.join(","); getBlockCalls.add(key);
      return { ok: true, result: { name: dug.has(key) ? "air" : ores.get(key) || (body.pos[1] < 64 ? "stone" : "air"), diggable: true } };
    }
    if (url === "/dig") { dug.add(body.pos.join(",")); return { ok: true, result: {} }; }
    throw new Error(`unexpected ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile, executable: process.env.NATIVE_TEST_EXE });
  try {
    const outcome = await bridge.run("mine_vein", { types: ["iron_ore"], targetCount: 1, exploreSteps: 0 }).promise;
    assert.equal(outcome.result.currentCount, 2);
    assert.deepEqual([...dug].sort(), ["1,64,0", "2,64,0"]);
    for (const neighbor of ["2,64,0", "0,64,0", "1,65,0", "1,63,0", "1,64,1", "1,64,-1"]) assert.ok(getBlockCalls.has(neighbor), `missing six-face probe ${neighbor}`);
    assert.ok(!dug.has("0,64,0"), "the adjacent different ore is observed without bypassing the requested type filter");
  } finally { bridge.close(); await rm(dir, { recursive: true, force: true }); }
});
