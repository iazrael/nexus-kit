import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  asyncRun,
  cli,
  configure,
  delivered,
  executorConfig,
  finished,
  git,
  ready,
  repo,
  review,
  reworkMessage,
  run,
  success,
  taskPath,
  until,
} from "./task-test-helpers.mjs";

test("dispatch 默认等待最终交付，返回最终结果而不是 starting", () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const result = success(run(root, "dispatch", "cancel-buy"));
  assert.equal(result.state, "completed");
  assert.equal(result.taskStatus, "待验收");
  assert.equal(result.conversationId, "fixture-session");
  assert.equal(result.result.response, "delivered");
  assert.ok(result.endedAt);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("默认等待报告失败和受阻，resume 返回原会话最终结果", () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const invoke = (scenario, ...args) =>
    spawnSync(process.execPath, [cli, "task", ...args], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TASK_TEST_SCENARIO: scenario },
    });
  const failed = invoke("fail", "dispatch", "cancel-buy");
  assert.equal(failed.status, 1);
  assert.equal(JSON.parse(failed.stdout).state, "failed");
  const blocked = invoke("blocked", "resume", "cancel-buy", "--conversation", "fixture-session");
  assert.equal(blocked.status, 3);
  assert.equal(JSON.parse(blocked.stdout).taskStatus, "受阻");
  const resumed = success(invoke("complete", "resume", "cancel-buy"));
  assert.equal(resumed.state, "completed");
  assert.equal(resumed.result.response, "resumed");
});

test("INT 和 TERM 只取消等待，监督进程仍可完成交付", async () => {
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    const execution = asyncRun(root, "slow-delivery", "dispatch", "cancel-buy");
    await until(root, (t) => t.status === "执行中" && t.run?.executorPid);
    execution.child.kill(signal);
    const stopped = await execution.result;
    assert.equal(stopped.status, code);
    assert.equal(JSON.parse(stopped.stdout).waitingCancelled, true);
    const done = await finished(root);
    assert.equal(done.run.state, "completed");
    assert.equal(done.status, "待验收");
  }
});

test("两任务默认等待互不阻塞，等待期间拒绝重复派发", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  ready(root, "second");
  const a = asyncRun(root, "slow-delivery", "dispatch", "cancel-buy"),
    b = asyncRun(root, "slow-delivery", "dispatch", "second");
  await until(root, (t) => t.status === "执行中");
  assert.match(run(root, "dispatch", "cancel-buy").stderr, /正在运行/);
  for (const result of await Promise.all([a.result, b.result])) assert.equal(success(result).state, "completed");
});

test("监督进程异常退出时等待明确失败，不永久挂起", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const execution = asyncRun(root, "sleep", "dispatch", "cancel-buy");
  const t = await until(root, (t) => t.run?.executorPid);
  process.kill(t.run.supervisorPid, "SIGKILL");
  const failed = await execution.result;
  assert.equal(failed.status, 1);
  assert.match(JSON.parse(failed.stdout).error, /监督进程/);
  try {
    process.kill(-t.run.executorPid, "SIGKILL");
  } catch (e) {
    if (e.code !== "ESRCH") throw e;
  }
});

test("启动日志提前登记本次会话，半行与干扰记录不误认，最终输出缺失仍可续跑", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const execution = asyncRun(root, "early-session", "dispatch", "cancel-buy");
  const t = await until(root, (t) => t.run?.conversationId);
  assert.equal(t.run.state, "running");
  assert.equal(t.run.conversationId, "4890d7e3-fa80-415d-b856-23ed106ba9bc");
  const ended = await execution.result;
  assert.equal(ended.status, 1);
  assert.equal(JSON.parse(ended.stdout).conversationId, "4890d7e3-fa80-415d-b856-23ed106ba9bc");
  const resumed = success(await asyncRun(root, "early-resume", "resume", "cancel-buy").result);
  assert.equal(resumed.conversationId, "4890d7e3-fa80-415d-b856-23ed106ba9bc");
  assert.equal(resumed.sessionSource, "startup-log");
});

