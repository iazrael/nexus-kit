/**
 * 工作树命令验收：每个用例在临时目录建真 git 仓库跑真 git（合入语义、钩子拦截、回收判定都以 git
 * 的真实行为为准）；进程探测用假件（不碰本机真进程），命令执行记录调用并可指定失败。
 */
import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseNexusConfig, type WorktreeConfig } from "../config/config.ts";
import {
  hookCreate,
  hookRemove,
  removeStaleLock,
  worktreeIsolate,
  worktreeList,
  worktreeMerge,
  worktreeNew,
  worktreeRemove,
  type ProcessProbe,
  type WorktreeEnv,
} from "./worktree.ts";

const temps: string[] = [];
afterEach(async () => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
});

function git(cwd: string, ...argv: string[]): string {
  return execFileSync("git", argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** 临时目录下的主仓库：一个提交、忽略构建计数器与 research，钩子目录指向仓库外的空目录 */
function newRepo(): { base: string; main: string; hooks: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "nexus-wt-")));
  temps.push(base);
  const main = join(base, "app");
  const hooks = join(base, "hooks");
  mkdirSync(main);
  mkdirSync(hooks);
  git(main, "init", "-q", "-b", "main");
  git(main, "config", "user.email", "t@nexus.local");
  git(main, "config", "user.name", "t");
  git(main, "config", "core.hooksPath", hooks);
  writeFileSync(join(main, ".gitignore"), ".build-number\nresearch\nnode_modules/\ntemp/\n.worktrees/\n");
  writeFileSync(join(main, "a.txt"), "a\n");
  git(main, "add", "-A");
  git(main, "commit", "-q", "-m", "base");
  writeFileSync(join(main, ".build-number"), "7\n");
  mkdirSync(join(main, "research"));
  writeFileSync(join(main, "research/doc.md"), "档案\n");
  return { base, main, hooks };
}

function commitIn(root: string, name: string): void {
  writeFileSync(join(root, `${name}.txt`), `${name}\n`);
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", name);
}

interface FakeProcs extends ProcessProbe {
  listen: Map<number, number[]>;
  cwds: Map<number, string>;
  pm2: Map<string, string>;
  stopped: number[];
  pm2Deleted: string[];
}

function fakeProcs(): FakeProcs {
  const p: FakeProcs = {
    listen: new Map(),
    cwds: new Map(),
    pm2: new Map(),
    stopped: [],
    pm2Deleted: [],
    listening: () => new Map([...p.listen].filter(([pid]) => !p.stopped.includes(pid))),
    cwdOf: (pids) => new Map([...p.cwds].filter(([pid]) => pids.includes(pid))),
    ancestors: () => new Set([process.pid]),
    describe: (pid) => `fake ${pid}`,
    stop: (pid) => void p.stopped.push(pid),
    pm2AppsIn: (root) => [...p.pm2].filter(([, cwd]) => cwd.startsWith(root)).map(([name]) => name),
    pm2Delete: (name) => void p.pm2Deleted.push(name),
  };
  return p;
}

function harness(over: Partial<WorktreeConfig> = {}, failOn: (line: string) => boolean = () => false) {
  const repo = newRepo();
  const logs: string[] = [];
  const runs: Array<{ line: string; cwd: string }> = [];
  const config: WorktreeConfig = {
    ...parseNexusConfig({ worktree: { share: [".build-number", "research"], postCreate: [["setup"]], postMerge: [["verify"]] } }, repo.main)
      .worktree,
    ...over,
  };
  const procs = fakeProcs();
  // 主仓库里有 nexus.config.json 时按它重读（合入后命令要用合入后的配置）；没有就沿用本次配置
  const loadConfig = (dir: string): WorktreeConfig => {
    const file = join(dir, "nexus.config.json");
    if (!existsSync(file)) return config;
    return { ...config, ...parseNexusConfig(JSON.parse(readFileSync(file, "utf8")), dir).worktree };
  };
  const env = (cwd = repo.main): WorktreeEnv => ({
    cwd,
    config,
    loadConfig,
    log: (m) => void logs.push(m),
    procs,
    run: (cmd, args, at) => {
      const line = [cmd, ...args].join(" ");
      runs.push({ line, cwd: at });
      if (failOn(line)) throw new Error(`${line} 失败`);
    },
  });
  const wtDir = config.dir === null ? join(repo.base, "app-worktrees") : resolve(repo.main, config.dir);
  return { ...repo, logs, runs, procs, env, wtDir };
}

/** 真子模块：Git 元数据在父仓库内，主工作区路径含空格。 */
function submoduleHarness() {
  const h = harness();
  const parent = newRepo().main;
  git(parent, "-c", "protocol.file.allow=always", "submodule", "add", "-q", h.main, "vendor/child app");
  git(parent, "commit", "-q", "-am", "add submodule");
  const sub = join(parent, "vendor/child app");
  git(sub, "config", "user.email", "t@nexus.local");
  git(sub, "config", "user.name", "t");
  git(sub, "config", "core.hooksPath", h.hooks);
  writeFileSync(join(sub, ".build-number"), "7\n");
  mkdirSync(join(sub, "research"));
  writeFileSync(join(sub, "research/doc.md"), "档案\n");
  const parentState = () => ({
    head: git(parent, "rev-parse", "HEAD"),
    refs: git(parent, "for-each-ref", "--format=%(refname) %(objectname)"),
    index: git(parent, "ls-files", "--stage"),
    modules: readFileSync(join(parent, ".gitmodules"), "utf8"),
  });
  const wtDir = h.env(sub).config.dir === null ? join(parent, "vendor/child app-worktrees") : resolve(sub, h.env(sub).config.dir!);
  return { ...h, parent, sub, parentState, env: (cwd = sub) => h.env(cwd), wtDir };
}

function yieldLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 50));
}

describe("子模块工作树", () => {
  it.each(["主工作区", "关联工作树"])(
    "从%s建树、快进合入和回收，父仓库引用与暂存区不变",
    async (caller) => {
      const h = submoduleHarness();
      await yieldLoop();
      const before = h.parentState();
      expect(worktreeList(h.env())[0]).toBe(`${h.sub}  [main]  主仓库（预览端口 4173）`);
      const { root } = worktreeNew(h.env(), { branch: "feat/submodule" });
      await yieldLoop();
      expect(root).toBe(join(h.wtDir, "feat-submodule"));
      expect(readlinkSync(join(root, ".build-number"))).toBe(join(h.sub, ".build-number"));
      mkdirSync(join(root, "nested"));
      const env = h.env(caller === "主工作区" ? h.sub : join(root, "nested"));
      expect(worktreeList(env)[0]).toContain(h.sub);
      const second = worktreeNew(env, { branch: "feat/second" });
      await yieldLoop();
      expect(second.root).toBe(join(h.wtDir, "feat-second"));
      commitIn(root, "submodule-change");
      await yieldLoop();
      const head = git(root, "rev-parse", "HEAD");
      expect(worktreeMerge(env, "feat/submodule")).toBe("ff");
      await yieldLoop();
      expect(git(h.sub, "rev-parse", "HEAD")).toBe(head);
      expect(h.runs.at(-1)).toEqual({ line: "verify", cwd: h.sub });
      expect(h.parentState()).toEqual(before);
      worktreeRemove(h.env(), "feat-submodule", { force: false });
      await yieldLoop();
      worktreeRemove(h.env(), "feat/second", { force: false });
      await yieldLoop();
      expect(existsSync(root)).toBe(false);
      expect(worktreeList(h.env())).toHaveLength(1);
      expect(h.parentState()).toEqual(before);
    },
    60_000,
  );

  it("子模块主工作区不干净时拒绝合入，未提交文件阻止回收", () => {
    const h = submoduleHarness();
    const before = h.parentState();
    const { root } = worktreeNew(h.env(), { branch: "feat/dirty-submodule" });
    commitIn(root, "submodule-change");
    writeFileSync(join(h.sub, "a.txt"), "local edit\n");
    expect(() => worktreeMerge(h.env(), "feat/dirty-submodule")).toThrow(/工作区不干净/);
    expect(readFileSync(join(h.sub, "a.txt"), "utf8")).toBe("local edit\n");
    writeFileSync(join(root, "keep.txt"), "keep\n");
    expect(() => worktreeRemove(h.env(), "feat-dirty-submodule", { force: false })).toThrow(/keep.txt/);
    expect(existsSync(root)).toBe(true);
    expect(h.parentState()).toEqual(before);
  });

  it("Claude 钩子在子模块里建树与回收，只删除子模块已合入的工作树分支", () => {
    const h = submoduleHarness();
    const before = h.parentState();
    const root = hookCreate(h.env(), { name: "submodule-agent" });
    expect(root).toBe(join(h.wtDir, "submodule-agent"));
    expect(git(root, "rev-parse", "HEAD")).toBe(git(h.sub, "rev-parse", "HEAD"));
    hookRemove(h.env(), { worktree_path: root });
    expect(existsSync(root)).toBe(false);
    expect(git(h.sub, "branch", "--list", "worktree-submodule-agent")).toBe("");
    expect(h.parentState()).toEqual(before);
  });

  it("子模块缺少主工作区路径时拒绝建树，不回退到父仓库", () => {
    const h = submoduleHarness();
    const before = h.parentState();
    git(h.sub, "config", "--unset", "core.worktree");
    expect(() => worktreeNew(h.env(), { branch: "feat/missing-worktree" })).toThrow(/主工作区/);
    expect(h.parentState()).toEqual(before);
    expect(git(h.parent, "branch", "--list", "feat/missing-worktree")).toBe("");
  });

  it("子模块主工作区指向父仓库时拒绝操作", () => {
    const h = submoduleHarness();
    const before = h.parentState();
    git(h.sub, "config", "core.worktree", h.parent);
    expect(() => worktreeNew(h.env(), { branch: "feat/wrong-worktree" })).toThrow(/公共目录不匹配/);
    expect(h.parentState()).toEqual(before);
    expect(git(h.parent, "branch", "--list", "feat/wrong-worktree")).toBe("");
  });
});

