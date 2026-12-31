/**
 * 工作树纯逻辑单测（取材自旧项目A的工作树单测）：端口分配、git/lsof 输出解析、
 * 回收残留分类、锁残留判定、并发合入提示。合入裁决用真 git 验收，见 worktree.test.ts。
 */
import type { Dirent } from "node:fs";
import { delimiter } from "node:path";
import { describe, expect, it } from "vitest";
import {
  branchOfWorktreeArg,
  buildChildEnv,
  buildChildPath,
  classifyLeftovers,
  compileDisposablePattern,
  dirOfSymlinksOnly,
  formatEnvWorktree,
  formatMergeConflictNotice,
  isInside,
  isLockStale,
  parseLsofCwd,
  parseLsofListen,
  parseWorktreeList,
  pickPort,
  resolvePortMap,
  worktreeDirName,
} from "./worktree-lib.ts";

describe("buildChildPath", () => {
  it("将入口脚本所在目录前置到 PATH、去重并兼容空 PATH / 无入口", () => {
    expect(buildChildPath(undefined, "/usr/bin")).toBe("/usr/bin");
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", undefined)).toBe("/repo/node_modules/.bin");
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", "")).toBe("/repo/node_modules/.bin");
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", "/usr/bin")).toBe(`/repo/node_modules/.bin${delimiter}/usr/bin`);
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", `/usr/bin${delimiter}/repo/node_modules/.bin`)).toBe(
      `/usr/bin${delimiter}/repo/node_modules/.bin`,
    );
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", `/usr/bin${delimiter}/repo/node_modules/.bin/`)).toBe(
      `/usr/bin${delimiter}/repo/node_modules/.bin/`,
    );
    expect(buildChildPath("/repo/node_modules/.bin/nexus-devflow", delimiter)).toBe("/repo/node_modules/.bin");
  });

  it("buildChildEnv 保留原 Path 大小写键名且不覆盖无关字段", () => {
    const winEnv = buildChildEnv("/repo/node_modules/.bin/nexus-devflow", { Path: "/usr/bin", HOME: "/h" });
    expect(winEnv.Path).toBe(`/repo/node_modules/.bin${delimiter}/usr/bin`);
    expect(winEnv.PATH).toBeUndefined();
    expect(winEnv.HOME).toBe("/h");
    const orig = { PATH: `/repo/node_modules/.bin${delimiter}/usr/bin` };
    expect(buildChildEnv("/repo/node_modules/.bin/nexus-devflow", orig)).toBe(orig);
    const mixed = buildChildEnv("/repo/node_modules/.bin/nexus-devflow", { Path: "/other", PATH: "/usr/bin" });
    expect(mixed.PATH).toBe(`/repo/node_modules/.bin${delimiter}/usr/bin`);
    expect(mixed.Path).toBe("/other");
  });
});

describe("branchOfWorktreeArg", () => {
  const list = parseWorktreeList(
    [
      "worktree /repo",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree /wt/struck-once",
      "HEAD bbb",
      "branch refs/heads/fix/struck-once",
      "",
      "worktree /wt/detached",
      "HEAD ccc",
      "detached",
      "",
    ].join("\n"),
  );

  it("目录名或绝对路径命中 → 完整分支名", () => {
    expect(branchOfWorktreeArg("struck-once", "/wt", list)).toBe("fix/struck-once");
    expect(branchOfWorktreeArg("/wt/struck-once", "/wt", list)).toBe("fix/struck-once");
  });

  it("没命中、主仓库、detached → null", () => {
    expect(branchOfWorktreeArg("nope", "/wt", list)).toBeNull();
    expect(branchOfWorktreeArg("/repo", "/wt", list)).toBeNull();
    expect(branchOfWorktreeArg("detached", "/wt", list)).toBeNull();
  });
});

