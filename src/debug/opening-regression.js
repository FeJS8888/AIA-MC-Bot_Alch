import { fork, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { NATIVE_EXE } from "../native/bridge.js";

const root = fileURLToPath(new URL("../../", import.meta.url));
const loopback = "127.0.0.1";
const username = "OpeningTest";
const testTimeoutMs = 240000;

async function freePort() {
  const listener = createServer();
  const port = await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, loopback, () => resolve(listener.address().port));
  });
  await new Promise(resolve => listener.close(resolve));
  return port;
}

function watchProcess(child) {
  const lines = createInterface({ input: child.stdout });
  let error;
  child.on("error", failure => { error = failure; });
  const closed = new Promise(resolve => child.once("close", code => resolve({ code, error })));
  return { child, lines, closed };
}

function waitForLine(process, pattern, stage, signal, timeoutMs) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const finish = (error) => {
      clearTimeout(timer);
      process.lines.off("line", onLine);
      signal.removeEventListener("abort", onAbort);
      if (error) reject(error);
      else resolve();
    };
    const onLine = line => { if (pattern.test(line)) finish(); };
    const onAbort = () => finish(signal.reason);
    const timer = setTimeout(() => finish(new Error(`${stage}超时`)), timeoutMs);
    process.lines.on("line", onLine);
    signal.addEventListener("abort", onAbort, { once: true });
    process.closed.then(({ code, error }) => finish(new Error(`${stage}失败（${error?.code || code}）`)));
  });
}

async function stopProcess(process, command) {
  if (!process) return;
  const { child, closed } = process;
  if (child.exitCode === null && child.signalCode === null) {
    if (command && child.stdin.writable) child.stdin.end(command + "\n");
    else child.kill();
  }
  const force = setTimeout(() => child.kill(), 5000);
  try { await closed; }
  finally { clearTimeout(force); }
}

export class OpeningRegression {
  state = null;
  run = null;
  controller = null;
  world = null;

  start() {
    if (this.run) return { ok: false, error: "开局重测正在运行" };
    this.state = { active: true, stage: "正在启动隔离测试服", startedAt: Date.now() };
    this.controller = new AbortController();
    this.run = this.execute(this.controller.signal).finally(() => { this.run = null; });
    return { ok: true, regression: this.state };
  }

  async stop() {
    this.controller?.abort(new Error("调试服务已停止"));
    await this.run;
    await this.closeWorld();
  }

  async closeWorld() {
    if (!this.world) return;
    const { game, scratch, state } = this.world;
    this.world = null;
    delete state.spectatorAddress;
    await stopProcess(game, "stop");
    // scratch is the absolute directory allocated by mkdtemp for this server.
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }

