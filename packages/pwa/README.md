# @nexuskits/pwa

框架无关的 PWA 运行时：SW 注册、更新检测、升级状态机、版本比对、安装识别与离线补缓存。DOM 与 Service Worker API 均在函数体内访问，可在 Node 侧安全 import。

## 安装

```bash
pnpm add @nexuskits/pwa
# 或 npm
npm i @nexuskits/pwa
```

## 导出入口

- `@nexuskits/pwa`：PWA 控制器（`createPwaController` 等）、安装识别与离线补缓存
- `@nexuskits/pwa/version-check`：版本比对与 `releaseNotesDigest`（与 `@nexuskits/vite` 共用同一份实现）

## 文档与源码

- 仓库：https://github.com/iazrael/nexus-kit
- 完整机制见仓库 `docs/架构算法/离线与升级.md`。

## License

[MIT](LICENSE)
