# 更新日志

源码改动必须附条目（precommit 门禁）。发布时整合 Unreleased 落款为 `## [版本号] - 日期`。
破坏接入方的改动记「破坏性：」开头并写迁移方法；不影响接入方的记「内部：」开头。

## [Unreleased]

## [0.19.1] - 2027-01-01

- 修复：`worktree.syncDeps` 未显式指定 `dir` 且 `appRoot` 为子目录时，若子目录无 lockfile 而仓库根有 lockfile，自动回落同步仓库根（兼容 workspace monorepo）；显式指定 `dir`（含 `"."`）时严格按指定目录执行。
- 内部：抽离 `worktree-layout.ts`（`resolveRepoLayout` / `Layout`），消除 `worktree.ts` 与 `worktree-deps.ts` 的运行时循环依赖（`worktree.ts` 保留重导出兼容）；新增 `buildChildEnv` 并在 `cli.ts` `runToStderr` 与 `defaultSyncDepsDeps.runInstall` 复用，前置 CLI bin 目录到子进程 `PATH` 并兼容 Windows `Path` 键名。

## [0.19.0] - 2027-01-01

- 破坏性：`worktree.postCreate` 缺省值从 `[["pnpm", "install", "--frozen-lockfile"]]` 改为 `[]`。迁移：需要建树自动同步依赖的宿主在 `nexus.config.json` 配置 `"worktree": { "syncDeps": true }`（推荐），或显式保留 `"postCreate"` 命令。
- 新增：`worktree.syncDeps` 配置项（默认 `false`；支持 `true` 或 `{ pm?: "npm" | "pnpm", dir?: string }`）。开启后 `worktree new` 在 `postCreate` 前、`worktree merge` 在重读主仓配置后的 `postMerge` 前进程内自动调用依赖同步（沿用 `env.log`，`hook-create` 模式下日志走 stderr 不污染 stdout）；开启且未显式配置 `postMerge` 时默认仅保留 `[["pnpm", "build"]]` 避免重复安装。
- 修复：`nexus-devflow worktree` 执行 `postCreate` / `postMerge` 子命令时将当前 CLI 入口所在 bin 目录前置到子进程 `PATH`（去重），避免 Claude Code 钩子等非 `npm run` 场景找不到 `nexus-devflow`。
- 内部：`.github/workflows/publish.yml` 的 `actions/checkout`、`actions/setup-node`、`pnpm/action-setup` 升至 `v5`（原生 Node 24 runtime），并将 `node-version` 升至 `24`。

## [0.18.1] - 2026-12-31

- 优化：`nexus-devflow worktree sync-deps post-create` 在 macOS 上改为按顶层条目 8 路并发分片执行 APFS `cp -Rc` 克隆，大仓 `node_modules` 克隆耗时减半以上。
- 优化：`worktree new` 在主仓存在 `.codegraph/codegraph.db` 时优先克隆 db 文件并跑 `codegraph sync -q` 增量同步（跳过 `daemon.*` 瞬态文件），失败自动清理并回落全量 `codegraph init -y`。
- 内部：将 `scripts/task-integration.test.mjs` 拆分为按主题均衡划分的并行测试文件并复用模板夹具仓库；新增并行检查入口 `scripts/run-check.mjs`，将 `c8` 覆盖率统计拆入 `pnpm test:task:coverage`，并为 `stopGroup` 增加 `NEXUS_TASK_TERM_GRACE_MS` 测试期宽限覆写，大幅缩短 `pnpm check` 耗时。
- 内部：新增 `.github/workflows/publish.yml`，推送 `v*` tag 后自动校验版本一致、跑 `pnpm check` 并逐包幂等发布到 npm（已存在版本自动跳过，认证使用 GitHub Secret `NPM_TOKEN`）。

## [0.18.0] - 2026-12-31

