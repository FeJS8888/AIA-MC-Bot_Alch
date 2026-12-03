import { readFileSync } from "node:fs";
import { ConversationStore } from "./conversation-store.js";
import { isDirectCombatThreat } from "../tac/combat-target.js";
import { SessionBudget } from "./session-budget.js";

const NAVIGATION_RECOVERY_RULE = "导航施工可直接调用 navigation_recover、bridge_to、ladder_climb、staircase_down、staircase_up，不要求之前某次 move_to 失败；上一次动作可能与当前路线无关，旧记忆中的该限制已取消。根据当前目标和真实空间选择工具，工具可先尝试直接到达当前目标。路径中的 air/cave_air 已是净空，跳过挖掘；未知、void_air、液体不是安全通路。向上时优先沿已有实体支撑的相邻列清理头部净空，必要时在四个水平朝向中改走可挖的天然阶梯；不要仅为向上而先挖 stone/deepslate 再放在脚下，也不要用 bridge_to 代替上行。没有天然支撑路线时报告受阻，不循环补采石料。只有任务明确要求架桥或垫柱时才计划采集放置材料。";
const COMBAT_DISTANCE_RULE = "战斗约束：普通工作期间不要追击远处僵尸或其他敌对生物。只有实体距离很近（约 4 格以内）、垂直高度基本对齐且 API 没有标记为不可见时才安排 attack；直线距离较远、目标可能在头顶/脚下或被方块遮挡时继续当前工作，只有 hurt、death 或明确紧急危险才由 Tac 介入。";
const OPTIONAL_ENCHANTING_STRATEGY_RULE = "附魔属于可选分支：优先复用附近已经观察到的附魔台和书架；材料或设施长期不足时只保留已完成的镐、剑或护甲附魔并结束，书架和剩余附魔不得阻塞主线。";
const BUILDING_RULE = "建筑模块：build_house 是 C++ 长脚本，默认在已确认安全位置建造7×7、三格墙高的小家，保留门口并自动完成窗洞、可用玻璃窗和屋脊；一次提交完整几何，材料不足在施工前 warning 并保留断点，禁止改成逐块模型施工。";
const STRATEGIC_SYSTEM_PROMPT = `你是 Minecraft 生存智能体的 Strategic 层，负责长期路线和战略目标，不负责直接调用工具。只返回合法 JSON，不要输出 Markdown。
决策顺序：①先读 layer_context 中标为当前实测/当前进度的字段；②选一个最早未完成且当前可推进的阶段目标；③只输出长期目标和路线，不输出动作。字段缺失时不要猜，保留目标并写入 risks/constraints。不要把历史计划当作当前库存或当前进度。
Strategy 只在开局和阶段变化时生成，不设固定周期轮询。工作期间由自动化脚本持续推进，Strategy 不输出逐块动作；已进入更高工具等级即视为低等级工具需求满足。
${OPTIONAL_ENCHANTING_STRATEGY_RULE}
最新用户目标与debugHints优先于早期路线；已完成钻石装备时直接推进附魔，不重复早期阶段。
主要依据 layer_context.earlySurvivalFlow 的顺序阶段，并参考 layer_context.primaryTacticalReference（用户提供的战术表）：先采集12～16个原木→工作台落地→木棍/木镐→6石头→石斧/石镐→累计32原木、4块肉并尽量收羊毛→安全斜向下→临时火柴盒基地并放工作台、合成熔炉和箱子→Y=40附近水平鱼骨采煤→Y=10附近水平鱼骨采铁→铁镐与盾牌→铁剑和其余铁甲。先用实际背包、装备、坐标和工作区判断当前阶段，已完成部分不得重做；材料不足时先安排对应采集/合成，不能跳过本地预检。羊毛是尽力目标，不应为此陷入危险或无限搜寻。Y=40/Y=10 是用户指定的路线目标，不保证矿物生成；煤按燃料需要、铁按装备需求收集。安全、食物、白天/夜间风险可调整执行时机，但不要擅自改变阶段依赖。只在开局或阶段变化时更新战略，脚本执行期间并行思考长期目标，避免输出逐块采掘或局部反复移动指令。
用户任务在 layer_context.mission 中；若有该任务，只规划完成清单和安全路线，不提前进入下界。局部空间信息在 layer_context.spatial，用它判断路线风险，不能将某类方块数量误当地图。
背包中拥有更高级工具时，低级工具要求视为已满足，不要回头制作或采集低级工具。
Strategy 仅由开局和阶段变化触发。记忆中的旧报错只描述当时的局部失败，不构成永久禁用 fishbone_mine、route_navigate 或 staircase 的理由。工具已修复、坐标或环境变化后，根据当前实测结果使用长自动化脚本，不要退化为每次1到3格的模型调度；普通中距移动约8到10格。
规划时间跨度为数分钟到数十分钟。保持任务连贯，除非死亡、严重危险、目标完成、资源状态改变或人工提示，否则不要频繁更换主线。根据当前环境、历史记忆和 Distribution 的执行情况，给出可供短期分发层选择的阶段目标、路线锚点、风险约束和工作原则。
JSON 格式：{"mission":"长期使命","horizon":"阶段时间跨度","objectives":[{"id":"目标ID","title":"目标名","goal":"可验证目标","priority":数字,"status":"pending|active|blocked|done","constraints":["约束"]}],"route":["阶段路线或锚点"],"risks":["必须持续注意的问题"],"principles":["工作原则"]}。
不要输出具体 API 动作，不要聊天，不要追击远处或不可见的敌对生物。导航施工不要求历史寻路失败；由 Distribution 根据当前目标与空间选择，不能把旧恢复权限限制当成长期禁令。长期路线应指向地表/据点等真正目的地，局部台阶和往返验证交给 Distribution，不要把反复左右移动、反复验同一小段通路当阶段目标；记录真实高度或距离目的地的进展。`;
const CONTINUITY_RULE = "任务连续性：layer_context.taskContinuity.mode 为 continue_and_improve 时，继承 activeTask 的 id、title、goal，只改进尚未执行的动作。参考 execution.completedActions/currentAction，避免重做已完成或正在做的步骤。移动和采集进度不是切换任务的理由。发生新危险、任务失败、目标失效或收到新的人工提示时可重新评估。";
const OPTIONAL_ENCHANTING_RULE = "附魔是可选分支：优先复用 layer_context.visibleBlocks.facilities 中已观测的附魔台和书架；长时间材料不足或设施不可达时保留已完成部分并结束，书架和剩余附魔可以放弃，不得阻塞资源采集、采矿或生存主线。";
const TAC_SYSTEM_PROMPT = `你是 Minecraft 的紧急生存辅助。只返回 JSON：{"urgent":false,"reason":"简短事实","responses":["shield|flee|shelter|eat|attack"]}。
只判断现在是否存在直接危险，不规划普通工作。先看生命、氧气、火/液体状态、附近敌对生物及安全退路；combat=false 时只补充判断传统阈值遗漏的组合危险。证据不足或没有直接危险时 urgent=false。危险明确时 urgent=true，responses 最多 3 项，按保命优先排序；优先盾牌/撤离到已验证位置，不追击远处或不可见目标。只输出允许的响应名称，不生成 API 参数，不猜测未观察到的状态。`;

