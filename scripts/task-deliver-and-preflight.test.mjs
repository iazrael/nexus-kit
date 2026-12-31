import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, realpathSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import {
  addAcceptanceRows,
  commitAll,
  configure,
  delivered,
  detachedScenario,
  editTask,
  executorConfig,
  finished,
  git,
  goodRows,
  ready,
  repo,
  review,
  reworkMessage,
  roots,
  run,
  started,
  success,
  summaryFile,
  taskPath,
} from "./task-test-helpers.mjs";

test("deliver 自验通过后追加交付摘要、置待验收并提交，协调者可直接 verify 与 accept", async () => {
  const root = repo(),
    wt = started(root);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  addAcceptanceRows(wt, goodRows);
  commitAll(wt);
  const before = git(wt, "rev-parse", "HEAD");
  const result = success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root)));
  assert.equal(result.status, "待验收");
  assert.equal(result.commit, git(wt, "rev-parse", "HEAD"));
  assert.notEqual(result.commit, before);
  assert.equal(git(wt, "status", "--porcelain"), "");
  const content = readFileSync(taskPath(wt), "utf8");
  assert.match(content, /> 状态：待验收/);
  const tail = content.slice(content.indexOf("## 交付与验收记录"));
  assert.match(tail, /交付摘要[\s\S]*改了什么：取消路径不再扣款[\s\S]*验证如何：[\s\S]*还有什么：无/);
  assert.match(tail, /自验 1 条命令通过/);
  const selfCheck = JSON.parse(readFileSync(result.selfCheck, "utf8"));
  assert.equal(selfCheck.passed, true);
  assert.equal(selfCheck.commit, before);
  assert.equal(readFileSync(join(dirname(result.selfCheck), "0/result.txt"), "utf8"), "verified");
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.equal(verified.passed, true);
  success(run(root, "accept", "cancel-buy", "--review", review(root, verified.commit)));
});

test("deliver 拒绝未提交、复跑失败和非执行中；表格、摘要格式、文件范围不拦截", () => {
  const root = repo(),
    wt = started(root);
  const rejected = (pattern) => {
    const before = git(wt, "rev-parse", "HEAD");
    const result = run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, pattern);
    assert.equal(git(wt, "rev-parse", "HEAD"), before);
  };
  writeFileSync(join(wt, "artifact.txt"), "broken");
  rejected(/未提交/);
  commitAll(wt);
  rejected(/验证命令失败/);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(join(wt, "stray.txt"), "x");
  addAcceptanceRows(wt, [["A1", "探针", "通过", "-", "-", "未填写"]]);
  commitAll(wt, "fix");
  success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root, "只写一段说明")));
  rejected(/执行中/);
});

test("deliver 接受没有自验结果列的旧模板", () => {
  const root = repo(),
    wt = started(root);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  const file = taskPath(wt);
  writeFileSync(
    file,
    readFileSync(file, "utf8")
      .replace(
        "| 编号 | 操作或命令 | 预期结果 | 证据 | 负例与兄弟场景 | 自验结果 |",
        "| 编号 | 操作或命令 | 预期结果 | 证据 | 负例与兄弟场景 |",
      )
      .replace("| --- | --- | --- | --- | --- | --- |", "| --- | --- | --- | --- | --- |\n| A1 | 跑 | 过 | x | y |"),
  );
  commitAll(wt);
  success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root)));
});

