# dsh-plugin-novel

基于 [deepseek-harness](https://github.com/deepseek-ai/deepseek-harness)（Cordis 全插件 agent harness）的**推理小说写作工作流**插件套件。以旁挂 bundle 形式装载，对 harness 本体零修改。

## 仓库布局

- [`novel-suite/`](novel-suite/) — 插件套件本体（story-canon 账本、canon 工具、角色化子 Agent 派发、写作阶段管理、cordis patch 编排），布局与启动见其 [README](novel-suite/README.md)
- [`PLAN.md`](PLAN.md) — 集成实现方案：架构、定制派发机制、谜面谜底账本 schema、四大典型场景 playbook 体系、实施路线图
- [`docs/`](docs/) — 工作日志与审计报告
  - [`WORKLOG.md`](docs/WORKLOG.md) — 时间线工作日志
  - [`audit-2026-11-18.md`](docs/audit-2026-11-18.md) — 23-agent 工作流的对抗审计报告（18 发现 / 12 对抗验证确认 / 全部修复）

## 核心设计一览

- **谜面谜底账本**：canon 服务（storage domain 持久化）承载 clues / characters / timeline / chapters / tricks / phase 六张表；public 视图剔除真相侧字段，真相隔离在工具层强制
- **定制子 Agent 派发**：`novel_dispatch_*` 按角色实例化——background（`delivery:'parent'` 后台协同 + `send_message` 持续讨论）与 sync（`delivery:'caller'` + outputSchema 结构化审计结论）两种模式
- **角色 preset**：writer / auditor 各自 persona + 工具面（按名 deny 的全局工具墙）+ 信息边界硬隔离
- **人机协作**：`/novel-phase` 阶段切换、`novel_request_approval` 验收门、阶段与账本摘要每步动态注入

## 从 GitHub 安装到 dsh

需要可在终端调用的 **dsh 0.2.2-rc.3**、Node.js ≥ 24.9，以及 dsh 用于管理插件的 pnpm。仓库安装脚本会构建并安装插件与 `mystery-writing` 技能，首次运行会创建 `novel` Web profile。

```sh
git clone https://github.com/Pyuuma/dsh-plugin-novel.git &&
  bash dsh-plugin-novel/novel-suite/scripts/install.sh
```

已克隆仓库时，直接运行 `bash novel-suite/scripts/install.sh`。脚本沿用已有 profile。也可以将生成的 `dist/dsh-plugin-novel-0.1.0.tgz` 作为 GitHub Release 附件分发。首次使用附件时运行 `dsh --profile novel --from-default-profile web --dump-config` 创建 profile，再运行 `dsh plugin --profile novel add ./dsh-plugin-novel-0.1.0.tgz` 安装。已有 profile 时直接运行安装命令。保留安装归档供 pnpm 后续操作。

从小说正文所在目录启动，或者用同一份 GitHub checkout 里的脚本指定项目路径：

```sh
cd /path/to/novel
dsh --profile novel

# 在任意目录检查安装，并指定要绑定的小说目录。
bash /path/to/dsh-plugin-novel/novel-suite/scripts/dsh.sh doctor /path/to/novel
bash /path/to/dsh-plugin-novel/novel-suite/scripts/dsh.sh launch /path/to/novel -- --no-open
```

模型调用需要在 dsh Web 设置中配置 API key。dsh 启动和配置检查无需 key。组合层依赖 Web profile；安装到其他已有 profile 前请确认该 profile 包含 Web 和基础工具层。

### 使用写作技能

在 dsh Web 的 Standard 会话中输入 `/mystery-writing 请帮我验证这个诡计`，或直接描述你的推理写作任务。技能入口会按任务加载快速验诡计、稿件与诡计档案、写作与整稿验证三份参考中的相关一份。 [技能入口](novel-suite/skills/mystery-writing/SKILL.md)

## 导入稿件并验证一个诡计

1. 在 Web 会话中运行 `/novel-archive scan manuscript`，预览正文目录的导入顺序。将 `manuscript` 换成实际的项目相对目录。确认后运行 `/novel-archive import manuscript`，需要调整章节顺序时使用 `order`。
2. 运行 `/novel-archive templates`，按模板创建诡计、证据和约束。导入会为每章创建一个默认场景。可以用 `chapter <章节 ID>` 查场景 ID，也可以为中长篇补登记更细的场景。
3. **快速验诡计。** 请主 Agent 先让逻辑审计员寻找反例，再把作者确认过的无谜底线索提纲交给 `novel_blind_solve_outline`，记录替代解法和仍缺的证据。作者可用 `put-alternative` 采纳、排除或保留替代解法，再用 `put-constraint` 写入修稿需要守住的条件。临时 canon 诡计可用 `adopt-canon` 复制到验证档案。
4. **整稿守护。** 用 `/novel-archive impact` 查受影响的诡计，用 `audit <诡计 ID>` 查证据是否存在及披露顺序。也可请主 Agent 批量复验证据，并在指定章节做独立盲读。程序检查登记引文和顺序，Agent 可补语义判断，分别记录版本与复验状态。
5. 用 `/novel-archive dossier <诡计 ID>` 生成私有 Markdown 档案，`backup <文件名.json>` 输出完整结构化备份。迁移时保留正文文件的相对路径，并将备份放入目标项目 `/novel-archive location` 显示的档案目录，再用 `restore <文件名.json>` 恢复到空档案。给试读者的正文可用 `share-prefix <章节 ID> [行号]` 截到指定位置后人工发送。

每个 dsh 进程绑定一个小说项目。切换小说时，从新项目目录启动另一个进程。盲读默认从第一章读到指定位置，长稿可以指定起止章节。局部选段的读者反应用于评价所选材料。用 `/novel-archive help` 查看完整命令。

[插件组成、开发和排查](novel-suite/README.md)
