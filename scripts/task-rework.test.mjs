import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cli,
  commitAll,
  configure,
  delivered,
  editTask,
  executor,
  executorConfig,
  git,
  ready,
  repo,
  review,
  reworkMessage,
  roots,
  run,
  success,
  taskPath,
} from "./task-test-helpers.mjs";

test("子命令拒绝不适用参数，不能静默忽略", () => {
  const root = repo();
  ready(root);
  for (const args of [
    ["status", "--detach"],
    ["new", "other", "--title", "x", "--short"],
    ["dispatch", "cancel-buy", "--short"],
    ["resume", "cancel-buy", "--dry-run"],
  ]) {
    const r = run(root, ...args);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /不支持参数/);
  }
});

test("白名单外改动进入复跑清单，代码和提交保持原样", () => {
  const root = repo(),
    wt = delivered(root);
  writeFileSync(join(wt, "outside.txt"), "one");
  commitAll(wt, "outside");
  const head = git(wt, "rev-parse", "HEAD");
  assert.ok(success(run(root, "verify", "cancel-buy")).changed.includes("outside.txt"));
  assert.equal(git(wt, "rev-parse", "HEAD"), head);
  assert.equal(readFileSync(join(wt, "outside.txt"), "utf8"), "one");
});

test("rework 拒绝索引隐藏的未提交任务内容，不把用户半成品纳入返工提交", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const root = repo(),
      wt = delivered(root),
      head = git(wt, "rev-parse", "HEAD");
    git(wt, "update-index", flag, "tasks/cancel-buy.md");
    writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8") + "\n用户未提交备注\n");
    const r = run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /索引.*忽略/);
    assert.equal(git(wt, "rev-parse", "HEAD"), head);
    assert.match(readFileSync(taskPath(wt), "utf8"), /用户未提交备注/);
  }
});

test("verify 前置检查失败时短状态显示失败，不能把无提交的失败材料当过期", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  writeFileSync(join(wt, "uncommitted.txt"), "user changes");
  assert.equal(run(root, "verify", "cancel-buy").status, 1);
  const result = run(root, "status", "cancel-buy", "--short");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /验证=失败/);
});

test("任务树缺失时短状态注明调用树记录，验证不能冒充可对账状态", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  git(root, "worktree", "remove", wt);
  const result = run(root, "status", "cancel-buy", "--short");
  assert.equal(result.status, 0);
  assert.match(result.stdout, /调用树记录/);
  assert.match(result.stdout, /树缺失/);
  assert.match(result.stdout, /验证=无法对账/);
});

