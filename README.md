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

## 环境要求

- Node ≥ 24.9、pnpm；deepseek-harness checkout（本仓库约定在 `../deepseek-harness`，commit `39163dd3`，2026-11-13，developer preview）
- `DEEPSEEK_API_KEY`（模型调用；启动装载不需要）——配置于 harness 仓库根 `.env` 或 Web UI 设置页

## 快速开始

```sh
cd novel-suite && bash scripts/setup.sh && npm run typecheck
cd ../deepseek-harness
pnpm dsh web --patch ../novel-suite/cordis.overlay.yml --no-open
```
