# dsh 推理小说写作工作流 — 集成实现方案

> 基于 deepseek-harness (develop 分支, 2026-11-17 克隆) 的代码探索结论。
> 宿主兼容基线为 commit `39163dd3`。插件套件位于 `novel-suite/`，开发 checkout 默认位于 `deepseek-harness/`。

## 当前交付优先级

1. **快速验证诡计。** 逻辑审计找反例，独立读者用无谜底提纲试解，作者将采纳的条件和替代解法写入档案。
2. **整稿守护。** 导入现有稿件并确认章节顺序，按场景关联线索与验证约束。从正文改动查询影响，按稿件与档案修订分别保存证据检查和语义审计。独立盲读使用固定正文截止点。
3. **项目档案与分发。** 从诡计或章节查档，导出作者档案、试读正文和可恢复的 JSON 备份。通过仓库构建原生 dsh bundle，兼容版本与安装步骤以 [README](README.md) 为准。

本轮验收用跨章诡计和共享线索，覆盖改稿后验证过期、证据删除、章节重排、档案恢复与干净 profile 安装。后续的持续角色模拟和看板继续参考原探索方案。

## 0. 探索结论摘要

| 结论 | 依据 |
|---|---|
| dsh 全插件架构，无特权内核，扩展 = 旁边挂插件 | docs/architecture.md:11 |
| 子 Agent 统一运行时 `ctx.subagents`：provider 注册制，`startActivation()`，`delivery:'parent'/'caller'`，`outputSchema` 结构化捕获 | packages/subagent/subagent/src/index.ts:252-292, src/structured.ts:20-158 |
| 模型侧派发工具 `subagent` 本身就是模板插件 `dsh-tool-subagent` 的实例（provider+toolName 配置，codex/fork 均如此）| packages/subagent/tool-subagent/src/index.ts:46-103; subagent-codex/cordis.patch.yml |
| 角色化 = agent preset（`preset-*` 声明行：persona + 工具裁剪 + isolate 隔离域），子 Agent 经 `agentPreset` 选择（仅 spawn 支持）| packages/preset/agent-preset/README.md:40-48; tool-subagent/src/preset-selection.ts:19-77 |
| 长文三件套：章节文件走 `ctx.fs` seam；结构化账本走 storage domain（`defineDomain`）；超大工具结果走 `spill-policy` | packages/fs/fs/src/types.ts:60; packages/storage/storage-domain/src/spec.ts:107; packages/spill/spill-policy/README.md:38-43 |
| 人机讨论：`ask_user_question`（阻塞/限时）；**子角色不能直接问人**（DELEGATED_CALLER），须在结果里带问题回 lead | docs/subsystems/user-questions.md:286-293 |
| 现成可复用：agent-team 任务看板、workflow 引擎（可插件驱动 `ctx.workflowEngine.start`）、plan-mode 验收门、goal 轮次驱动、schedule 定时复审 | packages/team, packages/workflow, packages/plan, packages/goal, packages/schedule |
| 缺口（需自定义）：谜面/谜底账本、写作阶段状态、角色化派发工具 | 无对应包 → 按 goal/team 的模式自建 |

**对 deepseek-harness 本体的改动：零。** 全部以 bundle 形式旁挂；若日后想上游化（如给 stock tool-subagent 暴露 outputSchema 参数），另议。

## 1. 总体架构

