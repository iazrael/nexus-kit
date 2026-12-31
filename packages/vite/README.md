# @nexuskits/vite

构建期 Vite 插件与构建后门禁：`nexusPwa()`（版本注入、`version.json`、VitePWA 红线配置、运行时缓存分区）和 `verifyPwaBuild()`。

## 安装

```bash
pnpm add -D @nexuskits/vite
# 或 npm
npm i -D @nexuskits/vite
```

要求 Node.js `>=20`，peer 依赖：`@nexuskits/pwa >=0.18.0`、`vite >=7`、`vite-plugin-pwa >=1.3`。

## 文档与源码

- 仓库：https://github.com/iazrael/nexus-kit
- 完整机制见仓库 `docs/架构算法/离线与升级.md`。

## License

[MIT](LICENSE)
