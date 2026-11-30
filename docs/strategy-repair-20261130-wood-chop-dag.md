# 木材采集与 DAG 合成策略修复报告

日期：2026-11-30

## 问题

开局调度器用 `原木 × 4 + 木板` 估算材料，达到估算值后直接派发单层 `craft wooden_pickaxe`。生产 Native 执行器虽然支持递归 DAG，但早期调度没有把这个能力作为决策条件；旧的 JavaScript 合成预检只检查背包中已经存在的木板和木棍。

因此，背包中已有足够原木却缺少即时木板、木棍或工作台时，合成会报告 `missing_ingredients`。失败动作记录又触发 `targetCount: logs + 2` 的回退，形成“继续砍树—再次合成失败”的循环，最终出现砍到 52 个木头仍不停手。

## 为什么已有 DAG 检查没有阻止问题

`analyzeCraftingPlan()` 只生成了理论上的依赖树和缺口信息，早期调度器仍使用独立材料估算，并没有根据 DAG 的 `ok` 和 `missing.reason` 选择动作。DAG 也没有自动改变已经发出的动作；调用方必须把可执行的计划交给 `workshop`，或者只在 DAG 明确缺少原始资源时继续采集。

## 修复策略

- 木镐、石镐和铁镐的决策统一调用 `analyzeCraftingPlan()`。
- DAG 完整时派发 C++ `workshop(mode: craft)`，由 Native 递归执行原木、木板、木棍和工作台依赖。
- 只有 DAG 报告 `log/raw_resource` 缺口时才派发 `chop_tree`，目标数量按实际缺口计算，不再按当前木头数量盲目递增。
- 相同 workshop 合成失败后不再回退到扩大砍树目标。
- 早期本地调度在重复 warning 已被阻断时停止抢先派发，交由统一 warning gate 保持暂停状态。

## 代码变更

- `src/native/early-game.js`：接入 DAG 分析；增加 workshop 合成动作；按原木缺口决定采集；对重复合成失败停止重试。
- `src/native/distribution.js`：`warningBlocked` 时不再进入早期本地分支。
- `test/early-game-dispatch.test.js`：更新木镐动作语义，并增加 52 个原木不继续砍树、合成失败不扩大目标的回归测试。

## 验证

- `node --check src/native/early-game.js`：通过。
- `npm test -- --test-name-pattern "early-game|crafting|warning"`：72 个测试通过。
- 关键回归覆盖：3 个原木走 workshop DAG；52 个原木不会派发 chop_tree；相同 workshop 失败后不再派发扩大目标的砍树动作。

## 验证边界

本次修复验证了调度决策和 Native workshop 接口的策略一致性。真实 Minecraft 环境中的树木搜索、库存更新和 C++ 执行时序仍需在运行环境中观察；若库存快照未及时刷新，调度器会等待下一次环境变化，而不会继续扩大砍树目标。

## DAG 顺序派发补充（同日）

复核发现，上一版虽然用 DAG 决定是否派发合成，但只将最终工具作为单个 workshop 目标交给 C++ 递归展开；JavaScript 调度层本身没有明确派发依赖顺序。当前改为深度优先后序读取 DAG，将具体产物按依赖先后放入 `workshop(mode: craft, items)` 批次。木镐开局会先生成木板，再合成工作台、补木板和木棍，最后合成木镐；C++ workshop 按该列表顺序逐项执行 `/craft`。

预检还会把 8 格内已观测到的工作台和熔炉视作可用设施，避免把已有设施误算成需要从原料重新制作。增加了合成列表顺序、附近工作台复用和原木缺口的回归检查；针对性测试 13/13 通过。真实世界中工作台可达性及服务端合成响应仍需运行观察。
