import test from "node:test";
import assert from "node:assert/strict";
import { EventBus } from "../src/core/events.js";
import { NativeDistribution } from "../src/native/distribution.js";
import { NativeExecutor } from "../src/native/executor.js";
import { DistributionPrefetch } from "../src/scheduling/distribution-prefetch.js";

const finish = { type: "mark_anchor", params: { name: "ready" } };
const cave = { type: "explore_cave", params: { caveId: "initial", entry: [0, -55, 0], maxNodes: 2, targets: [{ item: "diamond", count: 6 }] } };
const batch = (surveyId, nodesVisited) => ({ stopReason: "node_batch_complete", surveyId, nodesVisited });

async function runBatches(action, replies, { follow = true, pauseAfterFirst = false, nativeState } = {}) {
  const eventBus = new EventBus(), calls = [], warnings = [], completions = [];
  let modelCalls = 0, index = 0;
  const distribution = new NativeDistribution({ eventBus, filePath: null, provider: {
    async createAutomationPlan() { modelCalls++; throw new Error("a known batch must not call the model"); }
  } });
  const executor = new NativeExecutor({ eventBus, bridge: { run(type, params) {
    calls.push({ type, params });
    const result = type === finish.type ? {} : replies[index++];
    return { promise: result === undefined ? Promise.reject(new Error("unexpected batch")) : Promise.resolve({
      result, state: result.route ? { fishboneRoutes: { [`fishbone:${result.laneId}`]: result.route } } : {}
    }) };
  } } });
  executor.nativeState = nativeState;
  eventBus.on("action-warning", data => warnings.push(data.warning));
  eventBus.on("task-complete", data => completions.push(data.taskId));
  if (pauseAfterFirst) eventBus.on("action-batch-continued", () => executor.pause());
  const idle = new Promise(resolve => eventBus.on("native-idle", resolve));
  executor.enqueuePlan({ planId: "original", tasks: [{ id: "recorded", actions: follow ? [action, finish] : [action] }] });
  await idle;
  return { calls, warnings, completions, modelCalls, distribution, executor };
}

test("repeated cave batches retain the authoritative cave ID and skip the original entry", async () => {
  const f = await runBatches(cave, [batch("actual-cave", 3), batch("actual-cave", 5), { stopReason: "target_reached" }]);
  const { entry, ...params } = cave.params;
  const resumed = { ...cave, params: { ...params, caveId: "actual-cave" } };
  assert.deepEqual(f.calls, [cave, resumed, resumed, finish]);
  assert.deepEqual(f.completions, ["recorded"]);
  assert.deepEqual(f.warnings, []);
  assert.equal(f.executor.completedActions, 2);
  assert.equal(f.modelCalls, 0);
});

test("a deferred surface batch remains the authoritative continuation with its dependency", async () => {
  const gather = { type: "gather_resources", params: { targets: [{ item: "leather", count: 8 }] } };
  const f = await runBatches(gather, [batch("shore", 4)], { pauseAfterFirst: true });
  f.distribution.modelBlocked = { code: "llm_budget_exhausted" };
  const plan = await f.distribution.replan({ status: { alive: true, ready: true } });
  assert.deepEqual(plan.tasks[0].actions, [{ ...gather, params: { ...gather.params, surveyId: "shore" } }, finish]);
  assert.equal(f.executor.queueLength, 2);
  assert.equal(f.modelCalls, 0);
});

test("a restarted survey does not count already recorded cells as progress", async () => {
  const nativeState = { caveSurveys: { existing: { visitedCells: { a: 1, b: 1, c: 1 } } } };
  const f = await runBatches(cave, [batch("existing", 3)], { nativeState });
  assert.deepEqual(f.calls, [cave]);
  assert.equal(f.warnings[0].code, "survey_no_progress");
});

