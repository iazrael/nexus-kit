# @nexuskits/pwa-react

`@nexuskits/pwa` 的 React 绑定：只提供 hooks，不写样式、不带文案。

## 安装

```bash
pnpm add @nexuskits/pwa @nexuskits/pwa-react
# 或 npm
npm i @nexuskits/pwa @nexuskits/pwa-react
```

要求 peer 依赖：`@nexuskits/pwa >=0.18.0`、`react >=19`。

## 导出

- `usePwaUpdate`：订阅控制器快照，带重入闸的确认升级与强制更新
- `useInstallPrompt`：安装引导状态与触发

## 文档与源码

- 仓库：https://github.com/iazrael/nexus-kit
- 完整机制见仓库 `docs/架构算法/离线与升级.md`。

## License

[MIT](LICENSE)