test("block 只提交任务文件并列出未提交现场；空原因拒绝", () => {
  const root = repo(),
    wt = started(root);
  const empty = run(wt, "block", "cancel-buy", "--reason-file", summaryFile(root, "  \n"));
  assert.notEqual(empty.status, 0);
  assert.match(empty.stderr, /受阻原因/);
  writeFileSync(join(wt, "old-name.txt"), "renamed");
  commitAll(wt, "seed rename");
  git(wt, "mv", "old-name.txt", "new-name.txt");
  writeFileSync(join(wt, "artifact.txt"), "half");
  writeFileSync(join(wt, "stray.txt"), "outside whitelist");
  const blocked = success(
    run(wt, "block", "cancel-buy", "--reason-file", summaryFile(root, "缺 ROM 原料\n恢复：补登输入后 task resume cancel-buy")),
  );
  assert.equal(blocked.status, "受阻");
  assert.equal(blocked.commit, git(wt, "rev-parse", "HEAD"));
  assert.deepEqual(blocked.uncommitted.sort(), ["artifact.txt", "new-name.txt", "old-name.txt", "stray.txt"]);
  assert.match(git(wt, "status", "--porcelain"), /artifact\.txt/);
  assert.equal(git(wt, "show", "--name-only", "--format=", "HEAD"), "tasks/cancel-buy.md");
  const content = readFileSync(taskPath(wt), "utf8");
  assert.match(content, /> 状态：受阻/);
  assert.match(
    content.slice(content.indexOf("## 交付与验收记录")),
    /受阻[\s\S]*缺 ROM 原料[\s\S]*恢复：补登输入[\s\S]*未提交现场：.*old-name\.txt.*artifact\.txt/,
  );
});

test("preflight 派发前在主仓运行宿主预检：失败拒绝派发不留快照，通过时预览列出预检", () => {
  const root = repo();
  ready(root);
  const marker = join(mkdtempSync(join(tmpdir(), "sw-task-preflight-")), "env.json");
  roots.push(dirname(marker));
  configure(root, (cfg) => {
    cfg.preflight = [
      [
        process.execPath,
        "-e",
        `require('fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({id: process.env.TASK_ID, file: process.env.TASK_FILE, cwd: process.cwd()}))`,
      ],
    ];
  });
  commitAll(root, "preflight ok");
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.deepEqual(preview.preflight, [
    { argv: JSON.parse(readFileSync(join(root, "nexus.config.json"), "utf8")).task.preflight[0], exitCode: 0, stdout: "", stderr: "" },
  ]);
  const env = JSON.parse(readFileSync(marker, "utf8"));
  assert.equal(env.id, "cancel-buy");
  assert.equal(env.file, taskPath(root));
  assert.equal(realpathSync(env.cwd), root);
  configure(root, (cfg) => {
    cfg.preflight = [[process.execPath, "-e", "console.error('探针缺 --output 空目录校验');process.exit(4)"]];
  });
  commitAll(root, "preflight fail");
  for (const args of [["--dry-run"], ["--detach"]]) {
    const failed = run(root, "dispatch", "cancel-buy", ...args);
    assert.notEqual(failed.status, 0, failed.stdout);
    assert.match(failed.stderr, /派发预检失败[\s\S]*退出码 4[\s\S]*探针缺 --output 空目录校验/);
  }
  assert.equal(existsSync(join(root, "research/local/task-control/cancel-buy/definition.json")), false);
  configure(root, (cfg) => {
    cfg.preflight = "not-a-list";
  });
  commitAll(root, "preflight bad");
  assert.match(run(root, "status").stderr, /task\.preflight/);
});

test("preflight 成功时预览保留各命令 stdout 和 stderr，空输出不混入相邻结果", () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    cfg.preflight = [
      [process.execPath, "-e", "console.log('[WARN] 探针需人工核对');console.error('[INFO] 契约初筛')"],
      [process.execPath, "-e", "void 0"],
    ];
  });
  commitAll(root, "preflight diagnostics");
  const result = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.equal(result.preflight[0].stdout, "[WARN] 探针需人工核对\n");
  assert.equal(result.preflight[0].stderr, "[INFO] 契约初筛\n");
  assert.equal(result.preflight[1].stdout, "");
  assert.equal(result.preflight[1].stderr, "");
  assert.equal(existsSync(join(root, "research/local/task-control/cancel-buy/definition.json")), false);
});

test("preflight 成功时正式派发的启动结果和最终结果都保留提示", async () => {
  for (const detach of [true, false]) {
    const root = repo();
    ready(root);
    executorConfig(root);
    configure(root, (cfg) => {
      cfg.preflight = [[process.execPath, "-e", "console.log('[WARN] 核对探针');console.error('[INFO] 已审计')"]];
    });
    commitAll(root, "preflight launch diagnostics");
    const invoked = detach ? detachedScenario(root, "complete", "dispatch", "cancel-buy") : run(root, "dispatch", "cancel-buy");
    // Always let the supervisor finish before checking output or removing the fixture.
    const ended = await finished(root);
    assert.equal(ended.run.state, "completed");
    const result = success(invoked);
    assert.equal(result.state, detach ? "starting" : "completed");
    assert.equal(result.preflight?.[0].stdout, "[WARN] 核对探针\n");
    assert.equal(result.preflight?.[0].stderr, "[INFO] 已审计\n");
  }
});

