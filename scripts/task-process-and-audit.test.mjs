import { createHash as cryptoHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, readFileSync, mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  cli,
  configure,
  delivered,
  detachedScenario,
  editTask,
  executorConfig,
  finished,
  git,
  mainAuditFiles,
  mainReview,
  ready,
  repo,
  review,
  run,
  success,
  taskPath,
} from "./task-test-helpers.mjs";

test("进度采样失败会终止执行器并留下失败收尾，不能丢下 running 记录", async (t) => {
  const root = repo();
  ready(root);
  executorConfig(root);
  configure(root, (c) => {
    c.progressMinutes = 0.001;
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "fast progress");
  const wt = success(run(root, "start", "cancel-buy", "--owner", "test")).worktree;
  const launch = success(detachedScenario(root, "sleep", "dispatch", "cancel-buy"));
  // 等执行器真正启动后再损坏 Git，确保测的是进度采样，而非启动前检查。
  let running;
  for (let n = 0; n < 250; n++) {
    running = JSON.parse(readFileSync(join(launch.runDir, "run.json"), "utf8"));
    if (running.executorPid || running.endedAt) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(running.executorPid, "执行器必须已经启动");
  const gitfile = join(wt, ".git"),
    original = readFileSync(gitfile, "utf8");
  writeFileSync(gitfile, "gitdir: /tmp/nonexistent-nexus-progress-test\n");
  t.after(() => {
    if (existsSync(gitfile)) writeFileSync(gitfile, original);
  });
  // 树的 .git 已写坏，status 读不了，直接轮询运行记录；固定等待在机器繁忙时会先于监督进程收尾
  let info;
  for (let n = 0; n < 250; n++) {
    info = JSON.parse(readFileSync(join(launch.runDir, "run.json"), "utf8"));
    if (info.endedAt) break;
    await new Promise((r) => setTimeout(r, 40));
  }
  t.after(() => {
    try {
      if (info.executorPid) process.kill(-info.executorPid, "SIGKILL");
    } catch (e) {
      if (e.code !== "ESRCH") throw e;
    }
  });
  assert.ok(info.endedAt, "失败必须留下结束时间");
  assert.equal(info.state, "failed");
  assert.match(info.error, /git|Command failed/);
  assert.throws(() => process.kill(info.executorPid, 0), { code: "ESRCH" });
});

test("状态和前置判断都检查正式验收的日志与产物，最近验证也不能掩盖材料损坏", () => {
  for (const kind of ["log", "output"]) {
    const root = repo(),
      wt = delivered(root),
      head = git(wt, "rev-parse", "HEAD");
    const verified = success(run(root, "verify", "cancel-buy"));
    const path = kind === "log" ? verified.commands[0].stdout : join(verified.output, "0/result.txt");
    writeFileSync(path, readFileSync(path, "utf8") + "changed");
    assert.match(run(root, "status", "cancel-buy", "--short").stdout, /验证=材料错误/);
    assert.match(run(root, "accept", "cancel-buy", "--review", review(root, head)).stderr, /指纹变化/);
    const fresh = success(run(root, "verify", "cancel-buy"));
    success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
    const acceptedPath = kind === "log" ? fresh.commands[0].stdout : join(fresh.output, "0/result.txt");
    writeFileSync(acceptedPath, "tampered");
    assert.match(run(root, "status", "cancel-buy", "--short").stdout, /验收=材料错误/);
    ready(root, "next-task");
    editTask(
      root,
      (s) => {
        s.dependencies = [{ id: "cancel-buy" }];
      },
      "next-task",
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "invalid dependency materials");
    assert.match(run(root, "dispatch", "next-task", "--dry-run").stderr, /指纹变化/);
  }
});

test("前置树索引隐藏的未提交内容不能借已验收 HEAD 绕过派发检查", () => {
  for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
    const root = repo(),
      wt = delivered(root),
      head = git(wt, "rev-parse", "HEAD");
    success(run(root, "verify", "cancel-buy"));
    success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
    ready(root, "next-task");
    editTask(
      root,
      (s) => {
        s.dependencies = [{ id: "cancel-buy" }];
      },
      "next-task",
    );
    git(root, "add", ".");
    git(root, "commit", "-m", "dependency");
    git(wt, "update-index", flag, "artifact.txt");
    writeFileSync(join(wt, "artifact.txt"), "not committed");
    const result = run(root, "dispatch", "next-task", "--dry-run");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /索引.*忽略/);
  }
});