```text
                          人 (Web UI, 127.0.0.1:3080)
                          │  对话 / 验收审批 / 直接浏览子 Agent 会话
                          ▼
┌───────────────────── lead 会话 (preset-novel-lead) ─────────────────────┐
│  工具: canon_* / novel_dispatch_* / fs read/write / team_task_* /      │
│        ask_user_question / workflow / send_message / wait_agent        │
│  动态上下文: 当前阶段 + 账本摘要 (systemPrompt.context, 每步重算)        │
└──────┬───────────────────────────┬─────────────────────────┬──────────┘
       │ startActivation            │ startActivation          │ (批量 fan-out)
       ▼                            ▼                          ▼
  执笔 writer                    审计 auditors              workflow 引擎
  (preset-novel-writer,          (logic/clue/timeline,      (整卷并行起草/
   后台 delivery:parent,          delivery:caller +          批量审计)
   send_message 持续讨论)         outputSchema 结构化结论)
       │                            │
       └──── 写章节文件 ────────────┘
             (fs seam → 磁盘, 不进任何会话历史)

共享服务 (Host realm, 全树单实例):
  ctx.storyCanon  →  storage domain "story-canon" (per-record, storage-json)
  ctx.fs          →  dsh-fs-local (cwd = 小说项目目录)
```

## 2. 插件套件组成（bundle：`dsh-plugin-novel`）

目录布局：

```text
novel-suite/
├── package.json                 # name: @local/dsh-plugin-novel, "dsh": { bundle: { patch } }
├── cordis.template.yml          # 安装 patch 与开发 overlay 的共同配置源
├── personas/                    # 各角色 persona 文本（经 dsh-persona 注入）
├── locale/en.json, zh.json      # meta.title/description
└── src/
    ├── story-canon-def.ts       # 服务定义 (abstract StoryCanonService)
    ├── story-canon.ts           # 服务提供者 (storage domain 后端)
    ├── canon-tools.ts           # canon_* 工具 (公共视图/真相视图两个实例)
    ├── novel-dispatch.ts        # 定制派发插件类 (按角色实例化 N 个工具)
    ├── novel-phase.ts           # 阶段状态 + 动态上下文注入 + 验收门工具
    └── commands.ts              # /novel-phase 等人机命令
```

### 2.1 story-canon — 谜面谜底账本（能力三层拆分）

- **定义层** `story-canon-def.ts`：`declare module '@deepseek-ai/cordis' { interface Context { storyCanon: StoryCanonService } }` + `abstract class StoryCanonService extends Service`（get/query/put/update/submitChange 等）+ Request/Result 类型。
- **提供层** `story-canon.ts`：用 `defineDomain({ name:'story-canon', layout:'per-record', tables:{ characters, clues, timeline, chapters, phase } })`（packages/storage/storage-domain/src/spec.ts:107）打开 domain，经 `ctx.storageDomain.open(spec)` 注册；默认路由 `storage-json`（人类可读、可手改；高频点更新可切 `storage-sqlite`，仅改 patch 路由配置）。写操作队列化并广播 `domain/changed`。
- **消费层** `canon-tools.ts`：模型工具 `canon_get / canon_search / clue_add / clue_update / clue_link / timeline_add / chapter_register`。真相隔离见 §4。

账本在会话之外持久化，compaction 压缩历史不影响它；lead 每步由动态上下文重注入一份摘要（约几 KB），主上下文不随字数增长。

### 2.2 novel-dispatch — 定制子 Agent 派发（核心）

与 stock `subagent` 工具的区别 = 每个角色一个受约束的实例：

| 定制点 | stock tool-subagent | novel-dispatch |
|---|---|---|
| preset | 模型可选枚举 | 按实例**固定**（patch 里写死 `agentPreset`） |
| prompt | 模型自由发挥 | 自动拼装**上下文包**：任务 + 账本相关条目摘要 + 章节/大纲文件路径 + 风格指南（从 ctx.storyCanon 与 fs 组装） |
| 模型路由 | 继承父 Agent | 每实例 `agentOptions` 覆盖（审计角色用重推理模型，执笔用快模型，in-process provider 合并于父选项之上） |
| 结果 | 文本 | 审计实例强制 `outputSchema` 结构化捕获（child 侧自动挂 `structured_output` 工具，packages/subagent/subagent/src/structured.ts:20-158） |
| 深度 | host 默认 1 | 实例配置 `maxDepth`（如审计可再派 1 层章节读者） |

派发模式（两种并存，工具描述里写明各自用途）：