test("unknown or unchanged survey progress, a different survey, and exhausted access stop dependents", async () => {
  const cases = [
    [[batch("same", 4), batch("same", 4)], "survey_no_progress"],
    [[batch("same", 4), batch("different", 6)], "survey_no_progress"],
    [[batch("same", undefined)], "survey_no_progress"],
    [[{ stopReason: "surveyed_reachable_frontier" }], "survey_target_unmet"],
    [[{ stopReason: "cave_return_blocked", warning: true, code: "cave_return_blocked" }], "cave_return_blocked"]
  ];
  for (const [replies, code] of cases) {
    const f = await runBatches(cave, replies);
    assert.equal(f.calls.length, replies.length);
    assert.deepEqual(f.calls.map(action => action.type), Array(replies.length).fill(cave.type));
    assert.deepEqual(f.completions, []);
    assert.equal(f.warnings[0].code, code);
  }
});

test("a finite survey without an item or experience goal runs only its requested batch", async () => {
  const bounded = { type: "explore_cave", params: { maxNodes: 2 } };
  const f = await runBatches(bounded, [batch("scout", 3)], { follow: false });
  assert.deepEqual(f.calls, [bounded]);
  assert.deepEqual(f.completions, ["recorded"]);
});

test("fishbone resumes the original lane before dependents and rejects a zero-progress batch", async () => {
  const fishbone = { type: "fishbone_mine", params: { laneId: "7" } };
  const progressed = { stopReason: "resume_required", completed: 3, laneId: "7" };
  const f = await runBatches(fishbone, [progressed, { stopReason: "lane_complete" }]);
  assert.deepEqual(f.calls, [fishbone, fishbone, finish]);
  assert.deepEqual(f.warnings, []);
  const blocked = await runBatches(fishbone, [progressed, { ...progressed, completed: 0 }]);
  assert.deepEqual(blocked.calls, [fishbone, fishbone]);
  assert.equal(blocked.warnings[0].code, "fishbone_no_progress");
});

test("advancing only a branch counts as progress, even with zero new trunk cells", async () => {
  const action = { type: "fishbone_mine", params: { laneId: "7" } };
  const previous = { branchHub: 6, branchSign: 0, branchStep: 3 };
  const result = { stopReason: "resume_required", completed: 0, laneId: "7", route: { ...previous, branchStep: 4 } };
  const nativeState = { fishboneRoutes: { "fishbone:7": previous } };
  const f = await runBatches(action, [result, { stopReason: "lane_complete" }], { nativeState });
  assert.deepEqual(f.calls, [action, action, finish]);
  assert.deepEqual(f.warnings, []);
});

test("a prefetched survey retains its dependencies and discards a later queued prediction when continuing", async () => {
  const eventBus = new EventBus(), calls = [];
  let release;
  const first = new Promise(resolve => { release = resolve; });
  const executor = new NativeExecutor({ eventBus, bridge: { run(type) {
    calls.push(type);
    return { promise: calls.length === 1 ? first : Promise.resolve({ result: { stopReason: "target_reached" }, state: {} }) };
  } } });
  executor.enqueuePlan({ planId: "survey", tasks: [{ id: "cave", actions: [cave, finish] }] }, { prefetchedFor: "earlier" });
  executor.enqueuePlan({ planId: "prediction", tasks: [{ id: "later", actions: [{ type: "inspect_state", params: {} }] }] }, { prefetchedFor: "survey" });
  const idle = new Promise(resolve => eventBus.on("native-idle", resolve));
  release({ result: batch("actual", 3), state: {} });
  await idle;
  assert.deepEqual(calls, ["explore_cave", "explore_cave", "mark_anchor"]);
});

test("model prefetch skips a survey with an explicit goal even near a predicted batch boundary", async () => {
  const eventBus = new EventBus();
  const executor = { queue: [], running: { planId: "survey", task: { id: "cave" }, action: cave } };
  let requests = 0;
  const scheduler = new DistributionPrefetch({
    eventBus, executor, getSnapshot: () => ({}), canPrefetch: () => true,
    requestPlan: async () => { requests++; },
    model: { data: { counts: {} }, distributionEstimate: () => ({ leadMs: 2000 }), flush: async () => {} }
  });
  scheduler.remaining = () => ({ ready: true, lowerMs: 1 });
  scheduler.tick();
  await Promise.resolve();
  assert.equal(requests, 0);
  assert.equal(scheduler.requested.size, 0);
  await scheduler.close();
});
