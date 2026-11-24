# dsh-plugin-novel (novel-suite)

基于 deepseek-harness 的推理小说写作插件套件——以旁挂 bundle 形式装载，不修改 harness 本体。完整方案见 `../PLAN.md`。

## 布局

- `src/story-canon-def.ts` — canon 服务契约（Service Definition：接口 + 类型 + Context 声明合并）
- `src/story-canon.ts` — canon 服务提供者（storage domain 后端，`ctx.storyCanon`；`backend` 取 storage hub 注册名 `json` / `sqlite`）
- `src/canon-tools.ts` — `canon_*` 模型工具（public / truth 双视图，真相侧字段按视图剔除；一个实例一个视图，写工具仅 truth 实例可挂）
- `src/novel-dispatch.ts` — 角色化子 Agent 派发（`novel_dispatch_*`，background / sync 两模式；一行一个角色）
- `src/audit-schemas.ts` — 审计角色的 outputSchema（`logic_audit` / `clue_audit` / `timeline_audit` 三角色齐备，当前挂载 `logic_audit`）
- `src/novel-phase.ts` — 写作阶段状态 + 动态上下文注入 + 验收门工具（`novel_request_approval`）
- `src/tool-restrict.ts` — preset 作用域的全局工具限制行（`tools.restrict` 的声明式封装；必须挂在 preset 组合内）
- `src/commands.ts` — `/novel-phase` 与 `/novel-canon-dump` 人机命令
- `personas/` — 角色 persona 文本。patch 里的 `dsh-persona` 行在装载时经 `!!js` 读取 `personas/{writer,auditor}.md`（此处是唯一权威文本）；lead 目前运行在部署默认 preset（standard）上、未挂 persona，`personas/lead.md` 是预留给 P2 lead preset 接线的文本，当前没有装载方。
- `cordis.patch.yml` — bundle 层（正式安装用）
- `cordis.overlay.yml` — 开发 overlay，内容与 patch 一致（`--patch` 热迭代用）

## 编排（cordis.patch.yml / cordis.overlay.yml）

全局（宿主树）行，lead 在部署默认 preset（standard）上可见：

| 行 id | 指向 | 说明 |
|---|---|---|
| `novel-story-canon` | `src/story-canon.ts` | canon 账本服务，`backend: json`（base bundle 已挂 storage / storage-json / storage-domain） |
| `novel-canon-tools-truth` | `src/canon-tools.ts` | truth 视图 canon 工具（读 + 写），全局仅 lead 可用 |
| `novel-phase` | `src/novel-phase.ts` | 阶段上下文 + 验收门工具 |
| `novel-commands` | `src/commands.ts` | `/novel-phase`、`/novel-canon-dump` |
| `novel-dispatch-writer` | `src/novel-dispatch.ts` | `novel_dispatch_writer`，background，preset `preset-novel-writer`，ledger public |
| `novel-dispatch-logic-audit` | `src/novel-dispatch.ts` | `novel_dispatch_logic_audit`，sync，preset `preset-novel-auditor`，ledger truth |
| `preset-novel-writer` | `@deepseek-ai/dsh-agent-preset` | 写手 preset（见下） |
| `preset-novel-auditor` | `@deepseek-ai/dsh-agent-preset` | 审计 preset（见下） |

preset 内部行（scoped 注册遮蔽全局同名工具；`tool-restrict` 按名字 deny 该 preset 的 Agent 不得见的宿主面工具——全局 truth 写工具、派发工具、审批门与 preset 声明面之外的 harness 全局工具；deny 只过滤被点名的工具，preset 自有 scoped 行保持可见。注意：这里不能用 `allow` 名单，注册表会把组合 Agent 继承到的所有工具——包括 preset 自己的 scoped 注册——都过一遍链上限制，仅豁免查看 Agent 自己层的注册）：

- **preset-novel-writer**：`dsh-persona`（personas/writer.md）+ `dsh-tool-fs`（读 + 写，无 apply_patch）+ `canon-tools` public 实例 + `dsh-tool-subagent-control`（`send_message` / `list_agents` / `wait_agent`，`interrupt: false`——后台 writer 经 `send_message` 与 lead 持续讨论）+ `tool-restrict`（deny 名单）
- **preset-novel-auditor**：`dsh-persona`（personas/auditor.md）+ `dsh-tool-fs`（只读）+ `canon-tools` truth 实例（九个写工具开关全部关闭）+ `tool-restrict`（deny 名单，与 writer 一致）

行内模块 `name` 一律用绝对路径：patch 文件不改变 profile 的模块解析基准（见 harness 教程 `docs/user/develop/basic/index.md`）。

## 开发循环

```sh
bash scripts/setup.sh          # 建立 node_modules 符号链接到 ../deepseek-harness
npm run typecheck              # 严格类型检查
cd ../deepseek-harness
pnpm dsh --profile web --patch ../novel-suite/cordis.overlay.yml --dump-config   # 校验插件树
pnpm dsh web --patch ../novel-suite/cordis.overlay.yml --no-open                 # 启动 Web UI（无需 API key）
```

验证边界：`--dump-config` 与启动只验证装载（行在树中、模块导入、激活无失败）；preset 内部行与 persona 文本在首次 Agent 绑定该 preset 时才求值/激活，需带 `DEEPSEEK_API_KEY` 的真实会话做端到端确认。

## 持久安装

patch 行指向本目录的绝对路径，套件不作为 npm 包分发。把 `cordis.patch.yml` 的 `insert` 行并入目标 profile 的 patch 层（`$DSH_HOME/profiles/<name>/cordis.patch.yml`），之后 `dsh --profile <name> web` 即可装载；开发迭代继续用 `--patch` overlay。

## 故障排查

- 启动失败会点名未激活的行与原因（导入失败、config 求值失败、缺服务等），`--dump-config` 可在装载前核对合并后的树。
- `story-canon` 在装载时校验 `backend` 名已在 storage hub 注册（`json` / `sqlite`），路由归属 storage-domain 行的 `backend` / `routes` 配置。