test("无 task 配置时普通命令仍能运行，task 报接入提示", () => {
  const root = repo();
  writeFileSync(join(root, "nexus.config.json"), "{}");
  const wt = spawnSync(process.execPath, [cli, "worktree", "ls"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(wt.status, 0, wt.stderr);
  assert.match(run(root, "new", "sample", "--title", "示例").stderr, /缺少 task 段/);
});

test("任务树支持仓库同级目录，宿主共享项和安装钩子不进入任务树", () => {
  const root = repo();
  configure(root, (cfg) => {
    cfg.worktreeDir = null;
  });
  const file = join(root, "nexus.config.json"),
    cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.worktree.share = ["shared"];
  cfg.worktree.postCreate = [[process.execPath, "-e", "require('fs').writeFileSync('unexpected-install','bad')"]];
  writeFileSync(file, JSON.stringify(cfg));
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared/input"), "original");
  writeFileSync(join(root, ".gitignore"), ".worktrees\nresearch/local\nshared\n");
  ready(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.doesNotMatch(preview.prompt, /pnpm task/);
  const wt = success(run(root, "start", "cancel-buy", "--owner", "worker")).worktree;
  roots.push(dirname(wt));
  assert.equal(dirname(wt), root + "-worktrees");
  assert.equal(existsSync(join(wt, "shared")), false);
  assert.equal(existsSync(join(wt, "unexpected-install")), false);
  assert.equal(success(run(wt, "status", "cancel-buy")).tasks[0].status, "执行中");
  assert.equal(success(run(wt, "start", "cancel-buy", "--owner", "worker")).restored, true);
});

test("已验收任务保留正式依据，后续失败复跑和回收不冒充验收被撤销", () => {
  const root = repo(),
    wt = delivered(root),
    head = git(wt, "rev-parse", "HEAD");
  success(run(root, "verify", "cancel-buy"));
  const accepted = success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
  assert.notEqual(run(root, "verify", "cancel-buy").status, 0);
  let row = success(run(root, "status", "cancel-buy")).tasks[0];
  assert.equal(row.verification.passed, false);
  assert.equal(row.acceptance.verifiedCommit, head);
  assert.equal(row.acceptance.matchesHead, true);
  git(root, "merge", "--ff-only", "task/cancel-buy");
  git(root, "worktree", "remove", wt);
  row = success(run(root, "status", "cancel-buy")).tasks[0];
  assert.equal(row.acceptance.integrated, true);
  assert.equal(row.acceptance.matchesHead, false);
  assert.equal(row.acceptance.acceptanceCommit, accepted.acceptanceCommit);
  assert.match(run(root, "status", "cancel-buy", "--short").stdout, /验收=已集成（历史）/);
  writeFileSync(accepted.receipt, readFileSync(accepted.receipt, "utf8") + " ");
  assert.match(run(root, "status", "cancel-buy", "--short").stdout, /验收=材料错误/);
});

test("旧快照版本拒绝继续运行，原定义材料保持原字节", () => {
  const root = repo();
  ready(root);
  success(run(root, "start", "cancel-buy", "--owner", "worker"));
  const file = join(root, "research/local/task-control/cancel-buy/definition.json"),
    value = JSON.parse(readFileSync(file, "utf8"));
  value.version = 1;
  const bytes = JSON.stringify(value);
  writeFileSync(file, bytes);
  assert.match(run(root, "resume", "cancel-buy").stderr, /快照版本不支持/);
  assert.equal(readFileSync(file, "utf8"), bytes);
});

test("正式验收材料损坏后依赖拒绝派发，旧快照的已集成验收仍可作前置", () => {
  const root = repo(),
    wt = delivered(root),
    head = git(wt, "rev-parse", "HEAD");
  success(run(root, "verify", "cancel-buy"));
  const accepted = success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
  git(root, "merge", "--ff-only", "task/cancel-buy");
  git(root, "worktree", "remove", wt);
  const definition = join(root, "research/local/task-control/cancel-buy/definition.json"),
    v = JSON.parse(readFileSync(definition, "utf8"));
  v.version = 1;
  writeFileSync(definition, JSON.stringify(v));
  ready(root, "next-task");
  editTask(
    root,
    (s) => {
      s.dependencies = [{ id: "cancel-buy" }];
    },
    "next-task",
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "dependency on historical task");
  assert.equal(run(root, "dispatch", "next-task", "--dry-run").status, 0, "集成后的已验收前置不要求旧快照能运行");
  writeFileSync(accepted.receipt, readFileSync(accepted.receipt, "utf8") + " ");
  assert.match(run(root, "dispatch", "next-task", "--dry-run").stderr, /验收.*指纹变化/);
});

test("执行器成功交付后也回收忽略 TERM 的后代，返回后不存在活进程", async (t) => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const fake = join(root, "executor.mjs"),
    pidfile = join(root, "research/local/child.pid");
  mkdirSync(dirname(pidfile), { recursive: true });
  writeFileSync(
    fake,
    `import{spawn,spawnSync}from'node:child_process';import{writeFileSync}from'node:fs';const c=spawn(process.execPath,['-e','process.on("SIGTERM",()=>{});setInterval(()=>{},1000)'],{stdio:'ignore'});c.unref();writeFileSync(${JSON.stringify(pidfile)},String(c.pid));const r=spawnSync(process.execPath,[${JSON.stringify(executor)},...process.argv.slice(2)],{stdio:'inherit',env:process.env});process.exit(r.status);`,
  );
  configure(root, (c) => {
    c.executors.agy.command = [process.execPath, fake];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "executor with descendant");
  const r = run(root, "dispatch", "cancel-buy");
  const pid = Number(readFileSync(pidfile, "utf8"));
  t.after(() => {
    try {
      process.kill(pid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  });
  assert.equal(r.status, 0, r.stderr);
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
});
