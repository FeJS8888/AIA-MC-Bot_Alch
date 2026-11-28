import { mkdir, mkdtemp, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "../../base.js";
import rcon from "../../mc-agent-api/src/readiness/rcon.js";

const normalizeUrl = value => String(value || "").replace(/\/+$/, "");

export async function connectResetAdmin(api, file = process.env.BOT_RESET_ADMIN_FILE || "data/bot-reset-admin.json") {
  let settings;
  try { settings = JSON.parse(await readFile(file, "utf8")); }
  catch (error) {
    if (error.code === "ENOENT") throw new Error("当前服务器未配置 Bot 重置管理连接（data/bot-reset-admin.json）");
    throw error;
  }
  if (!settings.apiBaseUrl || normalizeUrl(api.baseUrl) !== normalizeUrl(settings.apiBaseUrl)) {
    throw new Error("重置管理连接与当前 Bot 的 API 地址不匹配");
  }
  let { port, password } = settings;
  if (settings.serverProperties) {
    const properties = await readFile(path.resolve(path.dirname(file), settings.serverProperties), "utf8");
    const value = key => properties.split(/\r?\n/).find(line => line.startsWith(key + "="))?.slice(key.length + 1);
    if (value("enable-rcon") !== "true") throw new Error("当前 Minecraft 服务器的 RCON 未启用");
    port = Number(value("rcon.port"));
    password = value("rcon.password");
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !password) {
    throw new Error("重置管理连接缺少有效的 RCON 端口或密码");
  }
  if (settings.spawn !== undefined && (!Array.isArray(settings.spawn) || settings.spawn.length !== 3 || !settings.spawn.every(Number.isFinite))) {
    throw new Error("重置出生点须为三个数字坐标");
  }
  const admin = rcon.create({ host: "127.0.0.1", port, password }, path.dirname(file));
  try { await admin.command("list"); }
  catch (error) {
    admin.close();
    throw new Error(`无法连接当前服务器的 RCON（${error.code || error.message}）`);
  }
  return { ...admin, spawn: settings.spawn };
}

export async function connectResetPlayer(api, admin) {
  const client = new Agent(api.username, api.password, { baseUrl: api.baseUrl });
  try {
    const login = await client.login();
    const player = login.bot_username;
    if (typeof player !== "string" || !/^[A-Za-z0-9_]{3,16}$/.test(player)) throw new Error("API 未返回可确认的 Minecraft 玩家名");
    await client.connect();
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const status = (await client.status().catch(() => null))?.result;
      if (status?.ready && status.alive && status.username === player && await admin.includesPlayer(player)) {
        return { client, player };
      }
      await delay(500);
    }
    throw new Error(`未能在重置管理连接上确认在线角色 ${player}`);
  } catch (error) {
    if (client.token) await client.logout().catch(() => {});
    throw error;
  }
}

export async function resetPlayer(admin, { player, client }) {
  // Commands target the exact authenticated profile. Use the game API to
  // check the inventory before gameplay is started again.
  if (!/^[A-Za-z0-9_]{3,16}$/.test(player)) throw new Error("无效的 Minecraft 玩家名");
  const target = `@a[name=${player},limit=1]`;
  const spawn = admin.spawn ? admin.spawn.join(" ") : "~ ~ ~";
  const teleport = await admin.command(`execute in minecraft:overworld run tp ${target} ${spawn}`);
  if (!teleport.startsWith(`Teleported ${player} to `)) throw new Error("服务器未确认 Bot 已回到开局位置");
  await admin.command(`gamemode survival ${target}`);
  await admin.command(`effect clear ${target}`);
  await admin.command(`clear ${target}`);
  for (let slot = 0; slot < 27; slot++) {
    await admin.command(`item replace entity ${target} enderchest.${slot} with minecraft:air`);
  }
  for (const unit of ["levels", "points"]) await admin.command(`experience set ${target} 0 ${unit}`);
  await admin.command(`advancement revoke ${target} everything`);
  await admin.command(`recipe take ${target} *`);
  await admin.command(`effect give ${target} minecraft:instant_health 1 5 true`);
  await admin.command(`effect give ${target} minecraft:saturation 1 19 true`);
  const enderChest = await admin.command(`data get entity ${target} EnderItems`);
  const level = await admin.command(`experience query ${target} levels`);
  const points = await admin.command(`experience query ${target} points`);
  if (!enderChest.trim().endsWith("[]") || !/\b0 experience levels\b/.test(level) || !/\b0 experience points\b/.test(points)) {
    throw new Error("服务器回执未确认末影箱和经验已清空");
  }
  for (let attempt = 0; attempt < 12; attempt++) {
    const [inventory, status] = await Promise.all([client.inventory(), client.status()]);
    const bag = inventory.result;
    if (status.result?.username === player && Array.isArray(bag?.items) && bag.items.length === 0
        && !bag.held && !bag.offhand && !Object.values(bag.armor || {}).some(Boolean)) return;
    await delay(250);
  }
  throw new Error("公开 API 未确认当前 Bot 的背包与装备已清空");
}

export async function archiveBotState(config, {
  sessionFile, ledgerFile, archiveDir = "data/bot-resets"
}) {
  const files = [
    config.routes?.filePath || "data/routes.json", config.memory?.filePath || "data/strategy-memory.json",
    config.memoryArchive?.filePath || "data/memory-archive.json", config.progress?.filePath || "data/progress-state.json",
    config.reflection?.filePath || "data/reflection-latest.json", config.distributionState?.filePath || "data/distribution-state.json",
    config.runtimeState?.filePath || "data/runtime-state.json", config.llm?.conversationFile || "data/llm-conversations.json",
    config.native?.stateFile || "data/native-state.json", config.timing?.filePath || "data/task-timing-model.json",
    config.timing?.journalPath || "data/task-timing-samples.jsonl", sessionFile, ledgerFile,
    config.sessionBudget?.sessionFile, config.sessionBudget?.ledgerFile,
    "data/runtime-events.jsonl", "data/runtime-events.jsonl.previous", "data/token-usage.json"
  ];
  const sources = [...new Set(files.filter(Boolean).flatMap(file => {
    const absolute = path.resolve(file);
    return [absolute, absolute + ".bak", absolute + ".tmp"];
  }))];
  await mkdir(archiveDir, { recursive: true });
  const archive = await mkdtemp(path.join(path.resolve(archiveDir), "reset-"));
  const moved = [];
  try {
    for (const [index, source] of sources.entries()) {
      const destination = path.join(archive, `${index}-${path.basename(source)}`);
      try {
        await rename(source, destination);
        moved.push([source, destination]);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  } catch (error) {
    for (const [source, destination] of moved.reverse()) await rename(destination, source);
    throw error;
  }
  return archive;
}
