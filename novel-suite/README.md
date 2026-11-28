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
- `src/novel-archive.ts` — 按项目分开的稿件、线索与诡计档案，支持影响分析和版本化审计
- `src/novel-archive-commands.ts` 与 `src/novel-archive-tools.ts` — 作者命令和档案模型工具
- `src/novel-blind-reader.ts` — 向独立读者 preset 提供解谜提纲或指定节点前的正文
- `personas/` — 角色 persona 文本。构建时将 writer 和 auditor 的 Markdown 内容写入配置。
- `cordis.template.yml` — bundle 配置源。安装包和开发 overlay 都由同一份配置源生成。

## 编排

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

## 开发循环

checkout 的兼容宿主为 deepseek-harness commit `39163dd3`。从本仓库根目录运行：

```sh
bash novel-suite/scripts/setup.sh
npm --prefix novel-suite run typecheck
bash novel-suite/scripts/dsh.sh source-doctor /path/to/novel
bash novel-suite/scripts/dsh.sh source /path/to/novel -- --no-open
```

源码模式需要预先执行 harness 的 `pnpm install --frozen-lockfile` 和 `pnpm run build`。默认 checkout 在本仓库的 `deepseek-harness/`，可用 `DSH_HARNESS_DIR` 指定位置。类型检查的源码映射以默认位置为基准。

## 持久安装

参见[从 GitHub 安装到 dsh](../README.md#从-github-安装到-dsh)。安装包包含已转译的 JavaScript、完整 patch 和 persona 文本。profile 解析器从宿主复用已声明的 dsh peer 模块，用户无需在小说项目中安装它们。归档的 npm 运行时依赖由 dsh 通过 pnpm 安装。

安装包根据启动目录绑定小说，也可通过 `DSH_NOVEL_PROJECT_ROOT` 指定项目根目录。默认诡计档案写在 dsh 主目录的 `novel-archive/`，可通过 `DSH_NOVEL_ARCHIVE_ROOT` 指定另一处作者私有目录。安装 bundle 默认开启按项目隔离的 canon 账本。旧版手工 overlay 的全局账本保留在原处，新的按项目账本从空档案开始。

## 作者操作

1. 用 `/novel-archive scan [directory]` 查看候选正文，再用 `import [directory]` 确认导入。`chapters` 显示当前章节顺序。
2. 用 `adopt-canon <id>` 采用当前项目 canon 里的诡计，或用 `templates` 查看录入模板。`put-trick`、`put-evidence`、`put-constraint` 和 `put-alternative` 可录入诡计、证据、复验条件和竞争解释。
3. 用 `chapter <id>` 查看章节承担的线索，`audit <trick-id>` 检查指定诡计。改稿后用 `impact [relative path]` 查看改动影响，用 `pending` 查看待处理项。
4. 用 `dossier <id>` 输出作者档案，或用 `share-prefix <chapter-id> [line]` 生成截止到指定位置的试读正文。用 `location` 查看导出目录。完整备份用 `backup <filename.json>`，可在空档案用 `restore <filename.json>` 恢复。

每个子命令前都加 `/novel-archive`，例如 `/novel-archive impact chapters/ch12.md`。备份、档案与试读正文生成文件并返回路径。

## 故障排查

- `dsh.sh doctor` 检查兼容版本、项目路径和 profile 配置是否包含套件所需行。实际激活由 dsh 启动诊断判定，模型派发还需要有效的 API key。
- dsh 安装时可能提示 peer 依赖未由 pnpm 安装。当前兼容宿主在运行时提供这些模块。
- 用 `DSH_BIN=/path/to/dsh` 指定已安装的 dsh，用 `DSH_NOVEL_PROFILE` 指定脚本要启动的 profile。