for (const kind of ["working", "staged", "assume-unchanged", "skip-worktree"]) {
  test(`主仓审计：verify 拒绝 ${kind}，不清理现场`, () => {
    const root = repo();
    delivered(root);
    writeFileSync(join(root, ".gitignore"), "changed-main");
    if (kind === "staged") git(root, "add", ".gitignore");
    if (kind === "assume-unchanged" || kind === "skip-worktree") git(root, "update-index", `--${kind}`, ".gitignore");
    const result = run(root, "verify", "cancel-buy");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /主仓/);
    assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), "changed-main");
  });
}

for (const command of ["dispatch", "resume"]) {
  test(`主仓审计：${command} 启动前拒绝主仓受跟踪改动`, () => {
    const root = repo();
    ready(root);
    executorConfig(root);
    if (command === "resume") success(run(root, "start", "cancel-buy", "--owner", "fixture"));
    writeFileSync(join(root, ".gitignore"), "dirty-main");
    const result = run(root, command, "cancel-buy", ...(command === "resume" ? ["--conversation", "fixture-session"] : []));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /主仓/);
  });
}

for (const scenario of ["main-write", "main-amend", "main-child-write"]) {
  test(`主仓审计：执行 ${scenario} 留证，后续提交不能抹去，核对后可保留内容`, async () => {
    const root = repo();
    ready(root);
    executorConfig(root);
    success(detachedScenario(root, scenario, "dispatch", "cancel-buy"));
    const done = await finished(root);
    assert.equal(done.run.state, "failed");
    assert.match(done.run.error, /主仓/);
    if (scenario !== "main-amend") {
      git(root, "add", ".gitignore");
      git(root, "commit", "-m", "coordinator registration includes contamination");
    }
    assert.equal(git(root, "status", "--porcelain"), "");
    const rejected = run(root, "verify", "cancel-buy");
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /主仓.*审计/);
    const { dir, files } = mainAuditFiles(root);
    assert.equal(files.length, 1);
    const evidence = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
    assert.equal(evidence.passed, false);
    assert.ok(evidence.paths.includes(".gitignore"));
    const record = mainReview(root);
    const invalid = JSON.parse(readFileSync(record));
    invalid.incidents[0].sha256 = "0".repeat(64);
    writeFileSync(record, JSON.stringify(invalid));
    assert.notEqual(run(root, "verify", "cancel-buy", "--main-review", record).status, 0);
    const verified = success(run(root, "verify", "cancel-buy", "--main-review", mainReview(root)));
    assert.equal(verified.passed, true);
    assert.equal(JSON.parse(readFileSync(join(dir, files[0]), "utf8")).passed, false);
    const head = git(join(root, ".worktrees/cancel-buy"), "rev-parse", "HEAD");
    success(run(root, "accept", "cancel-buy", "--review", review(root, head)));
  });
}

test("主仓审计：验证命令修改主仓并提交也拒绝，恢复干净仍保留异常", () => {
  const root = repo();
  ready(root);
  editTask(root, (s) => {
    s.verify[0].argv = [
      process.execPath,
      "-e",
      `const fs=require('fs'),cp=require('child_process');fs.appendFileSync(${JSON.stringify(join(root, ".gitignore"))}, '# verify wrote main\\n');cp.execFileSync('git',['add','.gitignore'],{cwd:${JSON.stringify(root)}});cp.execFileSync('git',['commit','-m','verify contamination'],{cwd:${JSON.stringify(root)}});`,
    ];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "verify setup");
  success(run(root, "start", "cancel-buy", "--owner", "fixture"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace(/^> 状态：.*$/m, "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  const result = run(root, "verify", "cancel-buy");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /主仓/);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.notEqual(run(root, "verify", "cancel-buy").status, 0);
});

test("主仓审计：验收拒绝验证后的主仓改动，未跟踪核对文件允许存在", () => {
  const root = repo(),
    wt = delivered(root);
  success(run(root, "verify", "cancel-buy"));
  const record = review(root, git(wt, "rev-parse", "HEAD"));
  writeFileSync(join(root, ".gitignore"), "changed after verify");
  const result = run(root, "accept", "cancel-buy", "--review", record);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /主仓/);
  git(root, "checkout", "--", ".gitignore");
  success(run(root, "accept", "cancel-buy", "--review", record));
});

test("主仓审计：resume 越权也留证，核对不得绕过未恢复的主仓现场", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "blocked", "dispatch", "cancel-buy"));
  await finished(root);
  success(detachedScenario(root, "main-write", "resume", "cancel-buy"));
  const done = await finished(root);
  assert.equal(done.run.state, "failed");
  assert.match(done.run.error, /主仓/);
  assert.notEqual(run(root, "verify", "cancel-buy", "--main-review", mainReview(root)).status, 0);
  git(root, "checkout", "--", ".gitignore");
  success(run(root, "verify", "cancel-buy", "--main-review", mainReview(root)));
});