describe("worktree new", () => {
  it("建在默认工作树目录（.worktrees）、默认 slug 命名防撞名、共享项软链回主仓库、登记端口、跑 postCreate", () => {
    const h = harness();
    const { root, port } = worktreeNew(h.env(), { branch: "feat/x" });
    expect(root).toBe(join(h.main, ".worktrees/feat-x"));
    expect(root).toBe(join(h.wtDir, "feat-x"));
    expect(git(root, "branch", "--show-current")).toBe("feat/x");
    expect(readlinkSync(join(root, ".build-number"))).toBe(join(h.main, ".build-number"));
    expect(readFileSync(join(root, "research/doc.md"), "utf8")).toBe("档案\n");
    expect(port).toBe(4183);
    expect(h.runs).toEqual([{ line: "setup", cwd: root }]);
    // 同末段不同前缀不撞名
    const fix = worktreeNew(h.env(), { branch: "fix/x" });
    expect(fix.root).toBe(join(h.wtDir, "fix-x"));
  });

  it("dirNaming: basename 保持旧末段命名", () => {
    const h = harness({ dirNaming: "basename" });
    const { root } = worktreeNew(h.env(), { branch: "feat/auth" });
    expect(root).toBe(join(h.wtDir, "auth"));
  });

  it("多端口声明避开伴生端口冲突、自动落盘 envFile 且回收时不误拦", () => {
    const h = harness({ ports: { SERVER_PORT: 0, VITE_PORT: 1 }, envFile: ".env.worktree", portStep: 2 });
    writeFileSync(join(h.main, ".gitignore"), ".build-number\nresearch\n.env.worktree\n");
    git(h.main, "add", ".gitignore");
    git(h.main, "commit", "-q", "-m", "ignore env.worktree");
    // 4175 的伴生端口 4176 正在监听，应跳过 4175 选 4177
    h.procs.listen.set(99, [4176]);
    const first = worktreeNew(h.env(), { branch: "feat/ports-a" });
    expect(first.port).toBe(4177);
    expect(first.ports).toEqual({ SERVER_PORT: 4177, VITE_PORT: 4178 });
    expect(readFileSync(join(first.root, ".env.worktree"), "utf8")).toBe("SERVER_PORT=4177\nVITE_PORT=4178\n");
    // ls 展示多端口；监听伴生端口也显示服务在跑
    h.procs.listen.set(100, [4178]);
    expect(worktreeList(h.env()).find((l) => l.includes("feat/ports-a"))).toContain("SERVER_PORT=4177, VITE_PORT=4178（服务在跑）");
    // .env.worktree 自动进回收白名单
    worktreeRemove(h.env(), "feat-ports-a", { force: false });
    expect(existsSync(first.root)).toBe(false);
  });

  it("envFile 未被 .gitignore 忽略时打印警告但不阻断建树", () => {
    const h = harness({ ports: { PORT: 0 }, envFile: ".env.custom" });
    worktreeNew(h.env(), { branch: "feat/warn-env" });
    expect(h.logs.some((l) => l.includes(".env.custom") && l.includes(".gitignore"))).toBe(true);
  });

  it("显式配置 dir: null 时回退到主仓库同级目录", () => {
    const h = harness({ dir: null });
    const { root } = worktreeNew(h.env(), { branch: "feat/legacy-dir" });
    expect(root).toBe(join(h.base, "app-worktrees/feat-legacy-dir"));
  });

  it("端口避开已登记与正在监听的；目标已存在拒绝；未知隔离项拒绝", () => {
    const h = harness();
    h.procs.listen.set(42, [4193]);
    worktreeNew(h.env(), { branch: "a" });
    expect(worktreeNew(h.env(), { branch: "b" }).port).toBe(4203);
    expect(() => worktreeNew(h.env(), { branch: "a" })).toThrow(/目标已存在/);
    expect(() => worktreeNew(h.env(), { branch: "c", isolate: ["nope"] })).toThrow(/未知共享项/);
    expect(() => worktreeNew(h.env(), { branch: "-x" })).toThrow(/非法分支名/);
    expect(() => worktreeNew(h.env(), { branch: "c", from: "--help" })).toThrow(/非法起点/);
  });

  it("隔离项留空目录不挂软链；主仓库缺的共享项跳过并说明", () => {
    const h = harness();
    rmSync(join(h.main, ".build-number"));
    const { root } = worktreeNew(h.env(), { branch: "iso", isolate: ["research/"] });
    expect(lstatSync(join(root, "research")).isDirectory()).toBe(true);
    expect(existsSync(join(root, "research/doc.md"))).toBe(false);
    expect(existsSync(join(root, ".build-number"))).toBe(false);
    expect(h.logs.join("\n")).toMatch(/主仓库没有 \.build-number/);
  });

  it("postCreate 失败整体回滚：目录与新建分支都不留", () => {
    const h = harness({}, (line) => line === "setup");
    expect(() => worktreeNew(h.env(), { branch: "broken" })).toThrow(/setup 失败/);
    expect(existsSync(join(h.wtDir, "broken"))).toBe(false);
    expect(git(h.main, "branch", "--list", "broken")).toBe("");
  });

  it("启用 syncDeps 时在 postCreate 之前内置同步依赖，失败同样回滚", () => {
    const events: string[] = [];
    const h = harness({ syncDeps: { pm: "npm", dir: "apps/web" }, postCreate: [["setup"]] });
    const envWithSync: WorktreeEnv = {
      ...h.env(),
      run: (cmd, args, at) => {
        events.push(`run:${[cmd, ...args].join(" ")}@${at}`);
        h.runs.push({ line: [cmd, ...args].join(" "), cwd: at });
      },
      syncDeps: (opts) => {
        events.push(`sync:${opts.mode}:${opts.pm}:${opts.dir}@${opts.cwd}`);
        return { action: "cloned", pm: "npm", targetDir: opts.cwd };
      },
    };
    const { root } = worktreeNew(envWithSync, { branch: "sync-ok" });
    expect(events).toEqual([`sync:post-create:npm:apps/web@${root}`, `run:setup@${root}`]);

    const failingEnv: WorktreeEnv = {
      ...h.env(),
      syncDeps: () => {
        throw new Error("clone failed");
      },
    };
    expect(() => worktreeNew(failingEnv, { branch: "sync-fail" })).toThrow(/clone failed/);
    expect(existsSync(join(h.wtDir, "sync-fail"))).toBe(false);
    expect(git(h.main, "branch", "--list", "sync-fail")).toBe("");

    // syncDeps 未显式指定 dir 且 appRoot 为子目录时透传 fallbackDir 供 monorepo 自动探测根锁文件
    let capturedFallback: string | undefined;
    const hMono = harness({ appRoot: "apps/web", syncDeps: {} });
    const monoEnv: WorktreeEnv = {
      ...hMono.env(),
      syncDeps: (opts) => {
        capturedFallback = opts.fallbackDir;
        return { action: "cloned", pm: "pnpm", targetDir: opts.cwd };
      },
    };
    worktreeNew(monoEnv, { branch: "sync-mono" });
    expect(capturedFallback).toBe("apps/web");
  });

  it("共享项被 git 跟踪（工作树里已检出）时报错回滚，不覆盖", () => {
    const h = harness({ share: ["a.txt"] });
    writeFileSync(join(h.main, "a.txt"), "a\n");
    expect(() => worktreeNew(h.env(), { branch: "dup" })).toThrow(/必须不入 git/);
    expect(existsSync(join(h.wtDir, "dup"))).toBe(false);
  });

  it("相对 core.hooksPath 指向的钩子目录没入库：新树里没有钩子，建树时警告", () => {
    const h = harness();
    git(h.main, "config", "core.hooksPath", ".githooks");
    mkdirSync(join(h.main, ".githooks"));
    writeFileSync(join(h.main, ".githooks/pre-commit"), "#!/bin/sh\n");
    worktreeNew(h.env(), { branch: "nohooks" });
    expect(h.logs.join("\n")).toMatch(/工作树里没有 \.githooks/);

    git(h.main, "add", ".githooks");
    git(h.main, "commit", "-q", "--no-verify", "-m", "hooks");
    h.logs.length = 0;
    worktreeNew(h.env(), { branch: "withhooks" });
    expect(h.logs.join("\n")).not.toMatch(/工作树里没有/);
  });

  it("相对 core.hooksPath 由 postCreate 生成（如 husky 的 .husky/_）：建树完成时不误报，未生成仍报警", () => {
    const h = harness({ postCreate: [["husky"]] });
    git(h.main, "config", "core.hooksPath", ".husky/_");
    const envWithHusky: WorktreeEnv = {
      ...h.env(),
      run: (cmd, args, at) => {
        if (cmd === "husky") {
          mkdirSync(join(at, ".husky/_"), { recursive: true });
          writeFileSync(join(at, ".husky/_/pre-commit"), "#!/bin/sh\n");
        }
        h.runs.push({ line: [cmd, ...args].join(" "), cwd: at });
      },
    };
    worktreeNew(envWithHusky, { branch: "husky-ok" });
    expect(h.logs.join("\n")).not.toMatch(/工作树里没有/);

    h.logs.length = 0;
    worktreeNew(h.env(), { branch: "husky-missing" });
    expect(h.logs.join("\n")).toMatch(/工作树里没有 \.husky\/_/);
  });

  it("主仓库建过 CodeGraph 索引时在新树里重建；失败不阻断", () => {
    const h = harness({}, (line) => line.startsWith("codegraph"));
    mkdirSync(join(h.main, ".codegraph"));
    const { root } = worktreeNew(h.env(), { branch: "cg" });
    expect(h.runs.map((r) => r.line)).toEqual(["setup", "codegraph init -y"]);
    expect(existsSync(root)).toBe(true);
    expect(h.logs.join("\n")).toMatch(/CodeGraph 索引建失败/);
  });

  it("主仓库已有 codegraph.db 时只复制 db 文件并跑 codegraph sync -q，跳过 daemon 瞬态文件", () => {
    const h = harness();
    mkdirSync(join(h.main, ".codegraph"));
    writeFileSync(join(h.main, ".codegraph/codegraph.db"), "sqlite-db\n");
    writeFileSync(join(h.main, ".codegraph/daemon.pid"), "12345\n");
    writeFileSync(join(h.main, ".codegraph/daemon.log"), "log\n");

    const { root } = worktreeNew(h.env(), { branch: "cg-reuse" });
    expect(h.runs.map((r) => r.line)).toEqual(["setup", "codegraph sync -q"]);
    expect(readFileSync(join(root, ".codegraph/codegraph.db"), "utf8")).toBe("sqlite-db\n");
    expect(existsSync(join(root, ".codegraph/daemon.pid"))).toBe(false);
    expect(existsSync(join(root, ".codegraph/daemon.log"))).toBe(false);
  });

  it("复用 codegraph.db 后 sync 失败时清理残留 db 并自动回落 codegraph init -y", () => {
    const h = harness({}, (line) => line === "codegraph sync -q");
    mkdirSync(join(h.main, ".codegraph"));
    writeFileSync(join(h.main, ".codegraph/codegraph.db"), "corrupt\n");

    const { root } = worktreeNew(h.env(), { branch: "cg-fallback" });
    expect(h.runs.map((r) => r.line)).toEqual(["setup", "codegraph sync -q", "codegraph init -y"]);
    expect(existsSync(join(root, ".codegraph/codegraph.db"))).toBe(false);
    expect(h.logs.join("\n")).toMatch(/回落全量重建/);
  });
});