- **后台协同**（writer/editor）：`delivery:'parent'`，立即返回 `{kind:'activation', name}`；完成后运行时把子 Agent 最终文本+结构化结果以完成通知回注 lead，唤醒下一轮。持续讨论用 `send_message` 双向进行。
- **同步审计**（logic/clue/timeline）：`delivery:'caller'` + `await activation.result`，把 `structured` 直接格式化为工具结果返回——lead 拿到结构化结论可确定性地循环修复。现成范例：packages/workflow/workflow-ptc/src/host.ts:221-226。

核心代码草图（`novel-dispatch.ts`，模板 = packages/subagent/tool-subagent/src/index.ts:150-397）：

```ts
export const inject = ['tools', 'subagents', 'storyCanon']
export const Config = z.object({
  role: z.string(), preset: z.string(), mode: z.union([z.literal('background'), z.literal('sync')]),
  agentOptions: z.object({ provider: z.string().optional(), model: z.string().optional(), reasoningEffort: z.string().optional() }).optional(),
  maxDepth: z.number().default(1),
})
export function apply(ctx, config) {
  ctx.tools.register(defineTool({
    name: `novel_dispatch_${config.role}`, description: ROLE_DOCS[config.role],
    parameters: { /* task, chapter_path?, focus? */ },
    output: { schema: ActivationOrVerdict, render: renderDispatchResult },
    async execute(args, exec) {
      const pack = await buildContextPack(ctx.storyCanon, args, config.role)   // 账本摘要+文件路径
      if (config.mode === 'sync') {
        const act = await ctx.subagents.startActivation({
          provider: 'spawn', label: config.role, agentPreset: config.preset,
          prompt: [{ type: 'text', text: pack + '\n\n' + args.task }],
          parent: exec.agent, signal: exec.signal, delivery: 'caller',
          outputSchema: AUDIT_SCHEMAS[config.role], agentOptions: config.agentOptions,
        })
        const result = await act.result                    // structured 结论直接返回
        return { kind: 'verdict', name: act.name, structured: result.structured, text: result.output }
      }
      const act = await ctx.subagents.startActivation({ /* ..., delivery: 'parent', 无 outputSchema */ })
      return { kind: 'activation', name: act.name }
    },
  }))
}
```

patch 中按角色插 N 行同一插件（即 stock 的多实例模式）：`novel_dispatch_writer / _editor / _logic_audit / _clue_audit / _timeline_audit`。

### 2.3 角色 preset（`preset-novel-*`）

每角色一行 `@deepseek-ai/dsh-agent-preset`（config: `{id, plugins:[...]}`，参照 packages/bundle/web-app/presets/minimal.patch.yml）：

- `dsh-persona` 行：各角色写作/审计纪律（含"不得泄漏谜底到正文"等 fair-play 规则）。
- 工具裁剪：writer preset 只挂 `canon_query` 的 **public 视图实例** + fs 读写；审计 preset 挂 truth 视图实例 + fs 只读。scoped 注册进 preset 层，天然遮蔽全局同名工具（packages/core/tools/src/index.ts:199-227）。
- **不**在 preset 内提供服务 → 无需 isolate 域；story-canon 提供者挂 Host realm，lead 与全部子 Agent 共享单实例（ctx.get 选中 Host realm）。

### 2.4 novel-phase — 写作阶段状态 + 验收门

- 阶段（定题 → 大纲 → 谜题设计 → 逐章起草 → 审计 → 修订 → 成稿）存 canon 的 global 表；`ctx.systemPrompt.context({name:'novel-phase', fn})` 每步重注入当前阶段 + 检查单。
- 人工切换：`/novel-phase <phase>` 命令（`ctx.commands.register`，CommandDefinition）。命令执行直接落 agent、不经模型轮次。
- 模型侧验收门：`novel_request_approval` 工具 → `ctx.userQuestions.ask(approval 意图)`，阻塞等人批准大纲/章节（user-questions.md:25-64）。