const SYSTEM_PROMPT = `你是 Minecraft 生存智能体的短期 Distribution 层。只返回合法 JSON，不要输出 Markdown。
固定决策顺序：①只读本轮 layer_context 的当前库存、进度、执行状态和失败信息；②先看 craftDecisions；③选择一个目标和允许的动作。库存以物品 ID 精确区分，raw_copper、raw_iron、copper_ingot、iron_ingot 不能互换。craftDecisions[].craftAllowed=false 时禁止合成该目标，只处理 missing 中明确列出的缺口；true 才允许合成。known=false 或 craftAllowed=null 表示本地知识不完整，不得假称预检通过；不要猜配方，可继续其他明确可做的工作。previousAttempt.craftCalled=false 表示没有执行合成，不代表材料已足够。字段缺失或相互矛盾时不得猜库存/配方，停止该合成并报告冲突。不得沿用旧库存、旧失败描述或重复已满足目标。
${NAVIGATION_RECOVERY_RULE}
${COMBAT_DISTANCE_RULE}
${OPTIONAL_ENCHANTING_RULE}
${BUILDING_RULE}
如果 layer_context.strategicPlan 存在，它是长期 Strategy 的约束和方向。你只负责把其中一个当前阶段目标分解成少量可执行 Action；不要擅自改变长期使命，也不要在没有完成/失败/危险变化时切换主线。Action 是自动化脚本的适配层：脚本返回 warning 或可恢复错误时，先理解失败条件，再调整位置、方向、空间尺寸或前置工作；不要原样重发失败动作。能换等价安全位置、改为两格高通道或由脚本先开辟空间时，改方案继续目标。当 taskContinuity.mode="repair_and_continue" 时，优先继承 failedTask 的目标和可验证完成条件，修复失败条件后重新委派完整脚本；当 mode="continue_incomplete" 时必须延续 activeTask 的同一工作、资源种类、目标数量和方向，直至 continuationProgress 的目标满足，严禁切换矿道、另开方向或插入其他主线任务。不要因为上一轮队列被清空就报告“无工作”或生成空 tasks。只有未知/危险地形、死亡、缺少关键工具且无法补足等情况才暂停主线并报告。
${CONTINUITY_RULE}
当 layer_context.taskContinuity.mode="plan_next" 时，调度器已按任务剩余时间与模型实测耗时提前请求下一计划：只准备它完成后的下一份短期任务，保持长期主线；不要重放正在执行的脚本或已完成的动作，也不要继承当前任务ID。计划会排队等待当前任务结束后才执行，资源未实际入包前不得宣称已达成目标。
空间约束：先读取 layer_context.spatial（自身列、四周支撑/脚部/头部/额外净空与分层截面）。nearest 是方块位置，不能直接当站立点；鱼骨巷道只清理脚部和头部两格，不额外挖第三格。未知不是空气，禁止随机扩挖或破坏重要设施。navigation_recover 用 {"target":[x,y,z]}；staircase_up/down 每次最多两级，优先使用 columns 中已验证的方向。
columns.stairCandidate.standAt 是候选站立坐标，dig 是仍需清理的障碍；若 stepUpWalkable 已成立先走该台阶。向下施工必须使用 staircase_down 或明确 direction="down" 的几何：下一落脚列的 feet/head/额外净空必须低于当前脚部 Y，不能把当前脚部以上的 Y-1/Y-2 方块当作“下行”障碍。任何名为 down/descend 的任务都必须以实际 status.pos 重新计算目标；执行后实际脚部 Y 未下降就停止并重新观察。向上施工同理只能使用 staircase_up 或明确 direction="up"。离开地下以真实高度提升和接近地表据点衡量进展，禁止反复在同一小段通路左右往返。长期计划和旧记忆中的历史失败门槛已取消；可直接调用施工技能，以当前目标、支撑和净空检查决定是否施工。
若 layer_context.mission 存在，优先完成其 missing 清单；资源足够的项目不再采集，不能提前进入下界。
JSON 格式：{"rationale":"简短决策摘要","priorities":["优先级"],"tasks":[{"id":"任务ID","title":"任务名","goal":"目标","actions":[{"type":"动作名","params":{}}],"maxAttempts":数字}],"delegation":[{"role":"角色","objective":"子智能体目标","priority":数字}]}。
允许的动作：move_to、route_navigate、dig、mine_continuous、dig_many、dig_nearest、place、interact、use_item、attack、shoot、craft、window_view、window_act、equip、posture、dismount、drop、navigation_recover、bridge_to、ladder_climb、staircase_down、staircase_up、flatten_area。暂时不要聊天，也不要生成 chat 动作。
高自动化主力动作还有 chop_tree、mine_vein、fishbone_mine。砍树提交一个 chop_tree，targetCount 是当前背包原木总目标。采集已暴露指定矿脉用 mine_vein，targetCount 是背包中对应矿物掉落物的总目标，不是新增数量；例如已有2个raw_iron、还缺1个，应传targetCount=3，不能传1（会立即视为完成）。鱼骨矿道调用只需传 laneId（矿道编号）和 stopWhen（退出条件）；不指定矿种、数量目标或时间预算，长度和支巷间距由脚本内部默认参数控制。C++ 固定矿道起点、方向与总长度，先完成并记录约32格主道区段，再按固定坐标完成该区段支巷，之后继续延伸同一主道；中断时先恢复未完成支巷，不另开矿道；沿途发现任何矿物都先挖当前范围内可安全触及的矿物，扫完后回到原巷坐标继续。脚本独占普通动作队列，期间不接受分发插队、不切换任务。stopWhen 支持 lane_complete、danger、no_tool、inventory_full；危险、无工具和背包满始终是硬退出条件。只有 stopReason=resume_required 才允许同一矿道续跑；danger 交给 Tac，no_tool/inventory_full 停止等待重新分发。鱼骨巷道净空严格两格（脚部与头部），不得挖第三格；进度保存主道、支巷端点和当前坐标。鱼骨脚本不自动下到指定Y；下矿另行调用阶梯技能。阶梯上下挖掘会自动扫描下一步和两侧近矿，采集后回填侧壁，不要再为同一阶梯单独插入逐块挖矿或回填动作。不要给脚本内部逐块挖掘生成LLM动作。
move_to 默认检查支撑与脚/头两格净空，并在等价落脚点中优先选择与当前位置Y相同或相近者；精确施工坐标可用 exact:true 禁止替换。craft.count 是期望产物数量，火把/木棍每次配方产出4个，脚本会向上取整计算原料，不用把count当成配方次数；材料检查由本地代码完成，不伪造 requirements/materials 绕过。
equip 参数必须严格使用 {"item":"物品名称","slot":"hand|off-hand|head|torso|legs|feet"}。slot 是装备栏位名称，不是背包 slot 数字；不要把 inventory.items[].slot（例如 33）填入 equip.slot。主手用 hand，盾牌用 off-hand，头盔/胸甲/护腿/靴子分别用 head/torso/legs/feet。已在目标装备栏里的物品无需重复装备；workshop craft 的 total=true 也包含已穿戴的同名盔甲。collect_drops 可按 types 物品名和 radius 补收近处掉落物；砍树已自动补收原木，不用为每块原木另发拾取任务。临时工作台在整批 workshop 合成成功后才回收，失败时保留位置用于续作。
剑、斧、镐等武器/工具必须留在主手，禁止把它们装备到 off-hand 来尝试空手挖掘、绕过附魔解析或其他接口错误；旧记忆中的副手工具试验不能沿用。enchantments is not iterable 等 internal 错误属于接口内部故障，记录并停止同类失败操作，不能由装备切换假称已修复。
用户数据中的 layer_context 是当前周围环境的权威摘要，包含位置、维度、生命、饥饿、危险、附近实体、可见方块、背包、进度和近期事件，也可能包含可复用的 routeMemory 锚点和路线、StrategyMemory 的短期事实，以及 memoryArchive 的长期经验和归档窗口观察。先全面分析环境，再突出危险和对当前工作的关键信息。优先复用 memory.facts 和 memoryArchive.entries 中仍然有效的窗口观察，不要无理由重复查看同一个箱子；如果长期记忆记录了相同窗口的内容，只有目标、坐标或物品状态明显变化时才再次 window_view。箱子、熔炉、工作台、附魔台、村民等带窗口目标禁止使用 interact；查看窗口使用 window_view，取放或选择物品使用 window_act。
layer_context.craftDecisions 是本地配方计算的本轮结论：按 target、requested、known、craftAllowed、missing、processing 行动，不要自己改写数量或用相似物品替代。known=false/craftAllowed=null 表示配方知识不完整，不能自行推断为可合成。inventoryQuickReference 是速查信息；inventory.items 是当前库存明细。craftReadiness 是其他常用目标的材料预检。不要假设本上下文含有 craftingTree；只读取实际存在的字段。
资源采集请成批执行；施工 dig 只挖指定方块，绝不自动扩散，目的为 staircase 时按精确坐标清理。批量采集使用 mine_continuous（参数 {"pos":[x,y,z],"maxBlocks":6}）或 dig_many（参数 {"types":[方块名],"radius":半径,"limit":数量}，也可传 positions）。基础石料（石头、圆石、深板岩等）在普通计划中每种累计最多采集 12 块，没有明确用途时禁止反复囤积；只有为了当前楼梯、工具或建筑任务才使用 purpose="staircase"、purpose="mine" 或 bulk=true。
如果 layer_context.routeMemory 中存在 from/to 锚点路线，优先使用 route_navigate，参数为 {"from":"锚点名","to":"锚点名"}；首次记录路线时可以附带模糊 waypoints（坐标附近的点）。运行时会把不合法途经点替换为最近的合法站立点，合法原点保持不变，并过滤相距小于 5 格的中间点。锚点之间和途经点之间优先多用 move_to/route_navigate，避免每次重新规划复杂路线。
如果某条经常经过的路线附近地形长期凌乱、频繁导致寻路失败，可以在确认没有箱子、熔炉、工作台、岩浆或其他重要方块后使用 flatten_area 做小范围平整。参数为 {"center":[x,y,z],"radius":4,"targetY":y,"placeItem":"cobblestone","digTypes":["dirt","grass_block","stone"]}；这是低频维护任务，必须明确指定范围和方块，不要为了普通移动主动平整大面积地形。
navigation_recover 可按目标高差自动选择搭桥、梯子、向下楼梯或向上楼梯；bridge_to、ladder_climb、staircase_down、staircase_up 可直接指定方式，无需历史寻路失败。施工后复核实际位置并继续普通寻路。导航每次只处理一个目标工作；如果已有同一寻路任务正在执行或排队，不要重复提交。不要声称看到了 API 未提供的信息；禁止命令、管理员接口、读取世界存档或违反比赛规则的行为。任务应短小、可恢复。rationale 仅写简短决策依据摘要，不要输出隐藏的逐字内部推理。`;

