# WorktreeRadar

**面向并行 AI Coding Agent 的跨 Git Worktree 实时碰撞雷达、零写入 `git merge-tree` 预合并冲突矩阵、僵尸/孤儿 Worktree 健康巡检、AI 配置一致性与本地端口碰撞雷达。**

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20.0.0-brightgreen.svg)](package.json)
[![Zero Runtime Dependencies](https://img.shields.io/badge/dependencies-0-success.svg)](package.json)

[English Documentation](README.md)

当你在多个 Git worktree 里同时运行 Claude Code、Codex、Cursor 或 Aider 时，常见踩坑不止两条分支改写同一段函数：衍生 worktree 漏掉 `.env.local` 键名或 `.claude/rules` 规则、残留断链的 `.claude/worktrees/*` 孤儿目录、以及多个 worktree 同时声明 `:3000` / `:8787` 本地开发端口冲突都会让并行开发静默失真。**WorktreeRadar** 在合并前实时捕获未提交与已提交的行段撞车，基于隔离临时 ODB 无副作用预测三方合并冲突，一次扫描覆盖健康度、AI 配置与本地端口冲突，并提供 **VS Code / Cursor 扩展** 与 **零运行时依赖 CLI** 双形态。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/preview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/preview-light.png">
    <img alt="WorktreeRadar 跨 Worktree 碰撞、预合并矩阵、AI 配置与端口雷达预览" src="docs/preview-light.png" width="100%">
  </picture>
</p>

## 核心能力

| 检测维度 | 实现机制 | 解决什么问题 |
|---|---|---|
| **行段硬碰撞 (`LINE_OVERLAP`)** | 同步采集各活跃 worktree 相对 `merge-base` 的已提交改动、staged、unstaged 与 untracked `-U0` diff 行段（默认邻近阈值 `±3` 行）。 | 在两边都还没 commit 之前就标出同一函数/代码块的并发修改。 |
| **同文件非重叠 (`FILE_COLLISION`)** | 按规范化 POSIX 相对路径分组，区分同文件远距离修改与真实行段撞车。 | 减少误报，只在真正危险的行段上亮红标。 |
| **零写入 `merge-tree` 冲突矩阵** | 在 `os.tmpdir()` 创建隔离 `GIT_OBJECT_DIRECTORY` 与 `GIT_INDEX_FILE` 合成虚拟 Tree，执行 `git merge-tree --write-tree --name-only`。 | 不向原仓库 `.git/` 写入哪怕 1 个字节，精准预测两两三方冲突文件并输出**推荐安全合并顺序**。 |
| **`.env` 键名漂移检查（绝不碰值）** | 以主 worktree 为基线对比 `.env`、`.env.local`、`.env.development`、`.env.test`、`.dev.vars` 的键名集合。 | 及时发现缺失文件与缺失/多余键名，**绝不读取、存储、日志输出或展示任何 Secret 值**。 |
| **僵尸 / 孤儿 Worktree 健康巡检** | 检查 prunable/缺失目录的 Git worktree、损坏 `.git` 指针、locked worktree，以及 `.claude/worktrees`、`.codex/worktrees`、`.cursor/worktrees`、`.worktrees` 下未注册孤儿目录（单 worktree 仓也检出）。 | 及时暴露残留的 Agent 孤儿目录并给出只读排查建议命令，绝不自动执行 `git worktree prune` 或删目录。 |
| **AI 配置跨 Worktree 一致性（仅比 SHA-256）** | 以主 worktree 为基线，按相对路径与 SHA-256 摘要比对 `.claude/{skills,agents,rules,docs}`、`.cursor/rules`、`.codex`、`CLAUDE.md`、`AGENTS.md`、`.claude/settings.json`、`.cursorrules`。 | 揪出缺失目录、缺失/多余文件与内容漂移，同时排除 `.claude/worktrees/**` 与敏感文件，绝不输出文件内容。 |
| **本地开发端口碰撞雷达** | 静态解析 `wrangler.toml`/`.jsonc`、`package.json`、`vite`/`next`/`astro.config.*`、`docker-compose.yml` 及白名单纯整数 `.env` 端口键，并可选只读探测本机监听端口（`lsof` / `ss` / `netstat`）。 | 提前预警多 worktree 争抢 `:3000` / `:5173` / `:8787` 端口冲突，绝不执行 `kill`，绝不读取非端口密钥。 |

## 快速体验（CLI）

零配置试跑——在隔离临时目录自动构建真实 3-worktree 撞车仓库（`main` + `wt-auth` + `wt-billing`，含孤儿目录、AI 配置漂移与端口冲突），跑完自动清理：

```bash
npx worktreeradar demo
```

扫描当前仓库：

```bash
# 完整扫描：实时碰撞、预合并冲突矩阵、推荐合并序、.env / AI 配置一致性、健康度、端口雷达
npx worktreeradar

# 仅查看两两 merge-tree 预合并冲突矩阵与合并顺序
npx worktreeradar matrix

# 仅检查 .env 键名漂移（绝不回显值）
npx worktreeradar env

# 仅检查僵尸/孤儿 worktree 健康状态（只读提示，不执行 prune）
npx worktreeradar health

# 仅检查跨 worktree AI 配置漂移（仅输出路径与 SHA-256 摘要）
npx worktreeradar config

# 仅检查本地开发端口冲突与当前占用（可加 --no-port-probe 跳过 OS 监听探测）
npx worktreeradar ports

# CI / 合并前门禁：发现 LINE_OVERLAP 或预测合并冲突时返回退出码 2
npx worktreeradar --strict

# 机器可读 JSON 输出
npx worktreeradar --json

# 生成零外联、零 <script> 独立 HTML 雷达报告（支持 light / dark）
npx worktreeradar report --out radar-report.html --theme light
```

## VS Code / Cursor 扩展

Open VSX ID：`xudukongju.worktreeradar`

本地确定性构建 `.vsix` 安装包（零第三方构建依赖）：

```bash
npm run build:vsix
# 输出 dist/worktreeradar-0.2.0.vsix
```

通过 **扩展面板 -> `...` -> 从 VSIX 安装...** 或 `code --install-extension dist/worktreeradar-0.2.0.vsix` 安装。

### 扩展交互特性

- **干净单 worktree 自动静默**：活跃 worktree 少于 2 个且无孤儿/僵尸 worktree 或端口冲突时，自动隐藏状态栏、清空装饰且挂接 0 个多 worktree 文件监听；若单 worktree 仓检出残留孤儿目录或端口冲突，仅温和提示状态栏告警，仍保持 0 个多 worktree 监听。
- **Gutter / OverviewRuler / Hover**：对 `LINE_OVERLAP`（朱红 `#DC2626`）与 `FILE_COLLISION`（琥珀 `#D97706`）绘制清晰边栏标线，Hover 严格转义 Markdown（禁用 `isTrusted` 与原始 HTML）展示对端截断 diff 预览。
- **行内 CodeLens**：在碰撞区间上方注入 `Overlap with <wt> (<branch> · <source> · L<start>–L<end>) · Peek Diff`，一键唤起原生 `vscode.diff` 原位对比。
- **侧边栏四视图**：保持单一 Activity Bar 图标，下设 `Active Collisions`、`Merge-Tree Matrix`（含推荐合并序）、`Env & AI Config Parity`、`Worktree Health & Ports`。
- **跨 Worktree 实时防抖监听**：在多 worktree 模式下自动监听活跃 worktree 工作区（上限 `maxWatchedWorktrees`，自动忽略 `node_modules`、`dist`、`target`、`.git` 等重型目录，同时保留 `.env*` 文件以实时感知键名漂移）、`.git/worktrees/**`、`.git/index`、`.git/HEAD`、`.git/refs/heads/**` 与文档保存事件，配合默认 800ms 防抖与 latest-wins 单实例互斥取消，绝不堆积子进程。

### 配置项

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `worktreeradar.proximityLines` | `3` | 判定 `LINE_OVERLAP` 的最大行间距阈值。 |
| `worktreeradar.debounceMs` | `800` | 文件保存、对端 worktree 写入或 `.git` 元数据变更后的防抖延迟（毫秒）。 |
| `worktreeradar.watchWorktrees` | `true` | 是否监听活跃 worktree 工作区（自动过滤重型构建/依赖目录），实时捕获对端 Agent 未暂存修改。 |
| `worktreeradar.maxWatchedWorktrees` | `8` | 最多挂接实时文件监听的活跃 worktree 数量（`1`–`32`）。 |
| `worktreeradar.envFiles` | `[".env", ".env.local", ".env.development", ".env.development.local", ".env.test", ".dev.vars"]` | 按键名比对的本地忽略环境文件列表。 |
| `worktreeradar.configTargets` | `[".claude/skills", ".claude/agents", ".claude/rules", ".claude/docs", ".cursor/rules", ".codex", "CLAUDE.md", "AGENTS.md", ".claude/settings.json", ".cursorrules"]` | 跨 worktree 比对的 AI 配置文件与目录（仅比较路径与 SHA-256 摘要，绝不输出文件内容）。 |
| `worktreeradar.probeListeners` | `true` | 是否执行只读本机 TCP 监听探测（`lsof` / `ss` / `netstat`）以标记已被占用的开发端口。 |

## 安全与性能边界

- **零运行时依赖、零网络外联、零 API Key、零遥测。**
- **杜绝命令注入**：全部 Git 与本机端口探测子进程通过 `execFile` / `spawn`（`shell: false`）执行；Git 调用强制 `--no-optional-locks` 与 `GIT_OPTIONAL_LOCKS=0`。
- **物理级零字节写 `.git/` 与零破坏性动作**：集成测试硬断言扫描前后原仓库 `.git/objects`、`.git/index` 与 `worktrees/*/index` 的文件清单、字节大小与 `mtimeMs` 均零变化；永不自动执行 `git worktree prune`、删除文件或 `kill` 进程，仅提供只读排查建议命令。
- **零 Secret 值与零配置正文泄露**：`.env*` 键名比对只提取键名；端口雷达仅在 `.env*`/`.dev.vars` 键名命中纯端口白名单且值为无前导零纯整数（`1–65535`）时提取端口号；AI 配置比对只存相对路径与 SHA-256 摘要，并显式排除 `.claude/worktrees/**`、指向仓外或中间路径含符号链接的路径以及敏感文件。
- **只读监听探测与优雅降级**：本机 TCP 监听探测单次超时 ≤1,500ms，无声明端口时跳过子进程，仅回显命中已声明端口的监听项；遇权限受限或传入 `--no-port-probe` 时平滑降级不报错。
- **大仓保护与老版 Git 降级**：单 worktree 默认 2,000 脏文件熔断（`--max-dirty`），流式 `git diff -U0` 默认 16 MiB 上限并在超限时自动回退 `--name-only -z` 保留文件级碰撞告警而不崩溃；Git `< 2.38` 自动降级关闭 `merge-tree --write-tree`，完整保留行段碰撞、健康巡检、配置一致性与端口雷达。

## 本地开发与验证

```bash
# 运行全部真实 Git 集成测试、CLI、安全与 VSIX 完整性测试（无需 npm install）
npm test

# 构建确定性 CommonJS 扩展产物与 OPC .vsix 包
npm run build:vsix

# 检查 npm 发布包清单
npm pack --dry-run
```

## 开源协议

[MIT](LICENSE) © 2026 xudukongju