describe("worktreeDirName", () => {
  it("slug 把 / 转为 -，basename 取末段", () => {
    expect(worktreeDirName("feat/auth")).toBe("feat-auth");
    expect(worktreeDirName("fix/auth", "slug")).toBe("fix-auth");
    expect(worktreeDirName("feat/ui/auth", "slug")).toBe("feat-ui-auth");
    expect(worktreeDirName("feat/auth", "basename")).toBe("auth");
  });
});

describe("pickPort", () => {
  it("从 base+step 起按 step 递增，不占主仓库的 base", () => {
    expect(pickPort(new Set(), 4173, 10)).toBe(4183);
    expect(pickPort(new Set(), 5000, 1)).toBe(5001);
  });

  it("删掉中间的工作树后再建，补回空位而不是按数量算", () => {
    expect(pickPort(new Set([4193]), 4173, 10)).toBe(4183);
    expect(pickPort(new Set([4183, 4193]), 4173, 10)).toBe(4203);
  });

  it("多端口偏移：任一伴生端口被占则跳过该槽位，且不超过 65535", () => {
    expect(pickPort(new Set([4184]), 4173, 10, [0, 1])).toBe(4193);
    expect(pickPort(new Set([4183, 4194]), 4173, 10, [0, 1])).toBe(4203);
    expect(resolvePortMap(4193, { SERVER_PORT: 0, VITE_PORT: 1 })).toEqual({ SERVER_PORT: 4193, VITE_PORT: 4194 });
    expect(formatEnvWorktree({ SERVER_PORT: 4193, VITE_PORT: 4194 })).toBe("SERVER_PORT=4193\nVITE_PORT=4194\n");
  });

  it("端口段耗尽时抛错而不是返回重复端口", () => {
    const all = new Set(Array.from({ length: 50 }, (_, i) => 4183 + 10 * i));
    expect(() => pickPort(all, 4173, 10)).toThrow(/端口/);
  });
});

describe("parseWorktreeList", () => {
  it("解析 porcelain 输出，区分主仓库、分支、锁定状态", () => {
    const out = [
      "worktree /repo",
      "HEAD aaa",
      "branch refs/heads/main",
      "",
      "worktree /wt/feat",
      "HEAD bbb",
      "branch refs/heads/feat/x",
      "locked claude agent",
      "",
      "worktree /wt/detached",
      "HEAD ccc",
      "detached",
      "",
    ].join("\n");
    expect(parseWorktreeList(out)).toEqual([
      { path: "/repo", branch: "main", locked: false, main: true },
      { path: "/wt/feat", branch: "feat/x", locked: true, main: false },
      { path: "/wt/detached", branch: null, locked: false, main: false },
    ]);
  });
});

describe("parseLsofListen / parseLsofCwd", () => {
  it("监听输出按 pid 聚合端口，IPv4/IPv6 重复只记一次，坏行跳过", () => {
    const out = ["p100", "n*:4183", "n[::1]:4183", "n*:abc", "p200", "n127.0.0.1:8888"].join("\n");
    expect(parseLsofListen(out)).toEqual(
      new Map([
        [100, [4183]],
        [200, [8888]],
      ]),
    );
  });

  it("cwd 输出得到 pid → 目录", () => {
    const out = ["p100", "fcwd", "n/wt/feat/apps/web", "p200", "fcwd", "n/repo"].join("\n");
    expect(parseLsofCwd(out)).toEqual(
      new Map([
        [100, "/wt/feat/apps/web"],
        [200, "/repo"],
      ]),
    );
  });
});

describe("isInside", () => {
  it("只认目录边界，不把同前缀的兄弟目录算进来", () => {
    expect(isInside("/wt/feat", "/wt/feat")).toBe(true);
    expect(isInside("/wt/feat/apps/web", "/wt/feat")).toBe(true);
    expect(isInside("/wt/feat-2/apps", "/wt/feat")).toBe(false);
  });
});