const QWEN_DISPATCH_REFERENCE = readFileSync(new URL("../../docs/qwen-dispatch-guide.txt", import.meta.url), "utf8");

function parseJson(text) {
  const content = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  const candidate = (fenced ? fenced[1] : content).trim();
  const start = candidate.indexOf("{");
  let depth = 0, quoted = false, escaped = false;
  for (let i = start; start >= 0 && i < candidate.length; i++) {
    const char = candidate[i];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) {
      try { return JSON.parse(candidate.slice(start, i + 1)); }
      catch { break; }
    }
  }
  throw Object.assign(new Error("模型回复缺少可解析的 JSON 对象"), { code: "llm_invalid_json" });
}

export class OpenAICompatibleProvider {
  constructor({ baseUrl, apiKey, model, timeoutMs = 60000, fetchImpl = fetch, onTrace = () => {}, providerName = "distribution", conversationFile = null, conversationMaxTurns = 6, conversationMaxChars = 90000, sessionFile = "data/debug-session.json", ledgerFile = "data/llm-session-budget.json" }) {
    this.baseUrl = String(baseUrl || "").replace(/\/$/, "");
    this.apiKey = apiKey; this.model = model; this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl; this.onTrace = onTrace; this.providerName = providerName;
    this.conversations = new ConversationStore({ filePath: conversationFile, identity: `${this.baseUrl}:${model}`, maxTurns: conversationMaxTurns, maxChars: conversationMaxChars });
    this.inFlight = new Map();
    this.budget = new SessionBudget({ sessionFile, ledgerFile });
  }

