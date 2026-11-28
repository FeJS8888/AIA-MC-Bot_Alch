import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createRuntime } from "../src/runtime.js";
import { EventBus } from "../src/core/events.js";

const root = process.env.MC_REGRESSION_DATA || "data/local-regression";
const apiConfig = JSON.parse(await readFile(process.env.MC_REGRESSION_CONFIG || "mc-agent-api/config.json", "utf8"));
const eventsPath = `${root}/events.jsonl`;
await mkdir(root, { recursive: true });

const config = {
  api: { baseUrl: `http://127.0.0.1:${apiConfig.http.port}/api/v1`, username: process.env.MC_REGRESSION_USER || "Licphel", password: apiConfig.auth.password },
  llm: { baseUrl: "", apiKey: "", model: "" },
  sessionBudget: { sessionFile: `${root}/debug-session.json`, ledgerFile: `${root}/llm-session-budget.json` },
  intervals: { strategyMs: 5000, strategyMinReplanMs: 1000, strategyPrethinkMs: 1000, strategicMs: 60000, strategicMinReplanMs: 60000, reflectionMs: 3600000, reflectionMinMs: 3600000, reflectionDebounceMs: 60000, actionRetryDelayMs: 100, observationMs: 500, tacMs: 250 },
  debug: { enabled: false, host: "127.0.0.1", port: 0 },
  routes: { filePath: `${root}/routes.json` },
  memory: { filePath: `${root}/strategy-memory.json` },
  memoryArchive: { filePath: `${root}/memory-archive.json` },
  progress: { filePath: `${root}/progress-state.json` },
  reflection: { filePath: `${root}/reflection-latest.json` },
  distributionState: { filePath: `${root}/distribution-state.json` },
  runtimeState: { filePath: `${root}/runtime-state.json` },
  native: { stateFile: `${root}/native-state.json`, executable: process.env.NATIVE_TEST_EXE },
  timing: { filePath: `${root}/task-timing-model.json`, journalPath: `${root}/task-timing-samples.jsonl` }
};

const counts = snapshot => (snapshot?.inventory?.items || []).reduce((totals, item) => {
  totals[item.name] = (totals[item.name] || 0) + Number(item.count || 0);
  return totals;
}, {});

const events = new EventBus();
const report = update => { if (process.connected) process.send(update); };
events.on("action-start", ({ task, action }) => report({ type: "action", title: task?.title || action.type }));
const record = async (type, data = {}) => {
  await writeFile(eventsPath, `${JSON.stringify({ at: Date.now(), type, action: data.action, source: data.source, error: data.error?.message || data.error?.code, warning: data.warning?.code, progress: data.progress, result: data.result })}\n`, { encoding: "utf8", flag: "a" });
};
for (const type of ["started", "action-start", "action-progress", "action-end", "action-error", "action-warning", "task-complete", "task-error", "distribution-output", "distribution-error", "strategic-output", "strategic-error", "runtime-warning", "death", "respawned", "runtime-game-disconnected"]) events.on(type, data => { record(type, data).catch(() => {}); if (["action-error", "action-warning", "death", "runtime-game-disconnected"].includes(type)) console.log(`[${type}]`, JSON.stringify(data?.error || data?.warning || data)); });

const runtime = createRuntime({ config, eventBus: events });
const deadline = Date.now() + Number(process.env.MC_REGRESSION_TIMEOUT_MS || 480000);
try {
  await runtime.start();
  const readyAt = Date.now();
  console.log("REGRESSION_STARTED");
  while (Date.now() < deadline) {
    const snapshot = runtime.worldModel.latest;
    const inventory = counts(snapshot);
    if (inventory.iron_pickaxe > 0) {
      console.log("REGRESSION_TARGET_REACHED", JSON.stringify({ pos: snapshot.status?.pos, inventory }));
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  const snapshot = runtime.worldModel.latest;
  const inventory = counts(snapshot);
  const ironPickaxes = inventory.iron_pickaxe || 0;
  report({ type: "result", result: { ironPickaxes, durationMs: Date.now() - readyAt, inventory, position: snapshot?.status?.pos } });
  if (!ironPickaxes) process.exitCode = 1;
  console.log("REGRESSION_FINAL", JSON.stringify({ status: snapshot?.status, inventory: counts(snapshot), execution: runtime.executor.snapshot() }));
} catch (error) {
  report({ type: "error", message: error.message });
  console.error("REGRESSION_FAILED", error.stack || error.message);
  process.exitCode = 1;
} finally {
  await runtime.stop({ logout: true }).catch(error => console.error("REGRESSION_STOP_FAILED", error.message));
}