describe("compileDisposablePattern", () => {
  it("裸段名任意深度匹配文件与目录，尾 / 只匹配目录及其内容", () => {
    const dir = compileDisposablePattern(".dart_tool/");
    expect(dir.test("client/plugins/live_caption/.dart_tool/")).toBe(true);
    expect(dir.test(".dart_tool/")).toBe(true);
    expect(dir.test("client/plugins/live_caption/.dart_tool/kernel-cache")).toBe(true);
    expect(dir.test(".dart_tool")).toBe(false); // 尾 / 不匹配同名文件
    const bare = compileDisposablePattern("local.properties");
    expect(bare.test("talkline/android/local.properties")).toBe(true);
    expect(bare.test("local.properties")).toBe(true);
    expect(bare.test("talkline/android/local.properties.bak")).toBe(false);
  });

  it("含 / 即锚定仓库根；前导双星加斜杠解除锚定；前导 / 显式锚定", () => {
    const anchored = compileDisposablePattern("client/foo");
    expect(anchored.test("client/foo")).toBe(true);
    expect(anchored.test("client/foo/bar")).toBe(true);
    expect(anchored.test("deep/client/foo")).toBe(false);
    expect(compileDisposablePattern("**/build/").test("a/b/build/")).toBe(true);
    expect(compileDisposablePattern("**/build/").test("build/")).toBe(true);
    const slash = compileDisposablePattern("/temp/");
    expect(slash.test("temp/")).toBe(true);
    expect(slash.test("a/temp/")).toBe(false);
    expect(compileDisposablePattern("/abs").test("abs")).toBe(true);
    expect(compileDisposablePattern("/**/build/").test("x/build/")).toBe(true);
  });

  it("* 不跨段、? 单字符，与 gitignore 同义", () => {
    const star = compileDisposablePattern("a/*/c");
    expect(star.test("a/b/c")).toBe(true);
    expect(star.test("a/b/d/c")).toBe(false);
    expect(compileDisposablePattern("a?c/").test("abc/")).toBe(true);
    expect(compileDisposablePattern("a?c/").test("a/c/")).toBe(false);
  });

  it("** 中段匹配零或多层目录，尾 /** 匹配目录下全部", () => {
    const mid = compileDisposablePattern("talkline/**/local.properties");
    expect(mid.test("talkline/local.properties")).toBe(true);
    expect(mid.test("talkline/android/local.properties")).toBe(true);
    expect(mid.test("talkline/android/x86/local.properties")).toBe(true);
    const tail = compileDisposablePattern("temp/**");
    expect(tail.test("temp/")).toBe(true);
    expect(tail.test("temp/a/b.txt")).toBe(true);
    expect(tail.test("temp")).toBe(false);
  });

  it("*// 的段数语义与 git 一致：*/.dart_tool/ 只差一层", () => {
    const one = compileDisposablePattern("*/.dart_tool/");
    expect(one.test("a/.dart_tool/")).toBe(true);
    expect(one.test("a/b/.dart_tool/")).toBe(false);
  });

  it("字符组与转义按字面量生效，未闭合的 [ 按字面量", () => {
    const cls = compileDisposablePattern("[abc]x/");
    expect(cls.test("ax/")).toBe(true);
    expect(cls.test("dx/")).toBe(false);
    const neg = compileDisposablePattern("[!abc]x/");
    expect(neg.test("dx/")).toBe(true);
    expect(neg.test("ax/")).toBe(false);
    const esc = compileDisposablePattern("a\\*b");
    expect(esc.test("a*b")).toBe(true);
    expect(esc.test("aXb")).toBe(false);
    expect(compileDisposablePattern("a[b").test("a[b")).toBe(true);
  });

  it("非法规则报错：空串、取反、只有尾斜杠、全通配段、空路径段", () => {
    expect(() => compileDisposablePattern("")).toThrow(/空字符串/);
    expect(() => compileDisposablePattern("!temp/")).toThrow(/取反/);
    expect(() => compileDisposablePattern("**/")).toThrow(/放行任意路径/);
    expect(() => compileDisposablePattern("**")).toThrow(/放行任意路径/);
    expect(() => compileDisposablePattern("**/**")).toThrow(/放行任意路径/);
    expect(() => compileDisposablePattern("*")).toThrow(/放行任意路径/);
    expect(() => compileDisposablePattern("a//b")).toThrow(/空路径段/);
    expect(() => compileDisposablePattern("a/")).not.toThrow();
  });

  it("字符组拒斜杠与非法区间，错误带规则上下文", () => {
    expect(() => compileDisposablePattern("[a/b]x/")).toThrow(/worktree\.disposable.*字符组/);
    expect(() => compileDisposablePattern("[z-a]x/")).toThrow(/worktree\.disposable.*语法不合法/);
  });

  it("尾部空格按 git 规矩剥掉，转义的空格保留", () => {
    expect(compileDisposablePattern("temp/ ").test("temp/")).toBe(true);
    expect(compileDisposablePattern("temp ").test("temp")).toBe(true);
    expect(compileDisposablePattern("temp\\ ").test("temp ")).toBe(true);
  });

  it("正则元字符按字面量匹配", () => {
    const meta = compileDisposablePattern("foo(1)+/");
    expect(meta.test("foo(1)+/")).toBe(true);
    expect(meta.test("foo1/")).toBe(false);
  });
});

