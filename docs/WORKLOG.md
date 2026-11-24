# 工作日志

## 2026-11-17 — 探索与方案

- 克隆 deepseek-harness（commit `39163dd3`，develop 分支）。
- 5 个并行探索 agent 深读框架：subagent 工具面 / preset 与工具注册 / team·workflow·goal / 长上下文与存储 / 官方插件模式（能力三层拆分、bundle 安装路径）。
- 产出 [`../PLAN.md`](../PLAN.md)：总体架构、定制派发机制、谜面谜底账本 schema、长文处理、挂载与运行、三阶段路线图；对 harness 零修改的旁挂策略。
- 四大典型场景（协作者/检查者/写作者/检验者）对照推演，新增 §8 playbook 体系与 `novel-sim` 编排设计；确认四项决策：POV 信息边界硬隔离、场景 2 联动提案人工采纳、场景 3 润色稿人工验收、场景 4 插件确定性状态机（sendMessage 原生唤醒 + turn/end 静止监听 + 轮末模型收敛评审作转移条件）、组织者手册取文档形态（DM 纪律检索）。

## 2026-11-18 — P1 实施 + 对抗审计（23-agent 工作流）

阶段：契约 → 三切片并行实现（canon / dispatch / phase）→ 集成 → 四维度对抗审计 → 逐条对抗验证 → 修复 → 复检。

- 规模：23 个 agent、约 3.01M tokens、1633 次工具调用、约 3 小时 40 分；全部完成、0 失败。
- 契约切片：`package.json` / `tsconfig.json`（589 条 paths 直查 harness src，类型检查零构建依赖）/ `scripts/setup.sh`（394 条 node_modules 符号链接，幂等）/ `src/story-canon-def.ts` 接口契约。
- 实现切片：`story-canon.ts`（551 行）+ `canon-tools.ts`（11 个工具）；`novel-dispatch.ts`（background/sync 双模式 + outputSchema）+ `audit-schemas.ts`（3 个审计角色）；`novel-phase.ts`（557 行）+ `commands.ts`（`/novel-phase`、`/novel-canon-dump`）。
- 集成切片：`cordis.patch.yml` / `cordis.overlay.yml`（8 全局行 + writer/auditor 双 preset）；修复跨切片类型问题；typecheck 0 错误。
- 审计：18 条发现（3 critical / 2 major / 13 minor）；取前 12 条派独立对抗验证员（默认立场"驳倒"），**12/12 confirmed、0 refuted**。详见 [`audit-2026-11-18.md`](audit-2026-11-18.md)。
- 修复：12 条确认项全部修复；复检员独立读文件核对落地。typecheck exit 0；`--dump-config` 全部 novel 行在树；`dsh web` 启动到就绪、0 warn/error。
- 主会话收尾：验证并修复超出验证上限的 2 条独立 minor（`character_add` 空 aliases 校验、`scripts/setup.sh` 失实注释），typecheck 复跑 exit 0。

## 2026-11-24 — 启动验证

- harness 构建产物就位；`.env` 配置 `DEEPSEEK_API_KEY`。
- `pnpm dsh web --patch ../novel-suite/cordis.overlay.yml --no-open` 启动成功：监听 `127.0.0.1:3080`，token 门禁正常（裸路径 401），装载日志无 warn/error。
- 项目仓库初始化（本仓库）。

## 待办

- [ ] P1 端到端模型冒烟：埋 3 条线索 → writer 起草 ch01 → `novel_dispatch_logic_audit` 返回结构化矛盾清单（需 API key 已就位，在 Web UI 操作）
- [ ] P2：`novel-sim` 多视角模拟编排插件（场景 4 状态机）；`clue_audit` / `timeline_audit` 派发实例挂载；team 看板接线；spill-policy 与 `maxActiveSubagents` 容量配置；模型路由（审计角色重推理模型）
- [ ] P3：workflow 引擎批量 fan-out；profile 持久化安装；locale/icon 与测试补齐