test("会话冲突不能覆盖启动 ID，未知日志格式回退最终 JSON，硬中断保留开局 ID", () => {
  for (const scenario of ["mismatch-final", "multiple-session", "unknown-log", "early-hard"]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    if (scenario === "early-hard") {
      configure(root, (c) => (c.hardTimeoutMinutes = 0.015));
      git(root, "add", ".");
      git(root, "commit", "-m", "early interruption");
    }
    const r = spawnSync(process.execPath, [cli, "task", "dispatch", "cancel-buy"], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, TASK_TEST_SCENARIO: scenario },
    });
    const result = JSON.parse(r.stdout);
    if (scenario === "unknown-log") {
      assert.equal(r.status, 0);
      assert.equal(result.conversationId, "fixture-session");
      assert.match(result.sessionWarning, /最终输出/);
    } else {
      assert.equal(r.status, 1);
      assert.equal(result.conversationId, "4890d7e3-fa80-415d-b856-23ed106ba9bc");
      assert.ok(result.error);
    }
  }
});

test("rework 正式记录缺陷与通过标准，只提交原任务，不自动续跑", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  const before = git(wt, "rev-parse", "HEAD");
  const r = success(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)));
  assert.equal(r.status, "返工");
  assert.notEqual(r.commit, before);
  assert.equal(git(wt, "show", "--format=", "--name-only", "HEAD"), "tasks/cancel-buy.md");
  const content = readFileSync(taskPath(wt), "utf8");
  assert.match(content, /> 状态：返工/);
  assert.match(content, /取消后余额变化/);
  assert.match(content, /余额与库存保持不变/);
  assert.equal(success(run(root, "status", "cancel-buy")).tasks[0].run, null);
  assert.match(run(root, "accept", "cancel-buy", "--review", review(root, r.commit)).stderr, /待验收/);
  assert.match(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)).stderr, /返工/);
});

test("rework 拒绝脏树、错误分支、不完整说明、运行中和已通过任务，提交失败不报告成功", async () => {
  const root = repo(),
    wt = delivered(root),
    message = reworkMessage(root),
    head = git(wt, "rev-parse", "HEAD");
  writeFileSync(join(wt, "artifact.txt"), "staged");
  git(wt, "add", "artifact.txt");
  assert.match(run(root, "rework", "cancel-buy", "--message-file", message).stderr, /未提交|暂存/);
  git(wt, "restore", "--staged", "artifact.txt");
  git(wt, "restore", "artifact.txt");
  git(wt, "checkout", "-b", "wrong");
  assert.match(run(root, "rework", "cancel-buy", "--message-file", message).stderr, /分支/);
  git(wt, "checkout", "task/cancel-buy");
  writeFileSync(message, JSON.stringify({ defects: "x" }));
  assert.match(run(root, "rework", "cancel-buy", "--message-file", message).stderr, /reproduce/);
  reworkMessage(root);
  success(run(root, "verify", "cancel-buy"));
  success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
  assert.match(run(root, "rework", "cancel-buy", "--message-file", message).stderr, /通过/);
  const active = repo();
  ready(active);
  executorConfig(active);
  const execution = asyncRun(active, "slow-delivery", "dispatch", "cancel-buy");
  await until(active, (t) => t.status === "执行中");
  assert.match(run(active, "rework", "cancel-buy", "--message-file", reworkMessage(active)).stderr, /正在运行/);
  success(await execution.result);
  const broken = repo(),
    tree = delivered(broken),
    hooks = join(broken, ".git/hooks");
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n", {
    mode: 0o755,
  });
  const failed = run(broken, "rework", "cancel-buy", "--message-file", reworkMessage(broken));
  assert.equal(failed.status, 1);
  assert.equal(git(tree, "log", "-1", "--format=%s"), "delivery");
  assert.equal(git(tree, "diff", "--cached", "--name-only"), "tasks/cancel-buy.md");
});

test("新模板写明预建空目录与探索探针的验证约定", () => {
  const root = repo();
  success(run(root, "new", "cancel-buy", "--title", "探索任务"));
  const content = readFileSync(taskPath(root), "utf8");
  assert.match(content, /预先创建的空目录/);
  assert.match(content, /尚未实现/);
});

test("status --short 显示任务、进程、HEAD 和验证结果，旧任务明确标历史", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  writeFileSync(join(root, "tasks/旧任务.md"), "# 旧任务\n\n> 状态：通过\n");
  const result = run(root, "status", "--short");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /cancel-buy\s+待验收\s+未派发/);
  assert.match(result.stdout, /验证=通过/);
  assert.match(result.stdout, /历史/);
  writeFileSync(join(wt, "artifact.txt"), "changed");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "later");
  assert.match(run(root, "status", "cancel-buy", "--short").stdout, /验证=过期/);
});