- 破坏性：全部 5 个 npm 包 scope 从 `@nexus-kit/*` 改为 `@nexuskits/*`（`@nexuskits/pwa`、`@nexuskits/pwa-react`、`@nexuskits/runtime`、`@nexuskits/vite`、`@nexuskits/devflow`），正式发布到 npm；`pwa-react` 与 `vite` 的 `@nexuskits/pwa` peer 下限同步升至 `>=0.18.0`。迁移：将宿主 `package.json` 依赖改写为 `"@nexuskits/<包>": "0.18.0"`，代码与配置中的 import 前缀从 `@nexus-kit/` 批量替换为 `@nexuskits/` 后重新安装并跑 `pnpm check`。
- 变更：`pnpm init-app` 生成新项目时不再写入 git 子目录依赖，改为写入当前版本的 npm 精确依赖（如 `"@nexuskits/pwa": "0.18.0"`）。
- 内部：为 `pwa`、`pwa-react`、`runtime`、`vite` 四个包补齐 `publishConfig`（`access: "public"`）、`repository`、`homepage`、`bugs`、`README.md`、`LICENSE`（`vite` 补 `engines.node >=20`），与 `devflow` 一致。
- 内部：`@nexuskits/devflow` 解耦 `@nexuskits/vite`（包内独立维护 `changelog-parse` 与 `dist-fingerprint`），移除其 peerDependencies/devDependencies，成为零依赖独立 CLI 包；补充 `publishConfig`、`repository`、`homepage`、`bugs`、`engines`、`README.md` 与 `LICENSE`。

## [0.17.1] - 2026-12-31

- 修复：`nexus-devflow worktree sync-deps` 在 npm 回落安装时自动附加 `--include=dev --no-audit --no-fund --prefer-offline`，避免 `NODE_ENV=production` 环境下漏装 devDependencies 并复用本地离线缓存。

## [0.17.0] - 2026-12-31

- 破坏性：`worktree new` 默认目录命名改为 `slug`（将分支名中的 `/` 转为 `-`，如 `feat/auth` → `.worktrees/feat-auth`），避免 `feat/auth` 与 `fix/auth` 撞名；任务树内部保持末段命名不受影响，`worktree rm` 同步支持传完整分支名。迁移：需要沿用旧目录命名习惯的宿主在 `nexus.config.json` 配置 `"worktree": { "dirNaming": "basename" }`。
- 破坏性：`worktree.protectMain` 默认开启（`true`），新版 `.githooks/pre-commit` 与 AI 引擎 `PreToolUse` 钩子默认拦截主工作树及主干分支的直接改文件与直提（自动放行新仓首次无 HEAD 提交、`MERGE_HEAD`、`ALLOW_MAIN_COMMIT=1`、`nexus-devflow worktree main-edit on` 与有效发版锁令牌）。迁移：存量宿主需按需合并 `.githooks/pre-commit` 或在 `nexus.config.json` 设 `"worktree": { "protectMain": false }` 关闭。
- 新增：主工作树保护守卫子命令 `nexus-devflow worktree guard-commit`、`guard-write`、`guard-session` 与 `main-edit on|off|status`；`install-hooks --agents` 与 `init-app` 同时生成 Antigravity（`.agents/hooks.json`）与 Claude Code（`.claude/settings.json`）钩子配置。
- 新增：`worktree.ports` 多端口偏移声明、`worktree.envFile`（配了 `ports` 时默认 `.env.worktree`，自动加入已忽略回收白名单，未被 `.gitignore` 忽略时预警）与 `worktree.devHint` 启动提示；端口分配与 `worktree ls` 同步检查并展示全部伴生端口。
- 新增：`worktree merge` 合入前检查目标工作树是否存在未提交改动，默认拒绝并列出脏文件（加 `--allow-dirty-worktree` 放行）。
- 新增：`nexus-devflow worktree sync-deps post-create|post-merge [--pm npm|pnpm] [--dir <子目录>]`，内置 lockfile SHA-256 + Node ABI/OS/Arch 指纹校验与 macOS APFS `cp -Rc` 秒级依赖克隆回落逻辑。

## [0.16.2] - 2026-12-29

- 修复：`worktree new` 将 `warnMissingHooks` 移至 `postCreate` 之后执行——使用 husky（由 `postCreate` 的 `husky` 或 `npm ci` 生成 `.husky/_/`）的仓库不再在建树时误报钩子缺失，未生成或未入库的相对 `core.hooksPath` 仍照常报警。坑账新增一条。

## [0.16.1] - 2026-12-24

