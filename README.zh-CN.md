# DocRelay — 代码与文档的关系型同步系统

[**English**](README.md)

[![CI](https://github.com/seek-hope/docrel/actions/workflows/ci.yml/badge.svg)](https://github.com/seek-hope/docrel/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/doc-relay)](https://www.npmjs.com/package/doc-relay)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)

像管理数据库一样管理文档。DocRelay 把外键、级联更新（CASCADE）、CHECK 约束等关系型数据库概念用于代码与文档同步，无需手动标注。

重构代码时，DocRelay 会提示 AI Agent（或你本人）哪些文档段落需要更新，也可以直接完成机械性修改。

## “同步”的边界与持久验证

DocRelay 明确区分三类工作：

- **机械更新**：重写内联 docstring、精确替换文档中的签名，或重新运行文档生成器。
- **语义审阅**：函数实现变化、说明文字变化、新的强映射和有歧义的重构候选需要人或 Agent 确认。
- **持久验证**：`.docrelay/baseline.json` 保存最近接受的代码、文档与强映射快照，并应提交到仓库。`check --fresh` 先扫描当前工作区再比较，因此新 checkout 和 CI 不依赖本地 SQLite 历史也能得到同样结论。

```bash
doc-relay scan
doc-relay review                    # 审阅自动映射
doc-relay check --accept            # 接受已审阅的初始状态
# 提交 .docrelay/config.yaml 和 .docrelay/baseline.json。

# 日常修改代码后：
doc-relay check --strict --fresh
doc-relay sync --all-stale
doc-relay ack --doc docs/api.md#login  # 审阅后确认原说明仍准确
```

基线记录已审阅证据，不等于语义正确性的数学证明。未关联文档和弱模糊匹配会显示在 `status` 与 `review` 中，不会被静默计为已监控。

## 核心理念

> 数据库靠外键保证引用完整性——代码和文档为什么不能？

| 数据库概念 | DocRelay 实现 |
|-----------|------------|
| 主键 (PK) | 基于位置的符号 ID — `SHA256(语言:全限定名:类型)`；保守的重命名/移动迁移保留关联并保留旧 ID 别名 |
| 外键 (FK) | 符号 ↔ 文档段落映射表（JOIN 表） |
| ON UPDATE CASCADE | 代码变更 → 自动更新关联文档（按文档类型可配置策略） |
| CHECK 约束 | Git hooks 在提交/推送前校验文档同步状态 |
| WAL 日志 | 完整的变更日志追踪每次符号修改 |

DocRelay 使用 [Codegraph](https://github.com/colbymchenry/codegraph) 枚举符号，并自行依据唯一证据追踪重构：同位置且同正文的重命名、同签名移动、唯一实现指纹。歧义候选保持独立，等待审阅，不猜测关联。

## 快速开始

### 安装

```bash
npm install -g doc-relay
```

> **npm >= 12：** 默认会阻止 install 脚本，但 DocRelay 的 SQLite 驱动
> （`better-sqlite3` v13）已为所有主流平台提供 N-API 预编译二进制，
> 全局安装可直接使用。没有预编译二进制的冷门平台需要从源码构建；
> 若 `doc-relay` 启动报错 "native binding was not built"，请运行
> `npm install -g doc-relay --allow-scripts=better-sqlite3`。

### 在项目中使用

```bash
cd your-project

# 一键初始化（配置 + 数据库 + git hooks + 扫描）
doc-relay init

# 查看文档健康度
doc-relay status
```

### CLI 命令一览

| 命令 | 描述 |
|------|------|
| `doc-relay init` | 一键初始化：配置、数据库、git hooks、代码扫描 |
| `doc-relay status` | 总关联/强关联覆盖率、受监控文档、本地同步与持久验证状态 |
| `doc-relay check` | 对照已接受基线检查文档；`--fresh` 先扫描，`--strict` 用于 CI 门禁 |
| `doc-relay check --accept` | 将干净、已审阅的工作区接受为 `.docrelay/baseline.json` |
| `doc-relay impact <文件...>` | 展示哪些文档受代码变更影响 |
| `doc-relay sync --symbol <id>` | CASCADE 更新某个符号关联的文档（接受裸符号名） |
| `doc-relay ack --doc <id>` / `--all` | 确认已审阅且内容仍准确的文档段落（接受 `file#anchor`） |
| `doc-relay ack --removed <id>` | 接受已删除章节及完整观测中确认不存在的关联 |
| `doc-relay confirm` | 批准待处理映射（支持 `--all`） |
| `doc-relay reject` | 拒绝待处理映射（支持 `--all`、`--pattern`） |
| `doc-relay link create --symbol <id> --doc <id>` | 手动创建映射 |
| `doc-relay diff <符号id>` | 查看符号的变更历史 |
| `doc-relay history` | confirm/reject 决策的审计记录（`--limit`、`--symbol`、`--format`） |
| `doc-relay scan` | 扫描代码库发现符号（`--incremental`、`--dry-run`） |
| `doc-relay review` | 过期/待处理文档的审查队列 |
| `doc-relay watch` | 监听代码库并在变更时重新扫描（`--daemon` 后台运行） |
| `doc-relay health` | 14 项健康检查（配置、数据库、hooks、codegraph、新鲜度） |
| `doc-relay export-mappings` | 导出 `.docrelay/mappings.json` 供 CodeGraph 集成 |
| `doc-relay install-hooks` | 安装 pre-commit / post-commit / pre-push / prepare-commit-msg hooks |
| `doc-relay annotate-commit` | 向提交信息追加 DocRelay 摘要行（供 prepare-commit-msg 钩子使用） |
| `doc-relay integrate` | 自动检测 AI Agent 并写入 DocRelay 配置 |
| `doc-relay gc` | 回收代码库中已不存在的符号 |
| `doc-relay backup` / `doc-relay restore` | 备份 / 恢复 DocRelay 数据库 |
| `doc-relay reset` | 删除并重建 DocRelay 数据库（破坏性操作，`--force` 跳过确认） |
| `doc-relay config show/validate` | 查看或校验配置 |
| `doc-relay mcp` | 在 stdio 上启动 MCP server（供 Agent MCP 配置使用） |
| `doc-relay update` | 通过 npm 更新 DocRelay 到最新版本 |

### MCP Server 用法

在 Agent 的 MCP 配置中添加：

```json
{
  "mcpServers": {
    "docrelay": {
      "command": "npx",
      "args": ["-y", "doc-relay", "mcp"],
      "env": {
        "DOCRELAY_PROJECT_ROOT": "${workspaceFolder}"
      }
    }
  }
}
```

运行 `doc-relay integrate` 可自动写入该配置（自动检测 Claude Code、Codex、OpenCode、Oh My Pi 等）。

DocRelay 提供 18 个 MCP 工具（与 CLI 对应）：`docrelay_status`、`docrelay_check`、`docrelay_impact`、`docrelay_sync`、`docrelay_sync_all`、`docrelay_link`、`docrelay_confirm`、`docrelay_reject`、`docrelay_ack`、`docrelay_diff`、`docrelay_history`、`docrelay_scan`、`docrelay_review`、`docrelay_integrate`、`docrelay_watch`、`docrelay_watch_status`、`docrelay_refresh`、`docrelay_health`。

### 配置（`.docrelay/config.yaml`）

```yaml
project: my-project
doc_dirs:
  - docs
  - README.md
code_dirs:
  - src
strategies:
  inline: auto_update       # 代码内注释 — 直接改写源文件
  standalone: auto_update   # Markdown 文档 — 精确替换签名，散文需审阅
  generated: auto_update    # TypeDoc/OpenAPI — 重新运行生成器
  architecture: mark_stale  # 架构文档 — 仅标记过期
```

## 端到端示例

```
用户："把 login() 重命名为 authenticate()"

Agent 调用: docrelay_impact(paths=["src/auth.ts"])
→ 返回:
  - 1 个符号受影响: login (函数)
  - 3 份关联文档:
    • src/auth.ts (内联注释) — 将自动更新
    • docs/api.md § 认证 (独立文档) — 将重写段落
    • docs/architecture/security.md (架构文档) — 标记过期

Agent 重构代码 → login() → authenticate()

Agent 调用: docrelay_sync("auth:login")
  ├─ 内联注释 ✅ 已在 src/auth.ts 中更新
  ├─ docs/api.md 段落 ✅ 已用新签名重写
  └─ docs/architecture/security.md ⚠️ 已标记为 stale

pre-commit hook: docrelay_check --strict --fresh
→ security.md 已过期 → 用户决定审查后更新

提交信息自动附加:
  DocRelay: 1 个符号变更，2 份文档已同步，1 份文档待审查
```

### Git Hook 行为

| Hook | 行为 |
|------|------|
| **pre-commit** | `doc-relay check --strict --fresh` — 扫描当前工作区，阻止未审阅漂移 |
| **post-commit** | `doc-relay scan --incremental` + `doc-relay impact` — 刷新本地观测并展示影响文档 |
| **pre-push** | `doc-relay check --strict --fresh` — 推送前重新验证持久基线 |

## 架构

```
┌─────────────────────────────────────────────────────────────┐
│                    Layer 3: Agent 适配层                    │
│  Claude Code (MCP)  │  OpenCode (MCP)  │  任意 Agent (CLI) │
├─────────────────────────────────────────────────────────────┤
│                    Layer 2: DocRelay 核心                     │
│  影响分析器  │  CASCADE 引擎  │  Git Hooks                 │
├─────────────────────────────────────────────────────────────┤
│                    Layer 1: 数据存储                        │
│  .git/docrelay.db (SQLite)  │  .docrelay/ 配置 & 映射          │
├─────────────────────────────────────────────────────────────┤
│                    Layer 0: 符号后端                         │
│              Codegraph (符号身份追踪)                        │
└─────────────────────────────────────────────────────────────┘
```

## 技术栈

| 组件 | 技术 |
|------|------|
| 语言 | TypeScript (ES2023, NodeNext, ESM) |
| MCP Server | `@modelcontextprotocol/sdk` |
| 数据库 | SQLite via `better-sqlite3` |
| 符号后端 | Codegraph MCP Server (`colbymchenry/codegraph`) |
| CLI | `commander` |
| Git | 原生 hooks（`.git/hooks` 中的 shell 脚本） |
| 测试 | `vitest`（1,405 个测试，95%+ 语句覆盖率，强制阈值） |

## Codegraph 集成

DocRelay 使用 [Codegraph](https://github.com/colbymchenry/codegraph) 提供底层符号分析：

- **自动发现**：用 codegraph 索引扫描并填充 `symbols` 表
- **变更追踪**：根据 codegraph 的符号身份检测签名变化
- **影响分析**：在本地 SQLite 索引中按变更文件查找符号，再沿已审阅的符号↔文档映射定位章节；DocRelay 自身不调用 CodeGraph impact RPC
- **`doc_refs` 字段**：已向 CodeGraph 提交[轻量 PR](https://github.com/colbymchenry/codegraph/pull/6)，在 impact 响应中新增 `doc_refs` 字段

```bash
# 生成 CodeGraph 读取的文件：
doc-relay export-mappings
# → 写入 .docrelay/mappings.json

# 之后该 CodeGraph 集成的 codegraph_analyze_impact 响应可以包含：
# "doc_refs": [{"doc_file": "docs/api.md", "symbol_name": "login", ...}]
```

## 文档

- [快速上手](docs/getting-started.md) — 安装、初始化、日常工作流
- [CLI 参考](docs/cli-reference.md) — 全部 26 个命令及参数
- [配置说明](docs/configuration.md) — `.docrelay/config.yaml` 配置项
- [MCP 集成](docs/mcp-integration.md) — Agent 接入与全部 18 个工具
- [CI/CD 集成](docs/ci.md) — GitHub Actions、GitLab CI、状态徽章
- [架构](docs/architecture.md) — 关系型同步模型

## 常见问题

**需要手动标注代码吗？** 不需要。Codegraph 自动发现符号，DocRelay 解析文档中的代码引用并自动建立映射，全程无需手动标注。

**支持哪些语言？** 有 Codegraph 时可发现 37+ 语言的符号。内置抽取器支持 TypeScript/JavaScript、Python、Go、Rust；内联文档采集支持 JSDoc、Python docstring、Go 文档注释和 Rust `///` 注释。机械改写采取保守、按语言区分的策略。

**不用 AI Agent 能用吗？** 可以。CLI 展示映射和受监控文档覆盖率，Git hooks 独立执行相同的 fresh 基线验证；说明文字仍需人工审阅。

**可以自定义同步策略吗？** 可以。每种文档类型有独立策略：`auto_update`、`mark_stale`、`prompt`、`ignore`。

**能用于生产环境吗？** DocRelay 目前处于 beta 阶段（v0.3.x）。DB 层、MCP Server、CLI、git hooks 和 watch 模式共有 1,405 个自动化测试（语句覆盖率 >95%），在 CI（Node 22/24/26）中持续运行。超大规模仓库的性能优化和更多语言生态的测试仍在推进中。

## 参与贡献

发布历史见 [CHANGELOG.md](CHANGELOG.md)，工程路线图见 [UPGRADE.md](UPGRADE.md)。

```bash
git clone https://github.com/seek-hope/docrel.git
cd docrel
npm install
npm test          # 完整测试套件，含覆盖率门禁
npm run lint      # eslint（flat config）
npm run build     # → dist/
```

完整的开发流程、质量门禁与发布流程见 [CONTRIBUTING.md](CONTRIBUTING.md)。安全问题报告见 [SECURITY.md](SECURITY.md)。

## 许可证

MIT