describe("worktree isolate", () => {
  it("把共享软链换成主仓库内容的本地副本；--empty 留空；主仓库原件不动", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "iso" });
    worktreeIsolate(h.env(root), ["research"], false);
    expect(lstatSync(join(root, "research")).isSymbolicLink()).toBe(false);
    writeFileSync(join(root, "research/doc.md"), "本树改的\n");
    expect(readFileSync(join(h.main, "research/doc.md"), "utf8")).toBe("档案\n");

    const other = worktreeNew(h.env(), { branch: "iso2" }).root;
    worktreeIsolate(h.env(other), ["research"], true);
    expect(existsSync(join(other, "research/doc.md"))).toBe(false);
  });

  it("在主仓库执行、隔离文件型共享项、未知项一律拒绝", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "iso" });
    expect(() => worktreeIsolate(h.env(), ["research"], false)).toThrow(/只能在工作树/);
    expect(() => worktreeIsolate(h.env(root), [".build-number"], false)).toThrow(/无法隔离/);
    expect(() => worktreeIsolate(h.env(root), ["x"], false)).toThrow(/未知共享项：x；共享项有 \.build-number,research/);
  });
});

describe("worktree isolate 的防线", () => {
  it("在 share 里但不在 isolatable 的项（只读原料、档案）拒绝隔离，建树 --isolate 同样拒绝", () => {
    const h = harness({ isolatable: [".build-number"] });
    const { root } = worktreeNew(h.env(), { branch: "ro" });
    expect(() => worktreeIsolate(h.env(root), ["research"], false)).toThrow(/research 不可隔离.*worktree\.isolatable/);
    expect(lstatSync(join(root, "research")).isSymbolicLink()).toBe(true);
    expect(() => worktreeNew(h.env(), { branch: "ro2", isolate: ["research"] })).toThrow(/research 不可隔离/);
    expect(existsSync(join(h.wtDir, "ro2"))).toBe(false);
  });

  it("源目录里有任何软链（仓外、断链、仓内）都拒绝复制并列出路径：复制只展开顶层，内部软链会原样指回去", () => {
    const h = harness();
    const outside = join(h.base, "outside");
    mkdirSync(outside);
    writeFileSync(join(outside, "big.bin"), "外部内容\n");
    mkdirSync(join(h.main, "temp"));
    symlinkSync(outside, join(h.main, "research/ext"));
    symlinkSync(join(h.base, "gone"), join(h.main, "research/dangling"));
    mkdirSync(join(h.main, "research/sub"));
    symlinkSync(join(h.main, "temp"), join(h.main, "research/sub/inside"));
    symlinkSync("loop-b", join(h.main, "research/loop-a"));
    symlinkSync("loop-a", join(h.main, "research/loop-b"));
    const { root } = worktreeNew(h.env(), { branch: "ext" });
    let message = "";
    try {
      worktreeIsolate(h.env(root), ["research"], false);
    } catch (error) {
      message = String(error);
    }
    for (const p of ["research/ext", "research/dangling", "research/sub/inside", "research/loop-a", "research/loop-b"]) {
      expect(message).toContain(p);
    }
    expect(lstatSync(join(root, "research")).isSymbolicLink()).toBe(true);
    expect(readdirSync(root).filter((n) => n.startsWith(".isolate-"))).toEqual([]);
    worktreeIsolate(h.env(root), ["research"], true);
    expect(readdirSync(join(root, "research"))).toEqual([]);
  });

  it("源目录没有软链时复制出的是真文件，本树写入不影响主仓库", () => {
    const h = harness();
    mkdirSync(join(h.main, "research/sub"));
    writeFileSync(join(h.main, "research/sub/x.txt"), "主仓\n");
    const { root } = worktreeNew(h.env(), { branch: "in" });
    worktreeIsolate(h.env(root), ["research"], false);
    expect(lstatSync(join(root, "research/sub")).isSymbolicLink()).toBe(false);
    writeFileSync(join(root, "research/sub/x.txt"), "本树\n");
    expect(readFileSync(join(h.main, "research/sub/x.txt"), "utf8")).toBe("主仓\n");
  });
});