- 新增：根 `package.json` 暴露 `bin.nexus-devflow`（指向 `packages/devflow/dist/cli.js`），并放宽根 `engines.node` 为 `>=20`，方便使用 npm（不支持 `&path:` 子目录协议）的宿主通过 `github:iazrael/nexus-kit#v<版本>` 锁定 `nexus-devflow` 版本。

## [0.16.0] - 2026-12-24

- 修复：`worktree rm` 查询 PM2 应用前先检查 `$PM2_HOME`（缺省 `$HOME/.pm2`）下是否存在 `rpc.sock`，无 daemon 时直接返回空列表、不再调用 `pm2 jlist`（避免在隔离 `HOME` 的任务环境里反向拉起脱离进程组的空 PM2 daemon，cloudcli 经 airlock-mcp 回收工作树复现）。坑账新增一条。
- 破坏性：删除 task 的 `cloudcli` 执行器，task 只保留 `agy`、`opencode` 两个直连执行器。CloudCLI 的 `/mcp/execution` 已删除全部 `execution_*` 工具，该执行器派发即失败；CloudCLI 自带多 Agent 编排，task 不再代为派发。迁移：宿主配置把 `executor: "cloudcli"` 改回 `agy`/`opencode` 并补全对应配置段；冻结了 `cloudcli` 执行器的旧任务快照读取会报「未知执行器」，归档旧快照后在主仓用 `dispatch --model <模型>` 重派。运行记录的 `executionState`、`executionRunId` 字段随执行器移除，旧记录兼容读取，残留字段被忽略。

## [0.15.0] - 2026-12-04

- 变更：`worktree.disposable` 从「仓库根路径段前缀」升级为 .gitignore 风格规则——支持 `*` `?` `**` 通配与字符组，尾斜杠只认目录及其内容；含 `/` 或以 `/` 开头锚定仓库根，裸段名任意深度（旧口径裸段名只认仓库根，需旧范围的写 `/temp/` 这样的锚定形式；不支持取反与全通配规则，配置期即拒绝）。回收工作树时深层工具产物一条规则放行（如 `**/build/`、`talkline/**/local.properties`），不再逐路径登记；内置可再生白名单补 `.dart_tool/`（Dart/Flutter 工具缓存，任意深度）。

## [0.14.2] - 2026-11-17

- 修复：iOS 上每次导出诊断多存一个无名「文本」文件（暮影堡垒真机复现）——分享数据带了 title，iOS 会把字符串物化成额外文本条目，存进「文件」就是一个无名文本文件，内容恰为文件名字符串（38 字节）；分享改为只传 files，文件名由 File 的 name 传达。坑账新增一条。

## [0.14.1] - 2026-11-17

- 内部：nexus.config.json 的 release 段开启 `githubRelease`——此后发版链自动创建 GitHub Release 页面，内容取当期落款小节。
- 修复：PWA 播着音乐退后台「蹦」一声破音（暮影堡垒真机复现）——主音量每次变化一律 30ms 短坡、不再裸赋值（回前台从淡出末值跳回偏好音量是主因）；切后台淡出收紧 0.3s→0.1s、挂起延后 350ms→150ms；新增 `pagehide` 兜底，10ms 短坡压到下限抢在系统冻结渲染线程前落地。`statechange` 回到 running 且页面已可见时同时把主音量拉回，补 iOS `visibilitychange` 漏触发的哑音；页面仍隐藏时系统自恢复不拉，避免后台出声。坑账新增一条。

## [0.14.0] - 2026-11-12

- 新增：仓库开源（MIT），见根目录 LICENSE；kit git 子目录依赖支持 https 地址（`git+https://github.com/iazrael/nexus-kit.git#v<版本>&path:/packages/<包>`），没有配置 SSH key 的消费方也能直接依赖；`pnpm init-app` 生成的项目改用 https 依赖地址。此前仅支持 git+ssh 形式。
- 内部：kit 自身接入发版命令——根 nexus.config.json 配 release 段（steps 为 `pnpm check`、`pnpm e2e`，无 deploy），package.json 新增 `release`/`release:lock`/`release:unlock` 脚本并补上 `version` 字段（发版命令以它为发版版本号，与落款小节匹配，忘改会被前置校验拒绝）；此后落款合入 main 当天在主仓库跑 `pnpm release --ack` 完成校验、验证、打 tag 与推送，规范 §4 第 13 条已同步。