## 3. 谜面谜底账本 schema（域表）

```ts
clues: {        // 谜面谜底对照 — 本工作流的核心资产
  id, title,
  surface: string,        // 谜面：读者可见的呈现（某章某段如何埋设）
  truth: string,          // 谜底：真实解释（真相侧信息）
  status: 'planted'|'echoed'|'resolved',
  plantedIn: chapterId[], echoedIn: chapterId[], resolvedIn?: chapterId,
  fairPlay: 'visible'|'implicit', isRedHerring: boolean,
  dependsOn: clueId[], notes: string,
}
tricks: {       // 诡计档案（场景1产出；场景3的校验不变量来源）
  id, title, surface /* 谜面 */, intendedSolution /* 解答思路 */,
  fallbackAnswers[] /* 防杠：已发现的预料外解答及其堵漏措施，防重复攻击同一角度 */,
  clueLinks: clueId[], trickLinks: trickId[] /* 场景2联动（人工采纳后写入） */,
  invariants[] /* 润色校验用：必须保留的线索句/机制/谜面呈现 */,
  status: 'drafting'|'verified'|'locked',
}
characters: { id, aliases[], publicInfo, secrets /* 谜底侧 */, whereAbouts: timelineRef[], voice }
timeline:   { id, time, event, sources: chapterId[], involves: characterId[], contradicts?: timelineId[] }
chapters:   { id, path, status: 'draft'|'reviewed'|'accepted', wordCount, summary, auditVerdicts }
phase:      global 单条 { current, checklist }
```

真相可见性：同一 canon-tools 插件两个实例——`canon_query`（config `view:'public'`，序列化时剔除 truth/secrets 字段）给 writer；`canon_query_truth`（`view:'truth'`）只给审计 preset。泄漏防护在工具层强制，而非依赖 persona 自觉。

## 4. 长文处理

1. **章节正文只落磁盘**：`dsh-fs-local` 的 `cwd` 指向小说项目目录；任何 Agent 需要正文时用 `read`（分窗）自己读，正文永不过会话历史（compaction 是有损摘要，不是知识库）。
2. **超大工具结果**：启用 `dsh-spill-policy`（`maxInlineTokens`，如 12500）——超限结果自动落盘为 spill 文件、只回传定位符 + 首尾预览。
3. **上下文包受控**：派发工具给子 Agent 的是"账本相关条目摘要 + 文件路径"，不是全文；审计子 Agent 在自己的会话里按路径读章。
4. **compaction-basic 保持 auto**（thresholdRatio 0.8 等，packages/compaction/compaction-basic/README.md:68-78）管 lead 会话卫生；账本服务在 compaction 之后依然完好。

## 5. 讨论与协作回路

- **人与 lead**：Web UI 常规对话 + `ask_user_question`（阻塞）+ 验收门（approval 意图）+ `/novel-phase` 命令。
- **lead 与 writer**：后台 writer 通过 `send_message` 与 lead 多轮讨论；writer 有问题就在轮末把问题写进结果（子角色不能直接 ask 人——DELEGATED_CALLER 限制），lead 聚合后向人提问。子会话是持久 Session，Web UI 可直接打开浏览，浏览器可经 `SubagentRuntime.prompt` 直接向子会话投递消息。
- **并行批量**（整卷起草 / 多章并行审计）：模型用 stock `workflow` 工具，或插件经 `ctx.workflowEngine.start` 驱动；注意引擎无断点续跑、脚本内无人交互钩子 → 只用于有界 fan-out，人不中途介入的批处理。
- **任务看板**：根会话启用 agent-team（`defaultEnabled: true`），章节级工作项用 `team_task_*` 管理，`blockedBy` 表达"第 3 章被谜底未决阻塞"；注意任务变更不会唤醒空闲 Agent，需配 `send_message` 提醒。
- **定时复审**：`schedule_create` 每晚对新增章节跑一轮逻辑审计。