describe("worktree merge", () => {
  it("快进合入（分支名或目录名都收），不造合并节点，主仓库跑 postMerge", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "feat/x" });
    commitIn(root, "b1");
    expect(worktreeMerge(h.env(), "feat-x")).toBe("ff");
    expect(git(h.main, "rev-parse", "main")).toBe(git(h.main, "rev-parse", "feat/x"));
    expect(git(h.main, "rev-list", "--merges", "main")).toBe("");
    expect(h.runs.at(-1)).toEqual({ line: "verify", cwd: h.main });
    expect(h.logs.some((l) => l.includes("pnpm worktree:rm feat-x"))).toBe(true);
    expect(worktreeMerge(h.env(), "feat/x")).toBe("up-to-date");
  });

  it("目标工作树有未提交改动时默认拒绝合入，加 allowDirtyWorktree 放行", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "feat/dirty-wt" });
    commitIn(root, "c1");
    writeFileSync(join(root, "forgotten.txt"), "uncommitted\n");
    expect(() => worktreeMerge(h.env(), "feat/dirty-wt")).toThrow(/目标工作树.*未提交改动/);
    expect(() => worktreeMerge(h.env(), "feat/dirty-wt")).toThrow(/forgotten\.txt/);
    expect(worktreeMerge(h.env(), "feat/dirty-wt", { allowDirtyWorktree: true })).toBe("ff");
  });

  it("合入改了 postMerge：快进后按合入后的配置执行新命令", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "cfg" });
    writeFileSync(join(root, "nexus.config.json"), JSON.stringify({ worktree: { postMerge: [["verify-new"]] } }));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "改合入后命令");
    worktreeMerge(h.env(), "cfg");
    expect(h.runs.at(-1)).toEqual({ line: "verify-new", cwd: h.main });
    expect(h.runs.map((r) => r.line)).not.toContain("verify");
  });

  it("合入后按新配置启用 syncDeps：先同步依赖再跑 postMerge，同步失败保留合入并跳过后续验证", () => {
    const events: string[] = [];
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "sync-merge" });
    writeFileSync(join(root, "nexus.config.json"), JSON.stringify({ worktree: { syncDeps: { pm: "npm" }, postMerge: [["verify-new"]] } }));
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "启用合入后同步依赖");
    const envWithSync: WorktreeEnv = {
      ...h.env(),
      run: (cmd, args, at) => {
        events.push(`run:${[cmd, ...args].join(" ")}@${at}`);
        h.runs.push({ line: [cmd, ...args].join(" "), cwd: at });
      },
      syncDeps: (opts) => {
        events.push(`sync:${opts.mode}:${opts.pm ?? "auto"}@${opts.cwd}`);
        return { action: "skipped", pm: "npm", targetDir: opts.cwd };
      },
    };
    worktreeMerge(envWithSync, "sync-merge");
    expect(events).toEqual([`sync:post-merge:npm@${h.main}`, `run:verify-new@${h.main}`]);

    const { root: failRoot } = worktreeNew(h.env(), { branch: "sync-merge-fail" });
    commitIn(failRoot, "dep-change");
    const failEnv: WorktreeEnv = {
      ...h.env(),
      syncDeps: () => {
        throw new Error("lock mismatch");
      },
    };
    h.runs.length = 0;
    expect(() => worktreeMerge(failEnv, "sync-merge-fail")).toThrow(/已合入 main.*依赖同步失败：lock mismatch.*package\.json 与锁文件/s);
    expect(h.runs).toEqual([]);
    expect(git(h.main, "rev-parse", "main")).toBe(git(h.main, "rev-parse", "sync-merge-fail"));

    // 合入前开启 syncDeps、合入的新配置关闭时应跳过同步
    const hOff = harness({ syncDeps: { pm: "npm" } });
    let syncCalls = 0;
    const offEnv: WorktreeEnv = {
      ...hOff.env(),
      syncDeps: () => {
        syncCalls += 1;
        return { action: "skipped", pm: "npm", targetDir: hOff.main };
      },
    };
    const { root: offRoot } = worktreeNew(offEnv, { branch: "sync-merge-off" });
    expect(syncCalls).toBe(1);
    syncCalls = 0;
    writeFileSync(join(offRoot, "nexus.config.json"), JSON.stringify({ worktree: { syncDeps: false, postMerge: [["verify-off"]] } }));
    git(offRoot, "add", "-A");
    git(offRoot, "commit", "-q", "-m", "关闭合入后同步依赖");
    worktreeMerge(offEnv, "sync-merge-off");
    expect(syncCalls).toBe(0);
    expect(hOff.runs.at(-1)).toEqual({ line: "verify-off", cwd: hOff.main });
  });

  it("合入后重读配置失败：报已合入且读配置失败，不回退旧命令", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "badcfg" });
    writeFileSync(join(root, "nexus.config.json"), "{坏的 JSON");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "坏配置");
    expect(() => worktreeMerge(h.env(), "badcfg")).toThrow(/已合入 main.*重新读取.*nexus\.config/s);
    expect(h.runs.map((r) => r.line)).not.toContain("verify");
  });

  it("分叉拒绝：主干不动、主仓库干净，提示回工作树变基", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    commitIn(h.main, "m1");
    const before = git(h.main, "rev-parse", "main");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/git rebase main/);
    expect(git(h.main, "rev-parse", "main")).toBe(before);
    expect(git(h.main, "status", "--porcelain")).toBe("");
  });

  it("主仓库不在主干、工作区不干净、分支不存在、合主干自己：拒绝", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    expect(() => worktreeMerge(h.env(), "nope")).toThrow(/分支不存在/);
    expect(() => worktreeMerge(h.env(), "main")).toThrow(/没有事可做/);
    expect(() => worktreeMerge(h.env(), "--force")).toThrow(/非法分支名/);
    writeFileSync(join(h.main, "a.txt"), "dirty\n");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/不干净/);
    git(h.main, "checkout", "-q", "--", "a.txt");
    git(h.main, "switch", "-qc", "other");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/先切回 main/);
  });

  it("快进被 reference-transaction 钩子拒绝：主干不动，合入残留自动还原", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    writeFileSync(
      join(h.hooks, "reference-transaction"),
      '#!/bin/sh\n[ "$1" = "prepared" ] || exit 0\nwhile read -r _o _n ref; do [ "$ref" = "refs/heads/main" ] && { echo 锁定 >&2; exit 1; }; done\nexit 0\n',
    );
    chmodSync(join(h.hooks, "reference-transaction"), 0o755);
    const before = git(h.main, "rev-parse", "main");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/残留已还原/);
    expect(git(h.main, "rev-parse", "main")).toBe(before);
    expect(git(h.main, "status", "--porcelain")).toBe("");
  });

  it("合入后安装依赖失败：报错点明多半是 package.json 与锁文件没一起提交，后面的验证不再跑", () => {
    const h = harness({ postMerge: [["pnpm", "install", "--frozen-lockfile"], ["verify"]] }, (line) => line.startsWith("pnpm install"));
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/package\.json 与锁文件/);
    expect(h.runs.map((r) => r.line)).not.toContain("verify");
  });

  it("postMerge 失败：合入保留，非零报错写明已合入未通过验证", () => {
    const h = harness({}, (line) => line === "verify");
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/已合入 main，但主仓库 verify 失败/);
    expect(git(h.main, "rev-parse", "main")).toBe(git(h.main, "rev-parse", "side"));
  });

  it("另一个合入持锁时 Fail-Fast 拒绝；持锁进程已死的残锁自动清掉；合入后锁释放", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    commitIn(root, "b1");
    const lock = join(h.main, ".git/nexus-merge.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), String(process.pid));
    writeFileSync(join(lock, "branch"), "feat/other");
    expect(() => worktreeMerge(h.env(), "side")).toThrow(/分支 feat\/other 正在合入 main/);
    writeFileSync(join(lock, "pid"), "999999");
    expect(worktreeMerge(h.env(), "side")).toBe("ff");
    expect(existsSync(lock)).toBe(false);
  });
});