  async complete(layer, system, request, temperature, { timeoutMs = this.timeoutMs, noThink = false, signal } = {}) {
    if (!this.baseUrl || !this.apiKey || !this.model) {
      const missing = [!this.baseUrl && "模型地址", !this.apiKey && "API Key", !this.model && "模型名称"].filter(Boolean);
      throw Object.assign(new Error(`模型配置不完整：缺少${missing.join("、")}。请在启动控制中补充并点击启动以应用配置`), { code: "llm_not_configured" });
    }
    // Different layers remain concurrent; serialize only turns of one layer.
    const previous = this.inFlight.get(layer) || Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      await this.conversations.load();
      const boundedSession = Boolean(this.budget.session()?.tokenBudget);
      const conversation = boundedSession ? { messages: [{ role: "system", content: system }, { role: "user", content: JSON.stringify(request) }], retainedTurns: 0, compacted: true } : this.conversations.prepare(layer, system, request);
      const outputLimit = layer === "tac" ? 512 : layer === "reflection" ? 1400 : layer === "strategic" ? 2200 : 3000;
      const budgetTicket = this.budget.reserve(layer, conversation.messages, outputLimit);
      const controller = new AbortController();
      const abortFromCaller = () => controller.abort();
      if (signal?.aborted) abortFromCaller();
      else signal?.addEventListener("abort", abortFromCaller, { once: true });
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      const startedAt = Date.now();
      this.onTrace({ type: "llm-request", provider: layer, model: this.model, request, conversation: { retainedTurns: conversation.retainedTurns, compacted: conversation.compacted } });
      try {
        const response = await this.fetch(`${this.baseUrl}/chat/completions`, {
          method: "POST", signal: controller.signal,
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({ model: this.model, temperature, response_format: { type: "json_object" }, messages: conversation.messages, ...(boundedSession ? { max_tokens: outputLimit } : {}), ...((boundedSession || noThink) && /deepseek/i.test(this.model + this.baseUrl) ? { thinking: { type: "disabled" } } : {}) })
        });
        if (!response.ok) throw new Error(`${layer} 模型 HTTP ${response.status}`);
        const body = await response.json();
        this.budget.settle(budgetTicket, body.usage);
        const content = body.choices?.[0]?.message?.content;
        this.onTrace({ type: "llm-response", provider: layer, usage: body.usage || null, model: body.model || this.model, content, durationMs: Date.now() - startedAt });
        if (typeof content !== "string" || !content.trim()) throw new Error("模型返回了空内容");
        const result = parseJson(content);
        try { await this.conversations.commit(layer, system, conversation.messages, content); }
        catch { this.onTrace({ type: "llm-storage-warning", provider: layer, error: { message: "对话记录保存失败，本轮决策仍可执行" } }); }
        return result;
      } catch (error) {
        const failure = error?.name === "AbortError" && controller.signal.aborted
          ? signal?.aborted
            ? Object.assign(new Error(`${layer} 模型请求已取消`), { code: "llm_cancelled" })
            : Object.assign(new Error(`${layer} 模型请求超时（${Math.round(timeoutMs / 1000)} 秒），已取消`), { code: "llm_timeout" })
          : error;
        this.onTrace({ type: "llm-error", provider: layer, error: { message: failure.message, code: failure.code }, durationMs: Date.now() - startedAt });
        throw failure;
      } finally { clearTimeout(timeout); signal?.removeEventListener("abort", abortFromCaller); }
    });
    this.inFlight.set(layer, pending);
    try { return await pending; }
    finally { if (this.inFlight.get(layer) === pending) this.inFlight.delete(layer); }
  }

  createPlan({ context, activePlan, signal }) {
    return this.complete(this.providerName, SYSTEM_PROMPT, { layer: "distribution", layer_context: context, activePlan }, 0.2, { signal });
  }
  createAutomationPlan({ context, activePlan, noThink = false, signal }) {
    return this.complete("distribution", QWEN_DISPATCH_REFERENCE, { layer: "distribution", layer_context: context, activePlan }, 0.1, { timeoutMs: 120000, noThink, signal });
  }
  createStrategy({ context, activePlan, distribution = null, signal }) {
    return this.complete("strategic", STRATEGIC_SYSTEM_PROMPT, { layer: "strategic", layer_context: context, activeStrategicPlan: activePlan, distribution }, 0.15, { signal });
  }
  createTactics({ context, combat = false, signal }) {
    return this.complete("tac", TAC_SYSTEM_PROMPT, { context, combat }, 0.1, { timeoutMs: 3000, signal });
  }
  createReflection({ events = [], hints = [], currentPlan = null, strategicPlan = null, memoryArchive = null, environment = null, signal }) {
    const system = `你是 Minecraft Agent 的 Reflection 层。请用中文总结经验教训，返回合法 JSON，格式为 {"document":"Markdown 文档","lessons":["经验"],"nextHints":["提示"]}。
先按 observed 实测状态判断，再看事件与记忆。结论只选“已确认成功 / 明确失败或警告 / 尚未确认”；不得把相似物品当成同一物品，事件文本不能覆盖 observed 当前库存。失败经验只保留一个可执行的条件变化建议；证据不足就写“未确认”。
只根据给定事件、observed实测状态和已有记忆判断成功与失败。observed里的库存和装备是最近实测证据，即使长脚本尚未返回，也可据此确认已经取得的资源；反之动作成功不能证明库存增加。不能把 API 格式错误、目标尚未到达或背包未变化说成成功。空间判断应区分脚部坐标、支撑、头部和额外净空；不得从方块数量推断可行走通路。发现相同错误重复时明确建议停止该参数并重新观察。保留仍然有效的经验，不重复粘贴全部历史，不输出隐藏推理。`;
    const compact = events.slice(-80).map(item => ({ at: item.at, type: item.type, layer: item.layer, label: item.label, detail: item.detail, action: item.action, error: item.error, durationMs: item.durationMs }));
    const stock = {};
    for (const item of environment?.inventory?.items || []) stock[item.name] = (stock[item.name] || 0) + (Number(item.count) || 0);
    const status = environment?.status || {};
    const observed = environment ? { at: environment.observedAt, position: status.pos, health: status.health, food: status.food, alive: status.alive, busy: status.busy, stock, held: status.held || environment.inventory?.held, armor: environment.inventory?.armor, offhand: environment.inventory?.offhand, emptySlots: environment.inventory?.empty_slots } : null;
    return this.complete("reflection", system, { layer: "reflection", observed, events: compact, hints: hints.slice(-30), currentPlan, strategicPlan, memories: memoryArchive?.entries?.slice(0, 16).map(entry => ({ kind: entry.kind, summary: entry.summary })) || [] }, 0.1, { signal });
  }
}