test("主仓审计：通过材料绑定审计和核对记录指纹，删除审计不能验收", () => {
  const root = repo(),
    wt = delivered(root);
  const verified = success(run(root, "verify", "cancel-buy"));
  assert.ok(verified.mainAudits.length > 0);
  const audit = verified.mainAudits[0];
  rmSync(audit.file);
  const result = run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD")));
  assert.notEqual(result.status, 0);
});

test("主仓审计：只暂存和带换行路径的改动按路径记录", async () => {
  const root = repo();
  const path = "special\ntracked.txt";
  writeFileSync(join(root, path), "old");
  git(root, "add", ".");
  git(root, "commit", "-m", "special path");
  ready(root);
  executorConfig(root);
  const launched = success(detachedScenario(root, "slow-delivery", "dispatch", "cancel-buy"));
  writeFileSync(join(root, path), "new");
  git(root, "add", "--", path);
  writeFileSync(join(root, path), "old");
  const done = await finished(root);
  assert.equal(done.run.state, "failed");
  const { dir, files } = mainAuditFiles(root);
  assert.ok(files.some((id) => JSON.parse(readFileSync(join(dir, id))).paths?.includes(path)));
  assert.ok(existsSync(join(launched.runDir, "run.json")));
});

test("主仓审计：删除复跑异常不能把下一次验证变成无异常", () => {
  const root = repo();
  ready(root);
  editTask(root, (s) => {
    const marker = join(root, "research/local/verify-once");
    s.verify[0].argv = [
      process.execPath,
      "-e",
      `const fs=require('fs'),cp=require('child_process');if(!fs.existsSync(${JSON.stringify(marker)})){fs.writeFileSync(${JSON.stringify(marker)},'once');fs.appendFileSync(${JSON.stringify(join(root, ".gitignore"))},'# verify wrote main\\n');cp.execFileSync('git',['add','.gitignore'],{cwd:${JSON.stringify(root)}});cp.execFileSync('git',['commit','-m','main write'],{cwd:${JSON.stringify(root)}})}`,
    ];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "one-time verifier");
  success(run(root, "start", "cancel-buy", "--owner", "fixture"));
  const wt = join(root, ".worktrees/cancel-buy");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace(/^> 状态：.*$/m, "> 状态：待验收"));
  git(wt, "add", ".");
  git(wt, "commit", "-m", "delivery");
  assert.notEqual(run(root, "verify", "cancel-buy").status, 0);
  const { dir, files } = mainAuditFiles(root);
  assert.equal(files.length, 1);
  rmSync(join(dir, files[0]));
  const result = run(root, "verify", "cancel-buy");
  assert.notEqual(result.status, 0, "删除异常不应解除验收门禁");
});

test("主仓审计：已核对记录不能被后续拒绝的 verify 覆盖", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "main-amend", "dispatch", "cancel-buy"));
  await finished(root);
  const mainRecord = mainReview(root);
  const verified = success(run(root, "verify", "cancel-buy", "--main-review", mainRecord));
  const wt = join(root, ".worktrees/cancel-buy");
  success(run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD"))));
  const bound = verified.mainAudits.find((entry) => entry.file.includes("/reviews/"));
  const original = readFileSync(bound.file, "utf8");
  const changed = JSON.parse(readFileSync(mainRecord, "utf8"));
  changed.reason = "different reason";
  writeFileSync(mainRecord, JSON.stringify(changed));
  assert.notEqual(run(root, "verify", "cancel-buy", "--main-review", mainRecord).status, 0);
  assert.equal(readFileSync(bound.file, "utf8"), original, "正式验收引用的核对记录不能被覆盖");
  assert.equal(success(run(root, "status", "cancel-buy")).tasks[0].acceptance.passed, true);
});

