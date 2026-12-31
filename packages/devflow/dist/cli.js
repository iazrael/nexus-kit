#!/usr/bin/env node
/**
 * nexus-devflow：工程流程命令入口（读宿主仓库根 nexus.config.json）。
 * 每个子命令支持 --help/-h 查用法（子命令清单见下方 USAGE，注释不再重复维护）；
 * docs-audit、check-changelog、deploy 是零参数命令，install-hooks 仅接受 --agents，多余参数拒绝执行，
 * 防止误传参数（如 --help）直接触发部署、装钩子等实际动作。
 */
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { changelogGate } from "./changelog/check-changelog.js";
import { loadChangelogConfig, loadNexusConfig, loadNexusConfigAt } from "./config/config.js";
import { auditDocs } from "./docs/docs-audit.js";
import { installAgentHooks, installHooks, outdatedAgentHooks, outdatedHooks } from "./hooks/hooks.js";
import { buildChildPath } from "./worktree/worktree-lib.js";
function git(args, cwd) {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...(cwd ? { cwd } : {}) });
}
function listMarkdown(dir) {
    if (!existsSync(dir))
        return [];
    const out = [];
    for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory())
            out.push(...listMarkdown(p));
        else if (e.isFile() && e.name.endsWith(".md"))
            out.push(p);
    }
    return out;
}
const USAGE = `用法：nexus-devflow <子命令>（子命令后加 --help 查详情）
  docs-audit              活文档审计（基准行/状态行/索引登记/相对链接）
  check-changelog         precommit：源码有改动而 CHANGELOG 无新增条目即拒
  install-hooks [--agents] core.hooksPath → .githooks，写入 Git 钩子（--agents 同步写入 Antigravity / Claude Code 钩子）
  deploy                  部署 dist 到自有服务器（冒烟 + 自动回滚）
  worktree <子命令>        并行开发工作树：new / merge / rm / ls / isolate / guard-* / main-edit / sync-deps / hook-*
  release                 发版一条命令（--ack 执行、--lock 手动放锁、--unlock 清锁）
  task <子命令>            多 Agent 任务派发与原会话续跑`;
const WORKTREE_USAGE = `用法：
  nexus-devflow worktree new <分支名> [--from=<起点>] [--isolate=<共享项,共享项>]
  nexus-devflow worktree merge <分支名|工作树目录名|路径> [--allow-dirty-worktree]
  nexus-devflow worktree rm <工作树目录名|路径|分支名> [--force]
  nexus-devflow worktree ls
  nexus-devflow worktree isolate <共享项,共享项> [--empty]     （在工作树里执行）
  nexus-devflow worktree guard-commit                         （Git pre-commit 主仓直提守卫）
  nexus-devflow worktree guard-write                          （Antigravity / Claude Code PreToolUse 写前守卫，读 stdin JSON）
  nexus-devflow worktree guard-session                        （Antigravity SessionStart 主仓提醒，读 stdin JSON）
  nexus-devflow worktree main-edit on|off|status              （开关临时主仓编辑豁免）
  nexus-devflow worktree sync-deps post-create|post-merge [--pm npm|pnpm] [--dir <子目录>]
  nexus-devflow worktree hook-create | hook-remove           （Claude Code 钩子，读 stdin JSON）

  new        在项目下的 .worktrees/（或 worktree.dir 配置目录）下建树：自主干新建分支、共享项软链回主仓库、登记预览端口、
             按需执行 worktree.syncDeps，再跑 worktree.postCreate（默认空）。--isolate 列出的共享项留空目录，由本树自己生成。
  merge      把分支合回主干：检查主仓与目标工作树均干净，分支须先在工作树 git rebase <主干> 并验证，这里只快进；
             分叉即拒绝；被钩子拦下时自动还原主仓库残留；合入后按新配置执行 worktree.syncDeps（如开启）和 worktree.postMerge，失败非零退出。
  rm         回收：先停该树起的服务与 pm2 应用，再删目录；未提交改动或不可再生的被忽略文件拒绝回收，
             确认都不要了加 --force。分支保留。
  isolate    把共享项改为本树独立：默认复制主仓库现有内容，--empty 留空。
  sync-deps  macOS 下经 APFS CoW 秒级克隆主仓 node_modules（校验 lockfile SHA-256 与 Node ABI/OS/Arch），失败自动回落安装。`;
