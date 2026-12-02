# @transo/transo-sandbox-inspector

仅面向内部开发人员按需安装的 DeepSeek Harness（DSH）Cordis 组合包插件，用于实时观测阿里云 Agent Sandbox（E2B `envd` 数据面）：

- **执行流（Runs）**：实时观测 `worker_*` 调用阶段、五段耗时分布（`queue` / `prepare` / `upload` / `run` / `total`）、耗时概览条、真实业务脚本预览（自动解包 `boundedWorkerScript` 看门狗，可切换完整看门狗源码）与流式 `stdout`/`stderr`。
- **租约状态栏**：展示 `sandbox_id`（一键复制以便检索阿里云 SLS）、模板、凭证倒计时、空闲释放倒计时、活跃调用数、手动 **保活锁定（Pin 30m，非占槽）** 与 **一键导出脱敏诊断包**。
- **交互式终端（Terminal）**：基于 `e2b` `pty` + `@xterm/xterm`，直接复用 Host 的 `transoWorkerBudget.sandbox` 非占槽交互租约，不阻塞模型并发槽，不向浏览器暴露任何 `envd` 凭证。
- **进程与指标（Processes & Metrics）**：活跃态自动轮询（`手动 / 3s / 5s / 10s`，绝不唤醒空闲沙箱）、CPU/内存趋势曲线（Sparkline）、`envd` 进程列表（`commands.connect` 实时 Attach + 二次确认 Kill）、`.jobs/*.json` 后台作业查看与进程组 Kill、`.transo-worker-runs/*.lock` 并发槽状态以及 `checkpoints/*.json` 阶段检查点概览。
- **会话文件（Files）**：白名单挂载根浏览、图片内联预览（PNG/JPG/WebP/GIF/SVG）、CSV/TSV 表格预览、JSON 格式化、有界日志尾部读取与一键下载（上限 20 MiB）。

## 开发与测试

```sh
pnpm install
pnpm run typecheck
pnpm run test
pnpm run build
```

## 安装到 DSH Profile（内部研发）

本地开发链接安装：

```sh
# 先在插件目录构建产物
pnpm install && pnpm run build

# 在 transo-agent-dsh 仓库根目录执行
pnpm dsh plugin --profile web add /path/to/Transo-dsh-sandbox-inspector
```

预构建 tarball 分发（团队内免构建安装）：

```sh
pnpm run build
pnpm pack
# 研发本机执行
dsh plugin --profile web add ./transo-transo-sandbox-inspector-0.1.0.tgz
```

卸载：

```sh
pnpm dsh plugin --profile web remove @transo/transo-sandbox-inspector
```