## [0.13.0] - 2026-11-04

- 新增：nexus-devflow 全部子命令支持 `--help`/`-h` 查用法；零参数命令（deploy、docs-audit、check-changelog、install-hooks）拒绝多余参数，worktree 子命令槽也识别 `--help`。误传 `--help` 或拼错参数不再被静默忽略后直接执行（此前 `deploy --help` 会真的触发部署）。

- 破坏性：task 默认采用轻量协作，取消文件白名单、删除授权、自验表格和摘要三段格式的交付关卡。旧 `writable`、`deletable` 兼容读取但不再限制改动；依赖这些限制的宿主须改用 diff 审查。普通定义、配置和规则变化无需刷新定义，换模型直接使用 `--model`；复跑使用当前任务定义，旧验证结果仍不能用于新定义或新提交。已有任务保留派发执行配置，目录、执行器连接和授权变化仍不能混用原现场或会话。

- 修复：CHANGELOG 提交检查只读取应用根与日志配置，无关执行器或部署配置不再使检查失效；配置读取、解析或 Git 失败时拒绝提交，不再跳过放行。

## [0.12.0] - 2026-10-29

- 新增：task 的 `cloudcli` 执行器通过 MCP 派发同机 CloudCLI 引擎，复用应用会话续跑与审批；本地桥接退出后仍须确认服务端停止，无法确认时保留任务树和未完成的主仓审计。令牌仅从环境读取；使用该执行器须核对服务端授权，并将不受支持的 executorEnvDeny 留空。

- 修复：派发预检通过时，预览与正式派发的 JSON 结果保留每条命令的 stdout/stderr，协调者能读取需要人工核对的 WARN/INFO；失败预检仍阻断派发并报告错误。

## [0.11.0] - 2026-10-28

- 变更：`worktree.dir` 默认目录调整为项目根目录下的 `.worktrees`（此前默认与项目同级的兄弟目录）；保留显式配置 `null` 回退到同级目录的兼容行为，根目录及模板 `.gitignore` 补充 `.worktrees/`。
- 修复：工作树建在主仓库内时，自动在父工作树目录创建含通配符的 `.gitignore`，避免宿主未显式忽略时主仓库变脏。
- 内部：`packages/devflow/src` 源码按模块划分目录（`changelog/`、`config/`、`deploy/`、`docs/`、`hooks/`、`release/`、`worktree/`），根入口 `cli.ts` 与 `index.ts` 保持不变，对外 API 100% 兼容。

## [0.10.0] - 2026-10-28

- 新增：`task deliver` 自验并独立复跑后交付，`task block` 登记受阻；交付摘要包含改了什么、验证如何、还有什么。旧的手工交付方式仍可用，使用 `deliver` 的旧任务需补齐验收清单的「自验结果」。
- 新增：可配置 `task.preflight` 派发预检，执行时提供 `TASK_ID` 与 `TASK_FILE`；预检失败拒绝派发，配置变化需重新确认在跑任务的定义。
- 修复：子模块工作树按 `core.worktree` 识别主工作区并核验 Git 公共目录，建树、共享项、快进合入、回收及 Claude 钩子不会误操作父仓库；缺少有效主工作区时拒绝执行。
- 修复：任务操作锁记录进程号，已退出进程留下的锁可自动回收；没有进程号的旧锁仍拒绝操作。
- 更新：精简任务模板、协作规则和派发提示，明确设计与授权、自验结果、交付摘要及返工要求。已拷贝模板的宿主需自行同步。
- 更新：`task watch` 的帮助和文档统一为前台等待，明确 `--timeout-minutes` 与退出码 3 的续等方式。
- 内部：稳定回归测试的启动日志分片与状态等待，覆盖短暂缺文件、永久缺文件和分支错误，保留硬期限及业务断言。

## [0.9.0] - 2026-10-20