const RELEASE_USAGE = `用法：
  nexus-devflow release                            发版前置校验（主仓库、主干、干净、落款小节、tag 未占用），不带 --ack 校验后拒绝
  nexus-devflow release --ack                      认领/放开发版锁，实际执行发版链、打 tag 并推送
  nexus-devflow release --lock [--ttl-min=<分钟>]   手动放发版锁（落款与评审修复合入期间冻结主干）
  nexus-devflow release --unlock                   清除发版锁`;
/** 零参数命令：不解析业务参数，--help/-h 打印用法退出 0，多余参数拒绝执行 */
const NO_ARG_CMDS = new Set(["docs-audit", "check-changelog", "deploy"]);
function noArgGate(cmd, rest) {
    if (rest.some((a) => a === "--help" || a === "-h")) {
        console.log(USAGE);
        return 0;
    }
    if (rest.length > 0) {
        console.error(`nexus-devflow ${cmd} 不接受参数：${rest.join(" ")}\n${USAGE}`);
        return 2;
    }
    return undefined;
}
/** 子命令输出走 stderr：钩子模式下 stdout 只许输出工作树路径；同时把当前 nexus-devflow 所在 bin 目录前置到 PATH */
function runToStderr(cmd, args, cwd) {
    const childPath = buildChildPath(process.argv[1], process.env.PATH);
    execFileSync(cmd, args, {
        cwd,
        stdio: ["ignore", 2, 2],
        env: childPath === undefined ? process.env : { ...process.env, PATH: childPath },
    });
}
function readStdinJsonSafe() {
    const raw = readFileSync(0, "utf8").trim();
    if (raw === "")
        return {};
    try {
        return JSON.parse(raw);
    }
    catch {
        return {};
    }
}
async function worktreeCmd(argv) {
    const [sub, ...rest] = argv;
    if (sub === "--help" || sub === "-h") {
        console.log(WORKTREE_USAGE);
        return 0;
    }
    const { values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
            from: { type: "string" },
            isolate: { type: "string" },
            force: { type: "boolean" },
            empty: { type: "boolean" },
            "allow-dirty-worktree": { type: "boolean" },
            pm: { type: "string" },
            dir: { type: "string" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (sub === undefined || values.help === true) {
        console.log(WORKTREE_USAGE);
        return sub === undefined ? 2 : 0;
    }
    if (sub === "guard-commit") {
        const { guardCommit } = await import("./worktree/worktree-guard.js");
        const verdict = guardCommit(process.cwd());
        if (verdict.notice)
            console.error(verdict.notice);
        if (!verdict.allow) {
            console.error(verdict.reason ?? "[worktree] 禁止在主工作树直接提交");
            return 1;
        }
        return 0;
    }
    if (sub === "guard-write") {
        const { guardWrite } = await import("./worktree/worktree-guard.js");
        const out = guardWrite(process.cwd(), readStdinJsonSafe());
        console.log(JSON.stringify(out));
        return 0;
    }
    if (sub === "guard-session") {
        const { guardSession } = await import("./worktree/worktree-guard.js");
        const out = guardSession(process.cwd(), readStdinJsonSafe());
        console.log(JSON.stringify(out));
        return 0;
    }
    if (sub === "main-edit") {
        const { worktreeMainEdit } = await import("./worktree/worktree-guard.js");
        const action = positionals[0];
        if (action !== "on" && action !== "off" && action !== "status") {
            console.error("用法：nexus-devflow worktree main-edit on|off|status");
            return 2;
        }
        console.log(worktreeMainEdit(process.cwd(), action));
        return 0;
    }
    if (sub === "sync-deps") {
        const { syncWorktreeDeps } = await import("./worktree/worktree-deps.js");
        const mode = positionals[0];
        if (mode !== "post-create" && mode !== "post-merge") {
            console.error("用法：nexus-devflow worktree sync-deps post-create|post-merge [--pm npm|pnpm] [--dir <子目录>]");
            return 2;
        }
        const pm = values.pm;
        if (pm !== undefined && pm !== "npm" && pm !== "pnpm") {
            throw new Error(`[sync-deps] --pm 必须是 npm 或 pnpm，收到：${pm}`);
        }
        syncWorktreeDeps({
            cwd: process.cwd(),
            mode,
            ...(pm === undefined ? {} : { pm }),
            ...(values.dir === undefined ? {} : { dir: values.dir }),
        });
        return 0;
    }
    const wt = await import("./worktree/worktree.js");
    const { systemProcessProbe } = await import("./worktree/worktree-procs.js");
    const hookMode = sub === "hook-create" || sub === "hook-remove";
    const env = {
        cwd: process.cwd(),
        config: loadNexusConfig().worktree,
        loadConfig: (dir) => loadNexusConfigAt(dir).worktree,
        log: (m) => (hookMode ? console.error(m) : console.log(m)),
        procs: systemProcessProbe(),
        run: runToStderr,
    };
    const need = (what) => {
        const v = positionals[0];
        if (v === undefined)
            throw new Error(`[worktree] 缺少${what}\n${WORKTREE_USAGE}`);
        return v;
    };
    const list = (v) => (v === undefined ? [] : v.split(",").filter(Boolean));
    switch (sub) {
        case "new": {
            const branch = need("分支名");
            const { root, port, ports } = wt.worktreeNew(env, {
                branch,
                isolate: list(values.isolate),
                ...(values.from === undefined ? {} : { from: values.from }),
            });
            const portLine = ports
                ? `端口 ${Object.entries(ports)
                    .map(([k, v]) => `${k}=${v}`)
                    .join(" ")}${env.config.envFile ? `（已写入 ${env.config.envFile}）` : ""}`
                : `预览端口 ${port}（已登记到本工作树）`;
            const startLine = env.config.devHint
                ? `启动开发：${env.config.devHint}`
                : `起服务加 --port ${port} --strictPort，端口撞了会静默连到别的检出。`;
            console.log(`
[worktree] 就绪：${root}
  ${portLine}；${startLine}
  做完且验证全绿后：在本工作树 git rebase ${env.config.base} 并在变基后的代码上重新验证，
  然后回主仓库单独执行合回：pnpm worktree:merge ${branch}（即 nexus-devflow worktree merge）
  确认合入成功后回收：pnpm worktree:rm ${basename(root)}`);
            return 0;
        }
        case "merge":
            wt.worktreeMerge(env, need("分支名"), { allowDirtyWorktree: values["allow-dirty-worktree"] === true });
            return 0;
        case "rm":
            wt.worktreeRemove(env, need("工作树名"), { force: values.force === true });
            return 0;
        case "ls":
            for (const line of wt.worktreeList(env))
                console.log(line);
            return 0;
        case "isolate":
            wt.worktreeIsolate(env, list(need("共享项")), values.empty === true);
            return 0;
        case "hook-create":
            console.log(wt.hookCreate(env, JSON.parse(readFileSync(0, "utf8"))));
            return 0;
        case "hook-remove":
            wt.hookRemove(env, JSON.parse(readFileSync(0, "utf8")));
            return 0;
        default:
            console.error(WORKTREE_USAGE);
            return 2;
    }
}
async function releaseCmd(argv) {
    const { values } = parseArgs({
        args: argv,
        options: {
            ack: { type: "boolean" },
            lock: { type: "boolean" },
            unlock: { type: "boolean" },
            "ttl-min": { type: "string" },
            help: { type: "boolean", short: "h" },
        },
    });
    if (values.help === true) {
        console.log(RELEASE_USAGE);
        return 0;
    }
    const cfg = loadNexusConfig();
    const rel = await import("./release/release.js");
    const commonDir = resolve(git(["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
    if (values.unlock === true) {
        console.log(rel.clearReleaseLock(commonDir) ? `[release] 已清锁：${join(commonDir, rel.RELEASE_LOCK)}` : "[release] 没有发版锁，无需清理");
        return 0;
    }
    if (values.lock === true) {
        const ttl = values["ttl-min"] === undefined ? cfg.release.holdTtlMin : Number(values["ttl-min"]);
        if (!Number.isInteger(ttl) || ttl < 1)
            throw new Error("[release] --ttl-min 必须是正整数");
        const lock = rel.holdReleaseLock(commonDir, {
            ref: `refs/heads/${cfg.worktree.base}`,
            ttlMin: ttl,
            now: new Date(),
            token: randomBytes(16).toString("hex"),
            pid: process.pid,
        });
        console.log(`[release] 发版锁已放：${cfg.worktree.base} 冻结 ${ttl} 分钟（至 ${new Date(lock.expires * 1000).toLocaleTimeString()}）。`);
        console.log(`[release] 发版执行人在自己的会话 export ${rel.TOKEN_ENV}=${lock.token}（落款与评审修复的合入凭此放行），随后 release --ack 认领此锁续跑。`);
        return 0;
    }
    const { parseChangelogHistory, INTERNAL_PREFIX, WIP_PREFIX } = await import("./changelog/changelog-parse.js");
    rel.runRelease({
        repoRoot: process.cwd(),
        appRoot: resolve(cfg.repoRoot, cfg.appRoot),
        changelogPath: resolve(cfg.repoRoot, cfg.changelog.path),
        base: cfg.worktree.base,
        config: cfg.release,
        ack: values.ack === true,
    }, {
        git: (args) => git([...args]).trim(),
        run: (cmd, args) => execFileSync(cmd, args, { stdio: "inherit" }),
        log: (m) => console.log(m),
        now: () => new Date(),
        token: () => randomBytes(16).toString("hex"),
        pid: process.pid,
        changelogSection: (md, version) => {
            const hit = parseChangelogHistory(md, { hiddenPrefixes: [] }).find((r) => r.version === version);
            return hit === undefined ? null : { date: hit.date, entries: hit.notes };
        },
        internalPrefix: INTERNAL_PREFIX,
        wipPrefix: WIP_PREFIX,
    });
    return 0;
}
async function main(cmd, rest) {
    if (cmd === undefined) {
        console.error(USAGE);
        return 2;
    }
    if (cmd === "--help" || cmd === "-h") {
        console.log(USAGE);
        return 0;
    }
    if (NO_ARG_CMDS.has(cmd)) {
        const gate = noArgGate(cmd, rest);
        if (gate !== undefined)
            return gate;
    }
    switch (cmd) {
        case "docs-audit": {
            const cfg = loadNexusConfig();
            const { errors, checked } = auditDocs({
                repoRoot: cfg.repoRoot,
                docsRoot: cfg.docs.root,
                archiveDir: cfg.docs.archiveDir,
                designDir: cfg.docs.designDir,
                index: cfg.docs.index,
            }, { listMarkdown, read: (p) => readFileSync(p, "utf8"), exists: existsSync });
            if (errors.length > 0) {
                console.error(`[docs] 审计失败（${errors.length} 项）：`);
                for (const e of errors)
                    console.error(`- ${e}`);
                return 1;
            }
            console.log(`[docs] 活文档索引、头部元数据与相对链接校验通过（${checked} 篇）`);
            return 0;
        }
        case "check-changelog": {
            const cfg = loadChangelogConfig();
            const staged = git(["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "-z"]).split("\0").filter(Boolean);
            const diff = git(["-c", "core.quotepath=false", "diff", "--cached", "-U0", "--", resolve(cfg.repoRoot, cfg.changelog.path)]);
            const verdict = changelogGate({ staged, changelogDiff: diff, sourceDirs: cfg.changelog.sourceDirs });
            if (!verdict.ok) {
                console.error(verdict.message);
                return 1;
            }
            return 0;
        }
        case "install-hooks": {
            let values;
            let positionals;
            try {
                ({ values, positionals } = parseArgs({
                    args: rest,
                    allowPositionals: true,
                    options: {
                        agents: { type: "boolean" },
                        help: { type: "boolean", short: "h" },
                    },
                }));
            }
            catch (error) {
                console.error(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
                return 2;
            }
            if (values.help === true) {
                console.log(USAGE);
                return 0;
            }
            if (positionals.length > 0) {
                console.error(`nexus-devflow install-hooks 不接受位置参数：${positionals.join(" ")}\n${USAGE}`);
                return 2;
            }
            const cfg = loadNexusConfig();
            const written = installHooks(cfg.repoRoot, (args) => void git(args, cfg.repoRoot));
            console.log(`[hooks] core.hooksPath=.githooks${written.length > 0 ? `，已写入 ${written.join("、")}` : "（钩子已存在，未覆盖）"}`);
            const outdated = outdatedHooks(cfg.repoRoot);
            if (outdated.length > 0) {
                console.warn(`[hooks] ⚠ ${outdated.join("、")} 与当前 kit 版本的内容不同，未覆盖（可能是宿主改过或旧版 kit 装的）——` +
                    "手动对比 @nexuskits/devflow 的 hooks 导出（PRE_COMMIT / REFERENCE_TRANSACTION）合并进去，否则 kit 的新逻辑不生效（如主仓保护、发版锁、pre-commit 命令查找）");
            }
            if (values.agents === true) {
                const writtenAgents = installAgentHooks(cfg.repoRoot);
                console.log(`[hooks] AI 引擎钩子${writtenAgents.length > 0 ? `已写入 ${writtenAgents.join("、")}` : "（.agents/hooks.json 与 .claude/settings.json 均已存在，未覆盖）"}`);
                const outdatedAgents = outdatedAgentHooks(cfg.repoRoot);
                if (outdatedAgents.length > 0) {
                    console.warn(`[hooks] ⚠ ${outdatedAgents.join("、")} 与当前 kit 版本的内容不同，未覆盖——手动对比 @nexuskits/devflow 的 AGENTS_HOOKS / CLAUDE_SETTINGS 合并进去`);
                }
            }
            return 0;
        }
        case "deploy": {
            const cfg = loadNexusConfig();
            if (cfg.deploy === null)
                throw new Error("[deploy] nexus.config.json 没有 deploy 段");
            const { runDeploy } = await import("./deploy/deploy.js");
            const { assertInjectedBuild, readBundleCodes } = await import("./deploy/dist-fingerprint.js");
            runDeploy({ config: cfg.deploy, appRoot: resolve(cfg.repoRoot, cfg.appRoot) }, {
                run: (c, args) => execFileSync(c, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] }),
                ssh: (remote) => execFileSync("ssh", ["-o", "ConnectTimeout=10", cfg.deploy.target, remote], {
                    encoding: "utf8",
                    stdio: ["ignore", "pipe", "inherit"],
                }),
                log: (m) => console.log(m),
                readFile: (p) => readFileSync(p, "utf8"),
                exists: existsSync,
                readBundleCodes,
                assertInjectedBuild,
            });
            return 0;
        }
        case "task": {
            const { taskCommand } = await import("./task/cli.js");
            try {
                return await taskCommand(rest);
            }
            catch (e) {
                throw new Error(`[task] ${e instanceof Error ? e.message : String(e)}`, { cause: e });
            }
        }
        case "worktree":
            return worktreeCmd(rest);
        case "release":
            return releaseCmd(rest);
        default:
            console.error(USAGE);
            return 2;
    }
}
main(process.argv[2], process.argv.slice(3)).then((code) => process.exit(code), (error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
});
