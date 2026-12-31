# @nexuskits/runtime

框架无关的浏览器运行时基础设施，按子路径按需导入，零运行时依赖。

## 安装

```bash
pnpm add @nexuskits/runtime
# 或 npm
npm i @nexuskits/runtime
```

## 子路径

- `@nexuskits/runtime/log`：日志（分区环形缓冲、跨会话持久化、行式导出）
- `@nexuskits/runtime/perf`：性能采集（水位长线、启动画像、帧统计、WebGL 记账）
- `@nexuskits/runtime/assets`：图像资源（加载调度、关键闸门、解码位图缓存）
- `@nexuskits/runtime/audio`：音频（引擎生命周期与假死重建、音效与音乐播放）
- `@nexuskits/runtime/lifecycle`：异常退出取证、诊断文件导出、白屏兜底与离开前限时保存
- `@nexuskits/runtime/boot`：主包加载失败兜底脚本与 `markBooted`

## 文档与源码

- 仓库：https://github.com/iazrael/nexus-kit
- 完整机制见仓库 `docs/架构算法/` 下的日志与诊断、性能采集、图像资源、音频文档。

## License

[MIT](LICENSE)
