import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NativeBridge } from "../src/native/bridge.js";

test("compiled seed collection breaks nearby grass and stops when wheat seeds appear", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-seed-collect-"));
  let grass = true, seeds = 0, digs = 0;
  const api = { async request(url, options = {}) {
    const body = options.body || {};
    if (url === "/status") return { ok: true, result: { pos: [0.5, 64, 0.5], alive: true, ready: true, health: 20, dimension: "overworld", on_ground: true } };
    if (url === "/inventory") return { ok: true, result: { items: [{ name: "wooden_hoe", count: 1 }, ...(seeds ? [{ name: "wheat_seeds", count: seeds }] : [])], empty_slots: 30 } };
    if (url === "/find_blocks") {
      assert.deepEqual(body.types, ["short_grass", "tall_grass"]);
      return { ok: true, result: { blocks: [{ name: "short_grass", pos: [1, 64, 0], dist: 0.7 }] } };
    }
    if (url === "/get_block") return { ok: true, result: { name: body.pos?.join(",") === "1,64,0" && grass ? "short_grass" : "air", pos: body.pos, diggable: true } };
    if (url === "/dig") { digs++; grass = false; seeds = 1; return { ok: true, result: {} }; }
    throw new Error(`unexpected API request ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile: path.join(dir, "state.json"), executable: process.env.NATIVE_TEST_EXE });
  try {
    const outcome = await bridge.run("collect_seeds", { radius: 10, maxGrass: 12 }).promise;
    assert.equal(outcome.result.stopReason, "seed_acquired");
    assert.equal(outcome.result.seeds, 1);
    assert.equal(digs, 1);
  } finally { bridge.close(); await rm(dir, { recursive: true, force: true }); }
});

test("compiled farm interaction verifies one exposed till and plants in the same tile", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-opening-farm-"));
  const stateFile = path.join(dir, "state.json");
  const soil = [1, 64, 0]; let soilName = "grass_block", plantName = "air"; const interactions = [];
  const api = { async request(url, options = {}) {
    const body = options.body || {};
    if (url === "/get_block") {
      const pos = body.pos || [body.x, body.y, body.z];
      const name = pos.join(",") === soil.join(",") ? soilName : pos.join(",") === "1,65,0" ? plantName : "air";
      return { ok: true, result: { name, pos, diggable: true } };
    }
    if (url === "/inventory") return { ok: true, result: { items: [{ name: "wooden_hoe", count: 1 }, { name: "wheat_seeds", count: 1 }], empty_slots: 30 } };
    if (url === "/interact") {
      interactions.push(body);
      if (![body.x, body.y, body.z].every(Number.isFinite)) throw new Error("interact needs x/y/z coordinates");
      if (body.item === "wooden_hoe") soilName = "farmland";
      if (body.item === "wheat_seeds") plantName = "wheat";
      return { ok: true, result: { interacted: true } };
    }
    throw new Error(`unexpected API request ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile, executable: process.env.NATIVE_TEST_EXE });
  try {
    const tilled = await bridge.run("interact", { pos: soil, item: "wooden_hoe" }).promise;
    assert.equal(tilled.state.earlyGameTillDone, true);
    assert.deepEqual(tilled.state.earlyGameTillPos, soil);
    const planted = await bridge.run("interact", { pos: soil, item: "wheat_seeds" }).promise;
    assert.equal(planted.state.earlyGameSeedPlanted, true);
    assert.deepEqual(planted.state.earlyGameSeedPos, soil);
    assert.deepEqual(interactions.map(({ item, x, y, z }) => ({ item, x, y, z })), [
      { item: "wooden_hoe", x: 1, y: 64, z: 0 },
      { item: "wheat_seeds", x: 1, y: 64, z: 0 }
    ]);
  } finally { bridge.close(); await rm(dir, { recursive: true, force: true }); }
});

test("compiled farm never sends a second till click after an uncertain response", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "mc-opening-farm-once-"));
  const soil = [1, 64, 0]; let clicks = 0;
  const api = { async request(url, options = {}) {
    const body = options.body || {};
    if (url === "/get_block") return { ok: true, result: { name: body.pos?.join(",") === soil.join(",") ? "grass_block" : "air", pos: body.pos } };
    if (url === "/inventory") return { ok: true, result: { items: [{ name: "wooden_hoe", count: 1 }], empty_slots: 30 } };
    if (url === "/interact") { clicks++; return { ok: false, error: { code: "timeout", message: "response lost" } }; }
    throw new Error(`unexpected API request ${url}`);
  } };
  const bridge = new NativeBridge({ api, stateFile: path.join(dir, "state.json"), executable: process.env.NATIVE_TEST_EXE });
  try {
    await assert.rejects(bridge.run("interact", { pos: soil, item: "wooden_hoe" }).promise, error => error.code === "timeout");
    await assert.rejects(bridge.run("interact", { pos: soil, item: "wooden_hoe" }).promise, error => error.code === "till_already_attempted");
    assert.equal(clicks, 1);
  } finally { bridge.close(); await rm(dir, { recursive: true, force: true }); }
});