## 6. 挂载与运行

开发循环从仓库根目录执行。先安装并构建兼容的 harness checkout。

```sh
bash novel-suite/scripts/setup.sh
bash novel-suite/scripts/dsh.sh source-doctor /path/to/novel
bash novel-suite/scripts/dsh.sh source /path/to/novel -- --no-open
```

持久安装使用构建出的 bundle，详见 [安装步骤](README.md#从-github-安装到-dsh)。

```sh
bash novel-suite/scripts/pack.sh
dsh --profile novel --from-default-profile web --dump-config >/dev/null
dsh plugin --profile novel add ./dist/dsh-plugin-novel-0.1.0.tgz
```

关键配置（patch 覆盖既有行，整块替换 config）：

| 行 | 覆盖 | 目的 |
|---|---|---|
| `subagents` 服务行 | `maxActiveSubagents: 16` | 并行审计 > 默认 8 |
| `tool-subagent-control` | `interrupt: true` | 允许打断走偏的子 Agent |
| `spill-policy` | `maxInlineTokens: 12500` | 超长审计结果落盘 |
| `tool-agent-team`（+agent-team） | `defaultEnabled: true` | 根会话默认开看板 |
| `fs-local` | `cwd: <小说项目目录>` | 正文与大纲的家 |

## 7. 实施路线图

| 阶段 | 交付 | 验收 |
|---|---|---|
| **P0 环境** | `pnpm install && build`，`dsh web` 可启动，DEEPSEEK_API_KEY 就绪 | 能对话一轮 |
| **P1 MVP** | story-canon（域+工具+真相隔离）、novel-dispatch（writer + logic_audit 两个实例）、两个 preset、overlay 启动 | 手工跑通：埋 3 条线索 → 起草 1 章 → 同步审计返回结构化矛盾清单 → 修复 |
| **P2 协作** | 全角色实例、novel-phase + 命令 + 验收门、team 看板、spill/容量/模型路由配置、定时复审、novel-sim 编排 MVP（2 视角 × 2 轮冒烟） | 完整跑通一卷：大纲审批 → 并行起草 → 审计循环 → 人工验收 |
| **P3 打磨** | 场景4 全量模拟 + playbook 四模式收敛、workflow 批量 fan-out、package 化（`dsh plugin add`）、locale/icon、README(Model Experience)、关键路径测试 | 脱离 overlay 的正式 profile 安装使用 |

## 8. 四大典型场景适配 — playbook 体系（2026-11-17 讨论确认）

> 已确认决策：① 信息边界 = **硬隔离**；② 场景2 联动提案**人工采纳**、场景3 润色稿**人工验收**、场景4 **可旁观/可打断**、其余尽量自动仅终点验收；③ 组织者手册 = **文档形态**（DM 按纪律检索引用，不做逐条闸门）；④ 场景4 编排 = **插件确定性状态机**（机制全确定性，轮末模型收敛评审作为转移条件）。

novel-dispatch 之上加一层 **novel-playbook** 编排插件：按场景装载 roster + 拓扑 + 唤醒策略，四种内置模式：

| 模式 | 场景 | 编排方式 |
|---|---|---|
| discuss 共创 | 场景1 诡计完善 | lead 模型驱动 + 防杠对抗循环 |
| audit-fanout 批量审计 | 场景2 诡计对照/联动 | workflow 引擎 fan-out + 联动提案人工采纳门 |
| pipeline 受约束改写 | 场景3 保诡计润色 | writer→完整性校验→定向打回→人工验收门 |
| simulation 多视角模拟 | 场景4 检验者 | novel-sim 插件状态机（确定性机制 + 轮末收敛评审） |

**场景1 协作者**：角色 = 诡计设计师（后台共创，多轮讨论）、防杠审计员（对抗循环：构造预料外解答，攻击解持久化为 `fallbackAnswers` 防重复角度）、线索规划员。产出 trick dossier，入 tricks 表。

**场景2 检查者**：矛盾检测按诡计分组 fan-out（避免全对全 O(n²)），结构化矛盾清单 lead 去重汇总；联动提案由精巧性设计师（全局诡计图视角）产出，**人工采纳**后写 `trickLinks`。

**场景3 写作者**：writer 上下文包注入 trick invariants（必须保留的线索句/机制/谜面呈现）；流水线 = 润色 → 完整性校验员逐项核对（线索仍埋设/真相未泄漏/机制未改）→ 违约定向打回 → 通过后**人工验收门**。

**场景4 检验者 — novel-sim 编排插件**（原方案最大增量）：

```text
每轮（确定性）:
  1. 依次唤醒各 POV 子 Agent —— sendMessage 是原生唤醒原语（空闲子 Agent 收信即开新轮）
  2. 各 POV 在【私有目录】写本轮陈述文件（内容走文件，消息只传指针+摘要，防上下文爆炸）
  3. 监听各子会话 turn/end 事件确认静止 → 汇总本轮新信息 → 摘要派发给需佐证的 POV
  4. POV 疑问路由给 DM（lead 兼任）→ DM 按组织者手册纪律答疑 → 回送提问 POV
  5. 轮末收敛评审（模型结构化输出 {converged, missingLinks[]}）→ 决定 continue / done；轮数上限兜底
容错: 陈述超时重试(≤N次) + 跳过降级 + 异常记入模拟报告
```

- **确定性边界**：轮次推进/唤醒顺序/收集/路由/超时/上限 100% 确定性；唯一语义判定点 = 轮末收敛评审，其结构化输出作为转移条件（与 workflow 引擎"确定性控制流 + agent() 返回值"同一哲学）。
- **为什么不用现成 workflow 引擎**：其 agent() 是一次性执行、无跨轮记忆、无旁观打断点；场景 4 需要持久 POV 会话（跨轮记忆）+ 可打断，故基于 `ctx.subagents` + session `turn/end` 事件自建（参照 goal-round-driver 模板）。
- **硬隔离**：POV preset 只挂私有目录 + 公共区只读 + POV 视角 canon 工具；truth 与组织者手册**物理不可及**（DM 专属目录）。DM = lead 兼任（符合"主 Agent 作为 DM"），答疑遵守手册纪律（文档检索引用）；模拟报告附带泄漏抽查作兜底。
- **人机**：全程 Web UI 可旁观（子会话即持久 Session）、`interrupt_agent` 随时打断、任意轮可插入指令。
- **产出**：模拟记录（文件）+ 验证报告（推理链是否按预期走通 / 缺口清单）→ 缺口回写 tricks/clues。

## 9. 风险与注意

- dsh 是 developer preview，API 未稳定：锁定 commit/版本，升级查 docs/upgrade-guide/。
- 子 Agent 并发槽进程内共享（ACTIVATION_LIMIT_REACHED 无排队），批量规模受 `maxActiveSubagents` 约束。
- `user-questions` 仅 root 可问；子角色问题必须经 lead 汇总。
- workflow 引擎无 resume/journal，批量失败需整批重跑——批保持小。
- storage domain 事件仅进程内；单 Host 场景无碍。
- 状态机容错：POV 未按时写陈述/答非所问 → 超时重试（≤N 次）+ 跳过降级 + 异常入模拟报告；轮数上限防失控。
- 手册为文档形态，DM 信息限制依赖纪律；建议模拟报告附泄漏抽查（事后审计兜底）。
- 模型可见 ⟺ 已记录：一切进 prompt 的内容由动态上下文/工具结果/命令事件承载，均天然入日志，无需新增 SessionEventMap 类型。
- 若日后向官方仓库贡献（如给 tool-subagent 上游 outputSchema 参数），需遵循 packages/AGENTS.md 全套门禁（coverage 100%、doc-sync、快照等）——与本套件旁挂路线互不影响。