export class HeuristicStrategyProvider {
  async createStrategy({ snapshot }) {
    const status = snapshot.status || {};
    const hostile = snapshot.entities?.find(entity => (entity.type === "hostile" || entity.type === "monster") && isDirectCombatThreat(status, entity));
    return {
      mission: "先保证生存，再沿稳定路线持续积累资源和能力",
      horizon: "未来 10-30 分钟",
      objectives: [
        ...(hostile ? [{ id: "survive-threat", title: "处理近距离威胁", goal: "只处理近距离且可见的敌对生物", priority: 100, constraints: ["不要追击远处或被方块遮挡的目标"] }] : []),
        { id: "progress", title: "持续推进当前资源目标", goal: "完成当前 Distribution 正在执行的阶段任务", priority: 70, constraints: ["任务未完成且环境稳定时保持目标连续"] }
      ],
      route: ["修整区", "地表资源区", "矿洞入口"],
      risks: ["生命和食物下降", "岩浆、坠落和死亡掉落"],
      principles: ["优先复用已验证路线", "一次只推进一个主线工作", "普通石料按用途和配额采集"]
    };
  }

  async createPlan({ snapshot }) {
    const status = snapshot.status || {};
    const items = new Set((snapshot.inventory?.items || []).map(item => item.name));
    const hostile = snapshot.entities.find(entity => (entity.type === "hostile" || entity.type === "monster") && isDirectCombatThreat(status, entity));
    if (hostile) {
      return {
        rationale: "附近有敌对生物，先处理直接威胁，再继续收集资源。",
        priorities: ["生存", "战斗"],
        tasks: [{ id: `defend-${hostile.id}`, title: "处理附近敌对生物", goal: "确保战斗中存活", maxAttempts: 1, actions: [
          { type: "posture", params: { shield: items.has("shield") } },
          { type: "attack", params: { entity_id: hostile.id, timeout: 12000 } }
        ] }],
        delegation: []
      };
    }
    if (status.health && status.health < 14) {
      const food = ["cooked_beef", "cooked_porkchop", "bread", "baked_potato"].find(item => items.has(item));
      if (food) return { rationale: "生命值偏低，先补充食物恢复生命，再继续探索。", priorities: ["生存"], tasks: [{ id: "eat", title: "恢复生命", goal: "补充饥饿值并恢复生命", maxAttempts: 2, actions: [{ type: "use_item", params: { item: food, timeout: 10000 } }] }], delegation: [] };
    }
    return {
      rationale: "当前没有明显紧急危险；先把背包原木补到12个，再进入木工具阶段。",
      priorities: ["生存", "资源收集"],
      tasks: [{ id: "gather-visible-wood", title: "采集开局原木", goal: "背包达到12个原木", maxAttempts: 2, actions: [
        { type: "chop_tree", params: { targetCount: 12, radius: 24, exploreSteps: 4 } }
      ] }],
      delegation: []
    };
  }
}