- 修复：worktree merge 快进后重读主仓库的 nexus.config.json，按合入后的配置执行 postMerge（原来用合入前读到的配置，合入改了 postMerge 时会跑旧命令）；重读失败直接报错，不回退旧命令。
- 新增：`worktree.isolatable` 配置（缺省等于 `share`），isolate 与建树 `--isolate` 只接受其中的项，只读的档案、原料留在 share 里但不可隔离。
- 修复：isolate 复制只展开最顶层软链，源目录内部的软链会原样指回主仓库或仓库外，本树写入漏回原处。现在复制前遍历源目录，有任何软链即拒绝并列出路径与指向（`--empty` 不复制不检查）。
- 修复：install-hooks 写入的 pre-commit 不再用 `npx --no-install`（只认 node_modules，走 PATH 的项目会被拦下每次提交）；改为先找 `node_modules/.bin/nexus-devflow`，没有再用 PATH 上的 `nexus-devflow`，都没有时提示 `pnpm install-cli` 并非零退出。已装旧钩子的宿主（被旧钩子拦住提交时只看到 npx 的报错）：重跑 `nexus-devflow install-hooks`，它会把旧 pre-commit 报为过期，按提示用 `PRE_COMMIT` 导出替换。

## [0.8.0] - 2026-10-20

- 新增：kit 根目录 `pnpm install-cli`，建立或修复 `nexus-devflow` 全局命令：软链永远指向 kit 主仓库的 `packages/devflow/dist/cli.js`（在工作树里执行也一样），默认放 `~/.local/bin`（`--bin-dir` 可改）；同名软链替换、普通文件拒绝；目录不在 PATH 或被同名命令遮住时打印处理办法并非零退出；最后自检 `nexus-devflow --help`。
- 修复：`nexus-devflow --help` 打印用法后以 0 退出，不再按未知子命令报错退出 2。
- 修复：worktree rm 在调用方当前目录位于待删工作树内时拒绝执行并提示先 cd 回主仓库，不再删掉调用方 shell 的工作目录导致后续命令全部 spawn ENOENT。
- 新增：task 执行器接口。配置从 task.agy 单段改为 task.executor（默认执行器名）加 task.executors（每个执行器的启动命令、必填模型与权限参数），内置 agy 与 opencode 双适配器；只写旧 task.agy 段的配置按单执行器等价读取；0.7.0 冻结的派发快照在宿主 nexus.config.json 不改动时直接加载与续跑。任务 execution 段可覆盖执行器与模型，dispatch/resume 加 `--model`（已有快照换模型须同时 `--refresh-definition`；执行器在 task start 建树前就失败、任务分支尚不存在时，可在主仓 `dispatch --refresh-definition --model` 重新确认后重派）。
- 新增：opencode 以非零退出码失败时，运行记录的 error 追加执行器最后一条报错事件（类型与原文，清洗控制字符并截断）；限流（provider.quota）另附换模型重派的命令提示。task status、task watch 与 notify.log 随之可见。
- 新增：每次运行收尾写结束分类 endReason（delivered/blocked/interrupted/needs_approval/failed）并追加一行到该任务控制目录下的 notify.log（`<controlDir>/<任务标识>/notify.log`）；`task status` 在进程状态后显示分类。needs_approval 识别“退出码 0 却停在计划确认”的运行，只是给协调者的诊断提示，不改写真实退出码、不授予任何权限。结束流水写入失败保留诊断不改变收尾。
- 新增：`nexus-devflow task watch <任务标识...> | --all` 观察器，轮询运行记录，任务结束打印一行摘要后退出，供调用方后台工具等待唤醒会话；监督进程已退出而记录停在运行中时按中断结束；取消观察不终止执行器。
- 破坏性：dispatch/resume 等待结束后返回的 result 字段由 agy 原始 JSON（conversation_id、status、response 等）改为执行器单据 `{ conversationId, response }`。迁移：读取 result.conversation_id 的调用方改读 result.conversationId；result.status 不再提供，成功与否看外层 state 与 commandExitCode。
- 新增：任务配置可选 deletable 删除授权。可写白名单只授权新增和修改，删除基准已有文件须逐个列入 deletable，否则验证报“删除未授权”；重命名按删除旧路径处理。未声明 deletable 的旧任务定义，字段与定义指纹保持不变。
- 新增：task.executorEnvDeny 配置（字符串数组，默认空），启动执行器前逐个剔除这些环境变量，协调者 shell 中的授权不再被执行器继承。
- 变更：派发与续跑提示词写明派发即批准任务文件列出的计划与范围，执行者记录步骤后继续实施、不结束回合等待重复批准；`task new` 生成的模板增加背景与证据、已批准计划与授权、输入与操作步骤、验收清单、交付物与失败处理五节。