test("主仓审计：执行期间主仓快进的新提交只提醒并列出提交，复跑无需核对", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "slow-delivery", "dispatch", "cancel-buy"));
  // 协调者在任务运行期间合入另一个任务的成果。
  writeFileSync(join(root, "merged.txt"), "other task");
  git(root, "add", "merged.txt");
  git(root, "commit", "-m", "merge other task");
  const merged = git(root, "rev-parse", "HEAD");
  const done = await finished(root);
  assert.equal(done.run.state, "completed");
  assert.match(done.run.mainWarning, new RegExp(merged));
  assert.match(done.run.mainWarning, /merge other task/);
  assert.match(run(root, "status", "--short").stdout, /completed（主仓新提交）/);
  assert.equal(success(run(root, "verify", "cancel-buy")).passed, true);
  // 执行者自己往主仓提交同样只提醒：这是放宽审计的已知代价，提交记录本身留证。
  const own = repo();
  ready(own);
  executorConfig(own);
  success(detachedScenario(own, "main-commit", "dispatch", "cancel-buy"));
  const ownDone = await finished(own);
  assert.equal(ownDone.run.state, "completed");
  assert.match(ownDone.run.mainWarning, /main contamination/);
});

test("硬期限中断记录排在执行器后代收尾之后，不与残留进程抢写任务树", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  configure(root, (cfg) => {
    cfg.hardTimeoutMinutes = 0.06;
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "hard limit");
  success(detachedScenario(root, "late-child-commit", "dispatch", "cancel-buy"));
  const done = await finished(root);
  assert.equal(done.run.state, "interrupted");
  assert.equal(done.run.recordError, undefined);
  const wt = join(root, ".worktrees/cancel-buy");
  assert.equal(git(wt, "log", "-2", "--format=%s"), "记录中断：cancel-buy\nlate child");
  assert.match(readFileSync(taskPath(wt), "utf8"), /> 状态：中断/);
});

test("未跟踪且未被 Git 忽略的输入拒绝派发；加入忽略后复制进任务树也能通过复跑", () => {
  const root = repo();
  ready(root);
  mkdirSync(join(root, "data"));
  writeFileSync(join(root, "data/in.txt"), "raw");
  editTask(root, (s) => {
    s.inputs = [
      {
        path: "data/in.txt",
        sha256: cryptoHash("sha256").update("raw").digest("hex"),
      },
    ];
  });
  git(root, "add", "tasks");
  git(root, "commit", "-m", "untracked input");
  const rejected = run(root, "dispatch", "cancel-buy", "--dry-run");
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /data\/in\.txt.*忽略/);
  writeFileSync(join(root, ".gitignore"), readFileSync(join(root, ".gitignore"), "utf8") + "data\n");
  git(root, "add", ".gitignore");
  git(root, "commit", "-m", "ignore input");
  const started = success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  const wt = started.worktree;
  assert.equal(readFileSync(join(wt, "data/in.txt"), "utf8"), "raw");
  writeFileSync(join(wt, "artifact.txt"), "cancel-ok");
  writeFileSync(taskPath(wt), readFileSync(taskPath(wt), "utf8").replace(/^> 状态：.*$/m, "> 状态：待验收"));
  git(wt, "add", "tasks", "artifact.txt");
  git(wt, "commit", "-m", "delivery");
  assert.equal(success(run(root, "verify", "cancel-buy")).passed, true);
});

test("status 单个任务现场异常只标该任务，其余任务照常显示", () => {
  const root = repo();
  ready(root);
  ready(root, "other-task");
  success(run(root, "start", "cancel-buy", "--owner", "执行者"));
  git(join(root, ".worktrees/cancel-buy"), "checkout", "-b", "wrong");
  const all = success(run(root, "status"));
  assert.match(all.tasks.find((t) => t.id === "cancel-buy").error, /分支/);
  assert.equal(all.tasks.find((t) => t.id === "other-task").status, "待认领");
  const short = run(root, "status", "--short");
  assert.equal(short.status, 0, short.stderr);
  assert.match(short.stdout, /cancel-buy\t错误：.*分支/);
  assert.match(short.stdout, /other-task\t待认领/);
  writeFileSync(taskPath(root, "other-task"), readFileSync(taskPath(root, "other-task"), "utf8").replace('"version": 1', '"version": 9'));
  const broken = success(run(root, "status"));
  assert.match(broken.tasks.find((t) => t.id === "other-task").error, /version/);
});