test("派发提示词让执行者用 deliver 交付、用 block 登记受阻，未配置 preflight 时快照配置不含该字段", () => {
  const root = repo();
  ready(root);
  const preview = success(run(root, "dispatch", "cancel-buy", "--dry-run"));
  assert.match(preview.prompt, /task deliver cancel-buy --summary-file/);
  assert.match(preview.prompt, /task block cancel-buy --reason-file/);
  assert.match(preview.prompt, /完成自验.*task deliver/);
  assert.match(preview.prompt, /最终回复.*交付 SHA.*交付摘要/);
  assert.equal(preview.preflight, undefined);
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  const snap = JSON.parse(readFileSync(join(root, "research/local/task-control/cancel-buy/definition.json"), "utf8"));
  assert.equal("preflight" in snap.config, false);
});

test("rework 清空旧的自验文字，重新交付仍须复跑命令", () => {
  const root = repo(),
    wt = started(root);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  addAcceptanceRows(wt, goodRows);
  commitAll(wt);
  success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root)));
  success(run(root, "rework", "cancel-buy", "--message-file", reworkMessage(root)));
  const content = readFileSync(taskPath(wt), "utf8");
  const table = content.slice(content.indexOf("## 验收清单"), content.indexOf("## 交付物"));
  assert.match(table, /\| A1 \| 运行取消探针 \| 余额不变 \| out\/result\.txt \| 重复取消 \| {2}\|/);
  assert.doesNotMatch(table, /^\|.*(通过：|不适用：)/m);
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  const again = success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root)));
  assert.equal(JSON.parse(readFileSync(again.selfCheck, "utf8")).passed, true);
});

test("残锁里登记的进程已退出时自动回收；没有进程登记的旧锁仍拒绝", () => {
  const root = repo(),
    wt = started(root);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  addAcceptanceRows(wt, goodRows);
  commitAll(wt);
  const lockDir = join(root, "research/local/task-control/cancel-buy/operation.lock");
  mkdirSync(lockDir);
  const legacy = run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root));
  assert.notEqual(legacy.status, 0);
  assert.match(legacy.stderr, /残锁/);
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout;
  writeFileSync(join(lockDir, "pid"), dead);
  success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root)));
  assert.equal(existsSync(lockDir), false);
});

test("运行中的任务再次派发时先拒绝，不跑预检", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  const marker = join(mkdtempSync(join(tmpdir(), "sw-task-preflight-")), "ran");
  roots.push(dirname(marker));
  configure(root, (cfg) => {
    cfg.preflight = [[process.execPath, "-e", `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x')`]];
  });
  commitAll(root, "preflight marker");
  success(detachedScenario(root, "sleep", "dispatch", "cancel-buy"));
  assert.equal(readFileSync(marker, "utf8"), "x");
  const repeat = run(root, "dispatch", "cancel-buy", "--detach");
  assert.notEqual(repeat.status, 0);
  assert.match(repeat.stderr, /正在运行/);
  assert.equal(readFileSync(marker, "utf8"), "x");
  await finished(root);
  writeFileSync(taskPath(root), readFileSync(taskPath(root), "utf8") + "\n");
  const dirty = run(root, "dispatch", "cancel-buy", "--dry-run");
  assert.notEqual(dirty.status, 0);
  assert.match(dirty.stderr, /未提交/);
  assert.equal(readFileSync(marker, "utf8"), "x");
});