describe("classifyLeftovers", () => {
  const symlinks = new Set(["research/archive", "public/atlas"]);
  const isSymlink = (p: string): boolean => symlinks.has(p);

  it("未提交改动和未跟踪文件一律拦下", () => {
    const r = classifyLeftovers([" M src/a.ts", "?? src/new.ts"], isSymlink);
    expect(r.blocking).toEqual(["src/a.ts", "src/new.ts"]);
  });

  it("依赖、构建产物、缓存、CodeGraph 索引、软链都可再生，不拦", () => {
    const r = classifyLeftovers(
      [
        "!! node_modules/",
        "!! apps/web/node_modules/",
        "!! apps/web/dist/",
        "!! dist/",
        "!! coverage/",
        "!! packages/core/tsconfig.tsbuildinfo",
        "!! vite-debug.log",
        "!! .DS_Store",
        "!! .codegraph/codegraph.db",
        "!! research/archive",
        "!! public/atlas",
      ],
      isSymlink,
    );
    expect(r.blocking).toEqual([]);
    expect(r.disposable).toHaveLength(11);
  });

  it("宿主登记的可再生路径（共享项、额外产物目录）放行", () => {
    const r = classifyLeftovers(["!! .build-number", "!! public/sound/", "!! public/sound-extra/"], () => false, [
      ".build-number",
      "public/sound",
    ]);
    expect(r.disposable).toEqual([".build-number", "public/sound/"]);
    expect(r.blocking).toEqual(["public/sound-extra/"]);
  });

  it("Dart/Flutter 工具缓存 .dart_tool 任意深度内置放行", () => {
    const r = classifyLeftovers(
      ["!! client/plugins/live_caption/.dart_tool/", "!! .dart_tool/", "!! talkline/android/local.properties"],
      () => false,
    );
    expect(r.disposable).toEqual(["client/plugins/live_caption/.dart_tool/", ".dart_tool/"]);
    expect(r.blocking).toEqual(["talkline/android/local.properties"]);
  });

  it("disposable 规则放行深层的 Flutter 构建产物，没登记的照样拦", () => {
    const r = classifyLeftovers(
      [
        "!! client/plugins/live_caption/build/",
        "!! talkline/android/local.properties",
        "!! client/plugins/live_caption/.dart_tool/",
        "!! 手写笔记.md",
      ],
      () => false,
      ["**/build/", "talkline/**/local.properties"],
    );
    expect(r.disposable).toEqual([
      "client/plugins/live_caption/build/",
      "talkline/android/local.properties",
      "client/plugins/live_caption/.dart_tool/",
    ]);
    expect(r.blocking).toEqual(["手写笔记.md"]);
  });

  it("被忽略但不可再生的文件要拦：临时目录、本地配置、深层同名手工目录", () => {
    const r = classifyLeftovers(["!! temp/", "!! .env", "!! .claude/settings.local.json", "!! docs/设计/dist/"], isSymlink);
    expect(r.blocking).toEqual(["temp/", ".env", ".claude/settings.local.json", "docs/设计/dist/"]);
  });

  it("整目录只含软链的坍缩目录可随树删；带引号的路径去掉引号；过短行跳过", () => {
    const r = classifyLeftovers(["!! assets/", '?? "docs/\\346\\226\\260.md"', "!"], (p) => p === "assets/");
    expect(r.disposable).toEqual(["assets/"]);
    expect(r.blocking).toEqual(["docs/\\346\\226\\260.md"]);
  });
});