## [0.7.0] - 2026-10-15

- 修复：task dispatch（含预览）、resume、verify、accept 提示固定起点脱离当前主仓历史的风险，stderr 与 JSON 保留两个 SHA 和原树处理步骤；不自动改写基准或拒绝有效交付。
- 修复：task 待验收启动报错给出正式返工 JSON 必填项及 rework、resume 路径；输入、配置、规则、验证日志、产物和审计的 SHA-256 错误打印期望值与实际值。
- 内部：补充独立后台派发与输出重定向、共享额度、长命令检查点、主仓新增提交核对及改写历史后的集成规则；命令替换通过公开 CLI 回归验证。

- 修复：task 执行窗口内主仓只快进出新提交且工作区干净时，审计不再判 failed，改为在 run.json 的 mainWarning、等待输出和 status --short 列出新增提交；未提交改动、隐藏索引、切分支和改写历史仍判异常，复跑命令的审计不放宽。
- 修复：task 中断记录在执行器进程组确认退出后才提交，不再与残留后代抢写任务树。
- 修复：task dispatch/start 拒绝既未提交也未被 Git 忽略的输入，避免复制进任务树后 verify 永远失败。
- 修复：task status 单个任务读取失败只在该行报错；规则文件按 task.rules 排除。
- 修复：task 分钟类配置上限 35791、验证期限上限 2147483 秒，超出 Node 定时器上限的值拒绝，不再让执行器一启动就被终止；已有配置超限时所有 task 命令报配置错误，按提示改小即可。残锁报错给出锁路径与清理条件。
- 修复：task 判断任务、规则和输入是否已提交时不再受 core.quotepath 转义和通配符影响；git 默认配置下中文规则文件名不再被误报未提交。只暂存未提交的输入按未提交处理。
- 修复：task status 指定任务读取失败时退出 1；accept 输出与 stderr 列出该任务执行期间的主仓快进提醒。
- 修复：task 派发、续跑与独立复跑审计主仓受跟踪文件、暂存区及 HEAD；直接写主仓或把改动提交不能绕过验证。异常保留原始记录，协调者用 verify --main-review 明确登记核对依据后复跑，验收绑定审计与核对记录指纹。

- 新增：devflow 的 `task new|dispatch|start|status|resume|rework|verify|accept`，取材 旧项目C 的真实任务管线。宿主使用可选 task 配置，任务树独立配置目录和准备命令；agy 原会话续跑、失败留档、独立复跑与提交绑定验收。
- 新增：任务状态分别展示最近进程、最近复跑和正式验收；任务树回收后明确历史已集成或当前无法对账。
- 内部：真实子进程任务集成测试与 c8 四项覆盖率门禁纳入 check，需求、架构、规范与可选接入示例同步。

## [0.6.0] - 2026-10-14

