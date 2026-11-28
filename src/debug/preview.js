import { DebugServer } from "./debug-server.js";
import { RuntimeSupervisor } from "./runtime-supervisor.js";
import { OpeningRegression } from "./opening-regression.js";

const supervisor = new RuntimeSupervisor();
const regression = new OpeningRegression();
const server = new DebugServer({
  store: { snapshot: () => ({ ...supervisor.snapshot(), regression: regression.state }) },
  host: process.env.DEBUG_UI_HOST || "127.0.0.1",
  port: Number(process.env.DEBUG_UI_PORT || 4173),
  onStart: input => supervisor.start(input),
  onStop: () => supervisor.stop(),
  onRestart: () => supervisor.restart(),
  onNewSession: input => supervisor.newSession(input),
  onRegression: () => regression.start(),
  onHint: input => supervisor.call("hint", { input }),
  onReflection: () => supervisor.call("reflection", {}, 180000),
  onSpace: () => supervisor.call("space", {}, 30000)
});
console.log(`[debug-ui] ${await server.start()}`);
const session = await supervisor.readSession();
if (session?.active && session.deadline > Date.now()) {
  supervisor.start().catch(error => console.error("[agent-start]", error.message));
}
let exiting = false;
async function close() {
  if (exiting) return;
  exiting = true;
  await Promise.all([regression.stop(), supervisor.stop()]);
  await server.stop();
  process.exit(0);
}
process.once("SIGINT", close); process.once("SIGTERM", close);