describe("removeStaleLock", () => {
  it("搬走的正是判定时那把残锁才删；判定后锁已被别人换成新的，原样放回不删", () => {
    const h = harness();
    const lock = join(h.main, ".git/nexus-merge.lock");
    mkdirSync(lock);
    writeFileSync(join(lock, "pid"), "999999");
    const seen = { mtimeMs: statSync(lock).mtimeMs, pid: "999999" };
    // 判定之后别人清掉了旧锁并建了自己的新锁（pid 不同）
    writeFileSync(join(lock, "pid"), "12345");
    expect(removeStaleLock(lock, seen)).toBe(false);
    expect(readFileSync(join(lock, "pid"), "utf8")).toBe("12345");
    expect(readdirSync(join(h.main, ".git")).filter((n) => n.includes(".stale-"))).toEqual([]);

    const fresh = { mtimeMs: statSync(lock).mtimeMs, pid: "12345" };
    expect(removeStaleLock(lock, fresh)).toBe(true);
    expect(existsSync(lock)).toBe(false);
    expect(removeStaleLock(lock, fresh)).toBe(false);
  });
});

describe("worktree rm", () => {
  it("先停 pm2 应用与工作目录在树内的监听进程，再删目录；软链与依赖不拦；分支保留", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    mkdirSync(join(root, "node_modules/x"), { recursive: true });
    h.procs.listen.set(500, [4183]);
    h.procs.cwds.set(500, join(root, "sub"));
    h.procs.listen.set(501, [4173]);
    h.procs.cwds.set(501, h.main);
    h.procs.pm2.set("side-preview", root);
    worktreeRemove(h.env(), "side", { force: false });
    expect(h.procs.pm2Deleted).toEqual(["side-preview"]);
    expect(h.procs.stopped).toEqual([500]);
    expect(existsSync(root)).toBe(false);
    expect(existsSync(join(h.main, "research/doc.md"))).toBe(true);
    expect(git(h.main, "branch", "--list", "side")).not.toBe("");
  });

  it("未提交改动或不可再生的被忽略文件拒绝回收，--force 放行", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    mkdirSync(join(root, "temp"));
    writeFileSync(join(root, "temp/notes.md"), "手写\n");
    expect(() => worktreeRemove(h.env(), root, { force: false })).toThrow(/temp\//);
    expect(existsSync(root)).toBe(true);
    worktreeRemove(h.env(), root, { force: true });
    expect(existsSync(root)).toBe(false);
  });

  it("isolate 出的本地目录是真文件，回收时拦下（可能有本树手写内容）；登记进 disposable 才放行", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    worktreeIsolate(h.env(root), ["research"], true);
    writeFileSync(join(root, "research/本树手写.md"), "x\n");
    expect(() => worktreeRemove(h.env(), "side", { force: false })).toThrow(/research/);
    expect(existsSync(join(root, "research/本树手写.md"))).toBe(true);

    const h2 = harness({ disposable: ["research"] });
    const r2 = worktreeNew(h2.env(), { branch: "side" }).root;
    worktreeIsolate(h2.env(r2), ["research"], false);
    worktreeRemove(h2.env(), "side", { force: false });
    expect(existsSync(r2)).toBe(false);
  });

  it("Flutter 布局：.dart_tool 内置放行，深层 build 与 local.properties 经 disposable 规则放行，手写文件照拦", () => {
    const h = harness({ disposable: ["**/build/", "talkline/**/local.properties"] });
    const { root } = worktreeNew(h.env(), { branch: "side" });
    // Flutter 项目的标准忽略项经 info/exclude 注入（worktree 共享主仓库的 gitdir）
    appendFileSync(join(h.main, ".git/info/exclude"), ".dart_tool/\nbuild/\nlocal.properties\n");
    mkdirSync(join(root, "client/plugins/live_caption/.dart_tool"), { recursive: true });
    mkdirSync(join(root, "client/plugins/live_caption/build"), { recursive: true });
    mkdirSync(join(root, "talkline/android"), { recursive: true });
    // android 目录里有已跟踪文件，git 才不把整棵 talkline/ 坍缩成一条未跟踪行，ignored 项逐行可见
    writeFileSync(join(root, "talkline/android/build.gradle"), "android {\n}\n");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "flutter layout");
    writeFileSync(join(root, "talkline/android/local.properties"), "sdk.dir=/Android/sdk\nflutter.sdk=/Flutter\n");
    writeFileSync(join(root, "talkline/android/手写笔记.md"), "留\n");
    expect(() => worktreeRemove(h.env(), "side", { force: false })).toThrow(/手写笔记/);
    expect(existsSync(root)).toBe(true);
    worktreeRemove(h.env(), "side", { force: true });
    expect(existsSync(root)).toBe(false);
  });

  it("拒绝清单里第一行是未暂存修改时路径完整（porcelain 行首空格不被吃掉）", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    writeFileSync(join(root, "a.txt"), "changed\n");
    expect(() => worktreeRemove(h.env(), "side", { force: false })).toThrow(/\n {4}a\.txt/);
  });

  it("调用方站在待删工作树里（树根或子目录，按名或按路径）拒绝回收，什么都不动；站在别处照常回收", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    const other = worktreeNew(h.env(), { branch: "other" }).root;
    mkdirSync(join(root, "deep/er"), { recursive: true });
    h.procs.listen.set(500, [4183]);
    h.procs.cwds.set(500, root);
    for (const [cwd, arg] of [
      [root, "side"],
      [join(root, "deep/er"), "side"],
      [join(root, "deep"), root],
    ] as const) {
      expect(() => worktreeRemove(h.env(cwd), arg, { force: true })).toThrow(/当前目录在这个工作树里.*cd /s);
    }
    expect(existsSync(root)).toBe(true);
    expect(h.procs.stopped).toEqual([]);
    worktreeRemove(h.env(other), "side", { force: true });
    expect(existsSync(root)).toBe(false);
  });

  it("当前目录恰有同名目录时，rm 仍按工作树名找到目标", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    const cwd = process.cwd();
    const decoy = join(h.base, "decoy");
    mkdirSync(join(decoy, "side"), { recursive: true });
    process.chdir(decoy);
    try {
      worktreeRemove(h.env(), "side", { force: false });
    } finally {
      process.chdir(cwd);
    }
    expect(existsSync(root)).toBe(false);
  });

  it("主仓库、锁定的工作树、非工作树路径拒绝", () => {
    const h = harness();
    const { root } = worktreeNew(h.env(), { branch: "side" });
    expect(() => worktreeRemove(h.env(), h.main, { force: false })).toThrow(/不能回收主仓库/);
    expect(() => worktreeRemove(h.env(), "nope", { force: false })).toThrow(/不是本仓库的工作树/);
    git(h.main, "worktree", "lock", root);
    expect(() => worktreeRemove(h.env(), "side", { force: false })).toThrow(/已锁定/);
  });
});