- 新增：`@nexus-kit/runtime/assets` 图像资源。`createLoader`：加载调度器，任务按档位（0 挡门 / 1 可见 / 2 附近 / 3 空闲）与次序值排队，在飞的不打断，并发上限默认 6；同一 key（通常是 URL）在飞或排队时共用结果、不发第二次；每次调用可带 AbortSignal，全部取消且还在排队才出队；`hold` 关键闸门在关键资源有结论或封顶时限前压住档位 2、3。`createImageCache`：下载并解码成 ImageBitmap，引用计数持有，引用为零进 LRU，超预算淘汰时立即 `close()` 并通知宿主；失败不进缓存。`mapLimit`（限并发、按序返回）与 `whenIdle`（空闲执行，老 iOS 退定时器）。传入 `perf` 时登记 `assets.bitmapMB`、`assets.bitmaps`、`assets.queued`、`assets.running` 进水位长线。
- 新增：`@nexus-kit/runtime/audio` 音频。`createAudioHost`：惰性创建 AudioContext，`unlock()` 在手势里调；回前台（`visibilitychange` 与 `statechange`）对任何非 running 状态（含 iOS 的 `interrupted`）resume，落地仍不行就换新 context（上限 3 次）并广播 `onRebuild`；master 与分轨总线，按来源登记的下潜取最深一档；`whenRunning` 发声前置门；可选 `suspendWhenHidden`；`resetSession()` 处理 iOS 停麦后输出变轻。`createSamplePlayer`：解码缓存按字节预算 LRU、在途去重、引擎重建全清；HTTP 错误与解码失败永不重试，已知缺失直接静默；音效同 key 限频（墙钟）、补播时限 300ms、同时发声上限按优先级与音量抢占、句柄淡出停止；预热经 `/assets` 调度器排队，真触发直接下载并撤回排队中的同 key 预热；音乐记意图、取号仲裁晚到的解码、单次曲播完撤意图、回到 running 与重建后校对重播；`audio.decodedMB` 进水位。音量偏好的解析、钳制与「全默认不写」序列化。
- 新增：`/assets` 调度器的 `state(key)`：查任务在排队还是在飞。
- 内部：`pnpm e2e` 增加音频一条（Chromium：解锁补播、限频与发声上限、节点回收、补播时限、永不重试、挂起先唤醒、假死重建续播、指标进水位）。
- 内部：`pnpm e2e` 增加图像资源一条（慢网下关键闸门、并发上限、同图只下一次、淘汰即关位图、指标进水位）。

## [0.5.0] - 2026-10-14

- 新增：`@nexus-kit/runtime/perf` 性能采集。`createPerf` 每 5 秒采一个水位点（帧率、卡顿、最差一帧、JS 堆、DOM 节点、存储用量、长任务，加宿主经 `registerGauge` 登记的指标；读不到记 null），环形长线约 2.8 小时，`trend()` 给出首尾、净增与峰值；每个会话最后 120 个点跨会话保留（多窗口各写各的行），上一局闪退前的水位下一局能导出；`captureBoot` 采启动画像（导航分段、按类型的网络字节与缓存命中、最慢资源、是否 SW 接管），留最近 5 次；`milestone` / `span` / `spanAsync` 记时间点与阶段耗时；帧统计支持 rAF 自测与宿主每帧 `frameStart/frameEnd`；可选 `installGlCounter` 记 GL 对象净存活数与纹理字节。数据进诊断文件：启动画像、性能走势、其他会话最后的水位三节，及「性能数据（JSONL）」附录。
- 新增：`/log` 的 `registerAppendix` 与 `exportText({ appendix })`：附录排在日志之后，复制到聊天可不带。
- 新增：模板接入性能采集：`observe.ts` 创建并启动，挂载时（`onAppMounted`）与 load 后各采一次启动画像；复制诊断内容不带 JSONL 附录。
- 内部：诊断 e2e 断言启动画像、性能走势、JSONL 各类行与被杀那一局的水位。

## [0.4.0] - 2026-10-14

- 新增：`@nexus-kit/runtime` 包。`/log`：命名日志、级别阈值（`?log=debug` 只对本会话生效）、按模块分区的环形缓冲、跨会话保留（按会话轮转、有总量上限）、行式文本导出，写盘失败计入导出头部。`/lifecycle`：上一局退出判词（首次 / 正常 / 疑似异常 / 无法判定，多窗口各记各的，Web Locks 区分「还开着」与「刚闪退」）、未捕获异常进日志（限频）、诊断文件交付（系统分享优先、下载兜底，导出时去掉 URL 查询串）、离开前限时保存。
- 新增：`/lifecycle` 诊断面板（发送诊断文件 / 复制诊断内容，原生 DOM，不依赖应用框架与样式）与白屏兜底（挂载前异常或渲染崩溃时整页显示诊断面板）；触屏设备优先系统分享，桌面直接下载。
- 新增：`/boot`（`reloadLatest`、`bootGuardScript`、`markBooted`）与 `/lifecycle` 的 `reloadToLatestVersion`：兜底页「重新加载」先激活已下载好的新版本再刷新（升级确认原则的唯一例外），没有新版本时检查完立即刷新；主包加载失败的内联兜底与它同一份源码、只用 ES5。整页诊断面板的「重新加载」默认走这条路。`/log` 的 `truncateExport`：复制到聊天时截短（头部完整、日志取最近的行、补会话分隔、省略说明由宿主给）。
- 新增：模板经 vite 注入主包加载失败兜底——主包没加载上时显示「加载失败 + 重新加载」，不再一片白；主包晚到时自动撤下。
- 新增：模板接入日志、取证、异常捕获与白屏兜底（根错误边界），pwa 控制器的日志写进同一份记录；版本号 2 秒内连点 5 次打开诊断面板，第 3 下起提示还差几下。
- 变更：`worktree.postMerge` 默认改为先 `pnpm install --frozen-lockfile` 再 `pnpm build`——工作树里加了依赖时，合入后主仓库的验证不再因找不到新依赖而失败；没写 `postMerge` 的宿主升级后自动生效，不用改；自定义了 `postMerge` 的宿主请把 `["pnpm", "install", "--frozen-lockfile"]` 加为数组的第一项。
- 内部：工作树提示统一为 `pnpm worktree:*`；e2e 产物改放 `.e2e/` 并登记为可再生，回收工作树不再被拦。
- 内部：`pnpm e2e` 增加日志与诊断一条（刷新保留、CDP 杀进程后判疑似异常、导出内容）；init-app 改为从 `packages/` 读取 kit 包清单。