  async execute(signal) {
    let api, runner;
    const logRoot = path.join(root, "data", "opening-regression");
    try {
      const jar = path.resolve(root, process.env.MC_REGRESSION_SERVER_JAR || "local-server-1.21.11/server.jar");
      await access(jar).catch(() => { throw new Error("找不到 Minecraft 1.21.11 测试服务端，可用 MC_REGRESSION_SERVER_JAR 指定 JAR"); });
      await access(NATIVE_EXE).catch(() => { throw new Error("找不到原生程序，请先运行 npm run build-native"); });
      await this.closeWorld();
      await mkdir(logRoot, { recursive: true });
      this.state.logDir = await mkdtemp(path.join(logRoot, "run-"));
      const scratch = await mkdtemp(path.join(path.resolve(tmpdir()), "aia-opening-"));
      const world = this.world = { scratch, state: this.state };
      const gamePort = await freePort();
      const properties = [
        `server-ip=${loopback}`, `server-port=${gamePort}`, "online-mode=false", "level-type=minecraft:flat",
        "generator-settings={}", "level-name=opening", "difficulty=peaceful", "spawn-protection=0",
        "view-distance=5", "simulation-distance=5", "pause-when-empty-seconds=0"
      ];
      await Promise.all([
        writeFile(path.join(scratch, "server.properties"), properties.join("\n") + "\n"),
        writeFile(path.join(scratch, "eula.txt"), "eula=true\n")
      ]);
      signal.throwIfAborted();
      const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java") : "java";
      const game = world.game = watchProcess(spawn(java, ["-Xmx1G", "-jar", jar, "nogui"], { cwd: scratch, windowsHide: true }));
      game.child.stdin.on("error", () => {});
      game.child.stderr.resume();
      game.closed.then(() => { delete world.state.spectatorAddress; });
      await waitForLine(game, /Done \([\d.]+s\)!/, "测试服启动", signal, 120000);

      // Keep the same terrain and supplies across runs. All world changes are
      // made in the fresh test server before the empty-inventory bot logs in.
      const command = (text, response) => {
        const done = waitForLine(game, response, "布置测试场地", signal, 10000);
        game.child.stdin.write(text + "\n");
        return done;
      };
      this.state.stage = "正在布置固定测试场地";
      await command("forceload add -12 -12 12 12", /marked|force loaded/i);
      for (const [text, response] of [
        ["fill -12 -61 -12 12 -61 12 stone", /filled 625 block/],
        ["setworldspawn 0 -60 0", /Set the world spawn point/],
        ["gamerule minecraft:respawn_radius 0", /respawn_radius is now set to/],
        ["gamerule minecraft:advance_time false", /advance_time is now set to/],
        ["fill 2 -60 0 2 -56 0 oak_log", /filled 5 block/],
        ["fill -3 -60 -2 -3 -59 2 stone", /filled 10 block/],
        ["fill 0 -60 -4 2 -60 -4 iron_ore", /filled 3 block/],
        ["setblock -2 -60 -3 coal_ore", /Changed the block/]
      ]) await command(text, response);

      game.lines.on("line", line => {
        const player = /\[Server thread\/INFO\]: (\w+) joined the game$/.exec(line)?.[1];
        if (player && player !== username && game.child.stdin.writable) {
          game.child.stdin.write(`gamemode spectator @a[name=!${username},gamemode=!spectator]\n`);
        }
      });
      this.state.spectatorAddress = `${loopback}:${gamePort}`;

      const apiPort = await freePort();
      const config = path.join(scratch, "api.json");
      await writeFile(config, JSON.stringify({
        http: { host: loopback, port: apiPort },
        minecraft: { host: loopback, port: gamePort, version: "1.21.11" },
        auth: { type: "offline", password: randomBytes(24).toString("hex"), allowedUsers: [username] },
        readiness: { type: "direct" }
      }));
      this.state.stage = "正在启动测试 API";
      const env = { ...process.env };
      delete env.MC_AGENT_PORT;
      api = watchProcess(spawn(process.execPath, [path.join(root, "mc-agent-api", "src", "index.js"), config], { cwd: scratch, env, windowsHide: true }));
      api.child.stderr.resume();
      await waitForLine(api, new RegExp(`Multi-instance API listening on 127\\.0\\.0\\.1:${apiPort}\\b`), "测试 API 启动", signal, 20000);

      this.state.stage = "正在连接测试角色";
      runner = watchProcess(fork(path.join(root, "scripts", "local-regression.mjs"), [], {
        cwd: scratch, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"],
        env: { ...env, MC_REGRESSION_CONFIG: config, MC_REGRESSION_DATA: this.state.logDir, MC_REGRESSION_USER: username,
          NATIVE_TEST_EXE: NATIVE_EXE, MC_REGRESSION_TIMEOUT_MS: String(testTimeoutMs) }
      }));
      runner.child.stderr.resume();
      runner.child.on("message", update => {
        if (update.type === "action") this.state.stage = update.title;
        if (update.type === "result") this.state.result = update.result;
        if (update.type === "error") this.state.error = update.message;
      });
      const deadline = new AbortController();
      const waitSignal = AbortSignal.any([signal, deadline.signal]);
      try {
        const outcome = await Promise.race([
          runner.closed,
          game.closed.then(() => { throw new Error("隔离测试服提前退出"); }),
          delay(testTimeoutMs + 120000, undefined, { signal: waitSignal }).then(() => { throw new Error("开局重测超时"); })
        ]);
        this.state.passed = outcome.code === 0 && this.state.result?.ironPickaxes > 0;
        if (!this.state.passed) this.state.error ||= this.state.result ? "测试窗口内未获得铁镐" : "测试程序退出，未返回背包结果";
      } finally {
        deadline.abort();
      }
    } catch (error) {
      this.state.passed = false;
      this.state.error = error.message;
    } finally {
      await stopProcess(runner);
      await stopProcess(api);
      if (!this.state.spectatorAddress || signal.aborted) await this.closeWorld();
      Object.assign(this.state, { active: false, finishedAt: Date.now() });
      if (this.state.logDir) await writeFile(path.join(this.state.logDir, "result.json"), JSON.stringify(this.state, null, 2)).catch(() => {});
    }
  }
}