test("轻量协作：不声明白名单也能新增、修改、删除和重命名，并完成验收", () => {
  const root = repo();
  for (const name of ["modify.txt", "delete.txt", "rename.txt"]) writeFileSync(join(root, name), "base");
  commitAll(root, "base files");
  ready(root);
  editTask(root, (s) => {
    delete s.writable;
    delete s.deletable;
  });
  commitAll(root, "no file grants");
  const wt = success(run(root, "start", "cancel-buy", "--owner", "executor")).worktree;
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(join(wt, "modify.txt"), "changed");
  unlinkSync(join(wt, "delete.txt"));
  git(wt, "mv", "rename.txt", "renamed.txt");
  commitAll(wt);
  success(run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root, "取消路径已修复，探针通过。")));
  const verified = success(run(root, "verify", "cancel-buy"));
  for (const path of ["artifact.txt", "modify.txt", "delete.txt", "rename.txt", "renamed.txt"]) assert.ok(verified.changed.includes(path));
  success(run(root, "accept", "cancel-buy", "--review", review(root, verified.commit)));
});

test("轻量协作：规则和普通配置变化不阻断，保留提示且验收成功", () => {
  const root = repo(),
    wt = started(root);
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(join(wt, "tasks/协作规则.md"), "# 更新的协作规则\n");
  configure(wt, (c) => {
    c.budgetMinutes = 50;
  });
  commitAll(wt);
  const delivered = run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root, "完成"));
  success(delivered);
  assert.match(delivered.stderr, /规则.*变化/);
  assert.match(delivered.stderr, /配置.*变化/);
  const verified = success(run(root, "verify", "cancel-buy"));
  success(run(root, "accept", "cancel-buy", "--review", review(root, verified.commit)));
});

test("轻量协作：定义变化使用当前验证命令，旧验收材料不能复用", () => {
  const root = repo(),
    wt = delivered(root);
  const old = success(run(root, "verify", "cancel-buy"));
  editTask(wt, (s) => {
    s.goal = "校验新要求";
    s.verify = [{ name: "新检查", argv: [process.execPath, "-e", "process.exit(7)"] }];
  });
  commitAll(wt, "new requirements");
  const stale = run(root, "accept", "cancel-buy", "--review", review(root, old.commit));
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /定义不匹配|提交已变化/);
  const failed = run(root, "verify", "cancel-buy");
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /验证命令失败：新检查/);
  editTask(wt, (s) => {
    s.verify[0].argv = [process.execPath, "-e", "process.exit(0)"];
  });
  commitAll(wt, "passing requirements");
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.notEqual(verified.definition, old.definition);
  assert.equal(verified.commands[0].name, "新检查");
  success(run(root, "accept", "cancel-buy", "--review", review(root, verified.commit)));
});

test("轻量协作：分支和执行器变化仍拒绝，不误接原会话", () => {
  for (const kind of ["branch", "executor"]) {
    const root = repo(),
      wt = started(root);
    if (kind === "branch")
      editTask(wt, (s) => {
        s.branch = "task/other";
      });
    else
      configure(wt, (c) => {
        c.executor = "opencode";
        c.executors.opencode = { command: ["opencode"], model: "opencode/m", permissionArgs: [] };
      });
    commitAll(wt);
    const rejected = run(root, "start", "cancel-buy", "--owner", "executor");
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /分支|执行器/);
  }
});

test("轻量协作：刷新定义不能把旧会话交给新执行器或新授权", () => {
  for (const change of [
    (c) => {
      c.executor = "opencode";
      c.executors.opencode = { command: ["opencode"], model: "opencode/m", permissionArgs: [] };
    },
    (c) => {
      c.executors.agy.permissionArgs = ["--new-grant"];
    },
  ]) {
    const root = repo(),
      wt = started(root);
    configure(wt, change);
    commitAll(wt, "connection changed");
    const result = run(wt, "resume", "cancel-buy", "--conversation", "fixture-session", "--refresh-definition");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /执行器.*变化/);
    assert.equal(existsSync(join(root, "research/local/task-control/cancel-buy/runs")), false);
  }
});

test("轻量协作：当前定义新增未验收前置时不能交付", () => {
  const root = repo(),
    wt = started(root);
  editTask(wt, (s) => {
    s.dependencies = [{ id: "never-accepted" }];
  });
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  commitAll(wt);
  const result = run(wt, "deliver", "cancel-buy", "--summary-file", summaryFile(root, "完成"));
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /前置任务未通过/);
  assert.match(readFileSync(taskPath(wt), "utf8"), /> 状态：执行中/);
});