## [0.3.0] - 2026-10-14

- 新增：`nexus-devflow worktree new|merge|rm|ls|isolate|hook-create|hook-remove` —— 并行开发工作树：共享项软链回主仓库、预览端口登记、合入只快进（分叉拒绝、并发合入拒绝、被钩子拦下自动还原残留、合入后在主仓库验证）、回收先停服务再删目录并拦截不可再生文件；接 Claude Code 的 WorktreeCreate/WorktreeRemove 钩子。配置在 `nexus.config.json` 的 `worktree` 段。
- 新增：`nexus-devflow release [--ack|--lock|--unlock]` —— 发版一条命令（落款校验 → 放锁 → 检查/构建/部署 → 打 tag 推送 → 可选 GitHub Release → 收锁）；`install-hooks` 额外写入 reference-transaction 发版锁钩子，发版期间冻结主干、凭 `NEXUS_RELEASE_TOKEN` 放行。已接入的项目升级后执行一次 `pnpm hooks` 才会装上新钩子。
- 新增：模板接入 `worktree:*` / `release*` 脚本与 `.claude/settings.json` 钩子，交付规范 §5 发布、§6 并行开发改为以这两组命令为准。

## [0.2.0] - 2026-10-13

- 破坏性：「稍后」改为有效期制——同一构建在本次打开期间不再自动提醒，最长 24 小时后心跳或切前台命中会再提醒（`dismissTtlMs` 可配）。此前同一构建在整个会话内永不再提醒；接入方无需改代码。
- 变更：模板升级弹窗不再内置「强制更新」按钮，入口由项目自行挂载（`usePwaUpdate().forceUpgrade` 不变）。

## [0.1.0] - 2026-10-13

- 新增：`@nexus-kit/pwa` —— PWA 控制器（检测链、弹窗时机、升级状态机、强制更新、`?nosw=1`）、版本比对、安装环境识别、离线补缓存、持久化存储申请。
- 新增：`@nexus-kit/pwa-react` —— `usePwaUpdate`（快照订阅 + 带重入闸的确认升级）、`useInstallPrompt`。
- 新增：`@nexus-kit/vite` —— `nexusPwa()` 构建插件（版本注入、version.json、VitePWA 红线配置、运行时缓存分区与旧仓清理）与 `verifyPwaBuild()` 构建后门禁。
- 新增：`@nexus-kit/devflow` —— `nexus-devflow` 命令：活文档审计、CHANGELOG 提交门禁、git hooks、部署到自有服务器（冒烟 + 自动回滚）与 nginx 样板。
- 内部：升级确认重入闸加会话号，取消后的旧保存迟到结算不再放开新一轮的闸（复审发现的竞态）；dist 新鲜度门禁按暂存区判定。
- 新增：`templates/webapp` 新项目模板与 `pnpm init-app`；模板自带通用开发规范与活文档体系；`pnpm e2e` 真浏览器升级链验证。