describe("worktree ls", () => {
  it("列出主仓库与各工作树的端口、服务、领先提交数与干净度", () => {
    const h = harness();
    const a = worktreeNew(h.env(), { branch: "a" }).root;
    commitIn(a, "a1");
    writeFileSync(join(a, "wip.txt"), "x\n");
    h.procs.listen.set(9, [4183]);
    const lines = worktreeList(h.env());
    expect(lines[0]).toContain("主仓库（预览端口 4173）");
    expect(lines[1]).toMatch(/\[a\].*端口 4183（服务在跑）.*领先 main 1 个提交.*1 处未提交/);
  });
});

describe("Claude Code 钩子", () => {
  it("hook-create 以发起会话的 HEAD 为起点建 worktree-<名> 分支；同名复用；非法名拒绝", () => {
    const h = harness();
    const parent = worktreeNew(h.env(), { branch: "feat" }).root;
    commitIn(parent, "f1");
    const root = hookCreate(h.env(), { name: "agent-1", cwd: parent });
    expect(root).toBe(join(h.wtDir, "agent-1"));
    expect(git(root, "branch", "--show-current")).toBe("worktree-agent-1");
    expect(git(root, "rev-parse", "HEAD")).toBe(git(parent, "rev-parse", "HEAD"));
    expect(hookCreate(h.env(), { name: "agent-1" })).toBe(root);
    expect(() => hookCreate(h.env(), { name: "feat" })).toThrow(/已被 feat 占用/);
    expect(() => hookCreate(h.env(), { name: "../x" })).toThrow(/非法工作树名/);
    expect(() => hookCreate(h.env(), null)).toThrow(/非法工作树名/);
  });

  it("hook-remove 回收并删除已合入主干的 worktree-* 分支，未合入的保留", () => {
    const h = harness();
    const merged = hookCreate(h.env(), { name: "done" });
    hookRemove(h.env(), { worktree_path: merged });
    expect(git(h.main, "branch", "--list", "worktree-done")).toBe("");

    // 不在工作树目录下的 worktree-* 工作树（用户手建）：回收但不删分支
    const manual = join(h.base, "manual");
    git(h.main, "worktree", "add", "-q", manual, "-b", "worktree-manual");
    hookRemove(h.env(), { worktree_path: manual });
    expect(git(h.main, "branch", "--list", "worktree-manual")).not.toBe("");

    const open = hookCreate(h.env(), { name: "open" });
    commitIn(open, "o1");
    hookRemove(h.env(), { worktree_path: open });
    expect(git(h.main, "branch", "--list", "worktree-open")).not.toBe("");
    expect(() => hookRemove(h.env(), {})).toThrow(/worktree_path/);
  });
});