describe("dirOfSymlinksOnly", () => {
  type Entry = Pick<Dirent, "name" | "isSymbolicLink" | "isDirectory">;
  const fsOf =
    (tree: Record<string, Entry[]>) =>
    (dir: string): Entry[] => {
      const entries = tree[dir];
      if (entries === undefined) throw new Error(`ENOENT: ${dir}`);
      return entries;
    };
  const link = (name: string): Entry => ({ name, isSymbolicLink: () => true, isDirectory: () => false });
  const file = (name: string): Entry => ({ name, isSymbolicLink: () => false, isDirectory: () => false });
  const sub = (name: string): Entry => ({ name, isSymbolicLink: () => false, isDirectory: () => true });

  it("纯软链目录与空目录为真", () => {
    expect(dirOfSymlinksOnly("/wt/assets", fsOf({ "/wt/assets": [link("raw")] }))).toBe(true);
    expect(dirOfSymlinksOnly("/wt/assets", fsOf({ "/wt/assets": [] }))).toBe(true);
  });

  it("混进真文件、或真子目录里有真文件，为假", () => {
    expect(dirOfSymlinksOnly("/wt/assets", fsOf({ "/wt/assets": [link("raw"), file("手工.bin")] }))).toBe(false);
    const nested = fsOf({ "/wt/assets": [sub("real")], "/wt/assets/real": [file("x.bin")] });
    expect(dirOfSymlinksOnly("/wt/assets", nested)).toBe(false);
  });
});

describe("isLockStale", () => {
  const alive = (pid: number): boolean => pid === 100;

  it("pid 有效：持锁进程活着不算残留，已死算残留", () => {
    expect(isLockStale({ pidText: "100", ageMs: 60_000, alive })).toBe(false);
    expect(isLockStale({ pidText: "200\n", ageMs: 0, alive })).toBe(true);
  });

  it("没写 pid 或 pid 损坏：10 秒内视为正在写，之后算残留", () => {
    for (const pidText of [null, "", "abc", "-5", "1.5"]) {
      expect(isLockStale({ pidText, ageMs: 5_000, alive })).toBe(false);
      expect(isLockStale({ pidText, ageMs: 10_001, alive })).toBe(true);
    }
  });

  it("超过最大持锁时长（默认 20 分钟）即使进程活着也算残留", () => {
    expect(isLockStale({ pidText: "100", ageMs: 19 * 60_000, alive })).toBe(false);
    expect(isLockStale({ pidText: "100", ageMs: 20 * 60_000 + 1, alive })).toBe(true);
    expect(isLockStale({ pidText: "100", ageMs: 501, alive, maxAgeMs: 500 })).toBe(true);
  });
});

describe("formatMergeConflictNotice", () => {
  it("写明谁在合入、PID 与后续做法", () => {
    const msg = formatMergeConflictNotice({ branch: "feat/x", pid: "12345", base: "main" });
    expect(msg).toContain("分支 feat/x");
    expect(msg).toContain("PID 12345");
    expect(msg).toContain("git rebase main");
  });

  it("分支名或 PID 缺失时兜底，不输出 null", () => {
    const msg = formatMergeConflictNotice({ branch: null, pid: null, base: "main" });
    expect(msg).toContain("另一个分支");
    expect(msg).not.toContain("null");
  });
});
