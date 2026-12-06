# @transo/transo-sandbox-inspector

仅面向内部开发人员按需安装的 DeepSeek Harness（DSH）Cordis 组合包插件，用于实时观测阿里云 Agent Sandbox（E2B `envd` 数据面）：

- **执行流（Runs）**：实时观测 `worker_*` 调用阶段、五段耗时分布（`queue` / `prepare` / `upload` / `run` / `total`）、耗时概览条、真实业务脚本预览（自动解包 `boundedWorkerScript` 看门狗，可切换完整看门狗源码）与流式 `stdout`/`stderr`。
- **租约状态栏**：展示 `sandbox_id`（一键复制以便检索阿里云 SLS）、模板、凭证倒计时、空闲释放倒计时、活跃调用数、手动 **保活锁定（Pin 30m，非占槽）** 与 **一键导出脱敏诊断包**。
- **交互式终端（Terminal）**：基于 `e2b` `pty` + `@xterm/xterm`，直接复用 Host 的 `transoWorkerBudget.sandbox` 非占槽交互租约，不阻塞模型并发槽，不向浏览器暴露任何 `envd` 凭证。
- **进程与指标（Processes & Metrics）**：活跃态自动轮询（`手动 / 3s / 5s / 10s`，绝不唤醒空闲沙箱）、CPU/内存趋势曲线（Sparkline）、`envd` 进程列表（`commands.connect` 实时 Attach + 二次确认 Kill）、`.jobs/*.json` 后台作业查看与进程组 Kill、`.transo-worker-runs/*.lock` 并发槽状态以及 `checkpoints/*.json` 阶段检查点概览。
- **会话文件（Files）**：白名单挂载根浏览、图片内联预览（PNG/JPG/WebP/GIF/SVG）、CSV/TSV 表格预览、JSON 格式化、有界日志尾部读取与一键下载（上限 20 MiB）。

## 快速安装（Transo Desktop 零环境一键装）

本插件的 Release 产物为**预构建、零第三方运行依赖的自包含 `.tgz` 包**，直接复用 Transo Desktop 内置运行时，用户本机**无需安装 Node.js、pnpm 或 Git**。

1. 打开 **Transo Desktop → 插件管理（Plugins）**；
2. 点击安装，粘贴以下链接即可直接安装最新版本：

```text
https://github.com/test0dev/Transo-dsh-sandbox-inspector/releases/latest/download/transo-sandbox-inspector.tgz
```

> 如需锁定指定版本，可前往 [GitHub Releases](https://github.com/test0dev/Transo-dsh-sandbox-inspector/releases) 复制对应版本的 `transo-sandbox-inspector-vX.Y.Z.tgz` 链接。

### 离线 / 内网无法直连 GitHub 时的兜底安装

1. 从 [GitHub Releases](https://github.com/test0dev/Transo-dsh-sandbox-inspector/releases) 下载 `transo-sandbox-inspector.tgz` 到本机；
2. 在 **Transo Desktop → 插件管理** 中填入该文件的**本地绝对路径**（例如 `/Users/<你>/Downloads/transo-sandbox-inspector.tgz`）即可离线安装，无需访问公网 npm 源。

### 卸载

在 Transo Desktop 插件管理中直接卸载 `@transo/transo-sandbox-inspector`，或在 CLI 环境执行：

```sh
pnpm dsh plugin --profile web remove @transo/transo-sandbox-inspector
```

---

## 本地开发与发布（维护者）

### 开发与测试

```sh
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
```

本地链接到 `transo-agent-dsh` 调试：

```sh
# 在插件目录构建产物
pnpm install && pnpm run build

# 在 transo-agent-dsh 仓库根目录执行
pnpm dsh plugin --profile web add /path/to/Transo-dsh-sandbox-inspector
```

### 发布新版本

> `main` 分支直接跟踪预构建产物 `lib/`，以确保用户即使直接粘贴仓库裸链接（`https://github.com/test0dev/Transo-dsh-sandbox-inspector`）也能直接启用。修改 `src/` 后请务必执行 `pnpm run build` 并将更新后的 `lib/` 一并提交。

1. 执行 `pnpm run build`，更新 `package.json` 中的 `version`（例如 `0.1.0` -> `0.1.1`），连同 `lib/` 一起提交到 `main`；
2. 推送对应版本的 Git Tag：

```sh
git tag v0.1.1
git push origin main --tags
```

GitHub Actions（`.github/workflows/release.yml`）会自动完成类型检查、单元测试、自包含打包、零外部依赖校验，并将预构建 `.tgz` 资产发布到 GitHub Release。
