# @nexuskits/devflow

`nexus-devflow` 工程流程 CLI，零运行时依赖，可独立安装使用。

## 安装

项目内（推荐，可锁定版本）：

```bash
pnpm add -D @nexuskits/devflow
# 或 npm
npm i -D @nexuskits/devflow
```

本机全局：

```bash
npm i -g @nexuskits/devflow
# 或 pnpm
pnpm add -g @nexuskits/devflow
```

要求 Node.js `>=20`。

## 子命令

所有子命令支持 `--help` / `-h` 查看详情：

- `nexus-devflow docs-audit`：活文档审计（基准行、状态行、索引登记、相对链接）
- `nexus-devflow check-changelog`：pre-commit 检查源码变更是否附带 CHANGELOG 条目
- `nexus-devflow install-hooks [--agents]`：安装 Git hooks（加 `--agents` 同步写入 Antigravity / Claude Code 守卫）
- `nexus-devflow worktree <subcmd>`：并行开发工作树（`new` / `merge` / `rm` / `ls` / `isolate` / `sync-deps` / `main-edit` / 守卫钩子）
- `nexus-devflow release`：发版校验与发版锁（`--ack` / `--lock` / `--unlock`）
- `nexus-devflow deploy`：部署 `dist` 到自有服务器（冒烟 + 自动回滚）
- `nexus-devflow task <subcmd>`：多 Agent 任务派发、原会话续跑、独立验证与验收

## 快速起步

1. 在仓库根目录配置 `nexus.config.json`。
2. 执行 `nexus-devflow install-hooks`（或 `install-hooks --agents`），并将生成的 `.githooks/` 提交入库。
3. 钩子会优先调用项目 `node_modules/.bin/nexus-devflow`，未安装时回落到 `PATH` 上的全局命令。

包内 `templates/` 提供 `nginx.conf.example`、`task.config.example.json` 和 `任务协作规则.md` 作为起步参考。

## 文档与源码

- 仓库：https://github.com/iazrael/nexus-kit
- 完整文档：见仓库 `docs/` 目录（并行开发与发版、任务协作、部署与回滚、接入规范）。

## License

[MIT](LICENSE)