test("时间配置超过定时器上限时拒绝，不会让执行器一启动就被杀", () => {
  const root = repo();
  ready(root);
  configure(root, (cfg) => {
    cfg.hardTimeoutMinutes = 40000;
  });
  const config = run(root, "dispatch", "cancel-buy", "--dry-run");
  assert.notEqual(config.status, 0);
  assert.match(config.stderr, /hardTimeoutMinutes.*35791/);
  configure(root, (cfg) => {
    cfg.hardTimeoutMinutes = 0;
  });
  editTask(root, (s) => {
    s.execution = { budgetMinutes: 40000 };
  });
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /budgetMinutes.*35791/);
  editTask(root, (s) => {
    delete s.execution;
    s.verify[0].timeoutSeconds = 3_000_000;
  });
  assert.match(run(root, "dispatch", "cancel-buy", "--dry-run").stderr, /验证期限.*2147483/);
});

test("残锁报错给出锁路径和清理条件", () => {
  const root = repo();
  ready(root);
  const lock = join(root, "research/local/task-control/cancel-buy/operation.lock");
  mkdirSync(lock, { recursive: true });
  const result = run(root, "start", "cancel-buy", "--owner", "执行者");
  assert.notEqual(result.status, 0);
  assert.ok(result.stderr.includes(lock), result.stderr);
  assert.match(result.stderr, /没有.*进程.*删除/);
});

test("status 按配置排除规则文件，不写死规则文件名", () => {
  const root = repo();
  ready(root);
  git(root, "mv", "tasks/协作规则.md", "tasks/规则.md");
  configure(root, (cfg) => {
    cfg.rules = ["tasks/规则.md"];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "rename rules");
  const tasks = success(run(root, "status")).tasks;
  assert.deepEqual(
    tasks.map((t) => t.task),
    ["tasks/cancel-buy.md"],
  );
});

test("默认 quotepath 下中文规则与已提交的中文输入照常派发；只暂存未提交的输入拒绝", () => {
  const root = repo();
  ready(root);
  writeFileSync(join(root, "需求输入.txt"), "raw");
  writeFileSync(join(root, "staged-only.txt"), "raw");
  editTask(root, (s) => {
    s.inputs = [
      {
        path: "需求输入.txt",
        sha256: cryptoHash("sha256").update("raw").digest("hex"),
      },
    ];
  });
  git(root, "add", ".");
  git(root, "reset", "-q", "--", "staged-only.txt");
  git(root, "commit", "-m", "chinese input");
  const env = {
    ...process.env,
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "core.quotepath",
    GIT_CONFIG_VALUE_0: "true",
  };
  const quoted = (...args) =>
    spawnSync(process.execPath, [cli, "task", ...args], {
      cwd: root,
      encoding: "utf8",
      timeout: 20_000,
      env,
    });
  success(quoted("dispatch", "cancel-buy", "--dry-run"));
  editTask(root, (s) => {
    s.inputs = [
      {
        path: "staged-only.txt",
        sha256: cryptoHash("sha256").update("raw").digest("hex"),
      },
    ];
  });
  git(root, "add", ".");
  git(root, "commit", "-m", "staged input", "--", "tasks");
  git(root, "add", "staged-only.txt");
  const staged = quoted("dispatch", "cancel-buy", "--dry-run");
  assert.notEqual(staged.status, 0);
  assert.match(staged.stderr, /staged-only\.txt.*忽略/);
});

test("status 指定任务读取失败时退出非零，列表模式仍降级显示", () => {
  const root = repo();
  ready(root);
  const missing = run(root, "status", "no-such-task");
  assert.equal(missing.status, 1);
  assert.match(JSON.parse(missing.stdout).tasks[0].error, /ENOENT|no-such-task/);
  success(run(root, "status"));
});

test("快进提醒清洗提交标题里的控制字符，验收输出带出执行期间的主仓提醒", async () => {
  const root = repo();
  ready(root);
  executorConfig(root);
  success(detachedScenario(root, "slow-delivery", "dispatch", "cancel-buy"));
  writeFileSync(join(root, "merged.txt"), "other task");
  git(root, "add", "merged.txt");
  git(root, "commit", "-m", "merge \u001b[31mred");
  const done = await finished(root);
  assert.equal(done.run.state, "completed");
  assert.equal(done.run.mainWarning.includes("\u001b"), false);
  assert.equal(done.run.baseWarning, undefined);
  success(run(root, "verify", "cancel-buy"));
  const wt = join(root, ".worktrees/cancel-buy");
  const accepted = run(root, "accept", "cancel-buy", "--review", review(root, git(wt, "rev-parse", "HEAD")));
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(JSON.parse(accepted.stdout).mainWarnings[0], /merge/);
  assert.match(accepted.stderr, /主仓.*新提交/);
});
