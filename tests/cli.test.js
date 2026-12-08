#!/usr/bin/env node
/**
 * codebaton 零依赖自动化测试（兼容 Node >= 16）
 * 运行：npm test 或 node tests/cli.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const CLI = path.resolve(__dirname, '..', 'bin', 'cli.js');
const NODE = process.execPath;

function runCli(args, opts = {}) {
  return spawnSync(NODE, [CLI, ...args], {
    cwd: opts.cwd || process.cwd(),
    env: Object.assign({}, process.env, opts.env || {}),
    encoding: 'utf8',
  });
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log(`✓ ${name}`);
  } catch (err) {
    console.error(`✗ ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

test('version 输出合法版本号', () => {
  const res = runCli(['--version']);
  assert.strictEqual(res.status, 0);
  assert.match(res.stdout.trim(), /^codebaton v\d+\.\d+\.\d+/);
});

test('init 在非 git 目录不吐出 git stderr 噪音且生成三件套', () => {
  const dir = makeTempDir('cb-init-');
  try {
    const res = runCli(['init', dir]);
    assert.strictEqual(res.status, 0);
    assert.strictEqual(res.stderr.trim(), '');
    for (const f of ['AGENTS.md', 'TASKS.md', 'HANDOFF.md']) {
      assert.ok(fs.existsSync(path.join(dir, f)), `missing ${f}`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('board 跳过多行 HTML 注释与模板占位，且仅计数顶层任务', () => {
  const dir = makeTempDir('cb-board-');
  try {
    runCli(['init', dir]);
    // 初始模板刚生成时，所有分栏应均为 (0)
    const r0 = runCli(['board', dir]);
    assert.strictEqual(r0.status, 0);
    assert.ok(r0.stdout.includes('🔨 进行中') && r0.stdout.includes('(0)'));
    assert.ok(!r0.stdout.includes('口径：'), '不应渲染注释里的模板字段');

    // 写入一条带缩进子项的真实进行中任务
    const tasksPath = path.join(dir, 'TASKS.md');
    const content = fs.readFileSync(tasksPath, 'utf8').replace(
      '- （当前没有。新任务从待办挪上来，按上面格式登记）',
      '- **实现短信验证码登录**（模式：新功能）\n  - 口径：仅修改登录控制器\n  - 验收：- [ ] 单元测试通过'
    );
    fs.writeFileSync(tasksPath, content);
    const r1 = runCli(['board', dir]);
    assert.strictEqual(r1.status, 0);
    assert.ok(r1.stdout.includes('实现短信验证码登录'));
    assert.ok(r1.stdout.includes('(1)'), '缩进子项不应重复计入任务数');
    assert.ok(!r1.stdout.includes('仅修改登录控制器'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('snapshot 安全处理 commit 里的 $& 特殊字符且排除 HANDOFF.md 自身改动计数', () => {
  const dir = makeTempDir('cb-snap-');
  try {
    runGit(['init'], dir);
    runGit(['config', 'user.email', 'test@example.com'], dir);
    runGit(['config', 'user.name', 'Test'], dir);
    runCli(['init', dir]);
    runGit(['add', 'AGENTS.md', 'TASKS.md', 'HANDOFF.md'], dir);
    // 故意在 commit message 中包含 $& 与 $' 验证函数式 replace 安全性
    runGit(['commit', '-m', "feat: init $& and $' edge case"], dir);

    // 连续跑两次 snapshot：第二次跑时 HANDOFF.md 已被修改，但代码改动数仍应为 0
    const s1 = runCli(['snapshot', dir]);
    assert.strictEqual(s1.status, 0);
    assert.strictEqual(s1.stdout, '');

    const s2 = runCli(['snapshot', dir]);
    assert.strictEqual(s2.status, 0);
    const handoff = fs.readFileSync(path.join(dir, 'HANDOFF.md'), 'utf8');
    assert.ok(handoff.includes("feat: init $& and $' edge case"), 'commit 中的 $&/$ 不应被展开破坏');
    assert.ok(handoff.includes('0 个代码文件（工作区干净）'), '不应把 HANDOFF.md 自动快照算作代码未提交改动');

    // 新增真实代码文件后再跑 snapshot，应精确计数 1 个文件
    fs.writeFileSync(path.join(dir, 'app.js'), 'console.log(1);\n');
    runCli(['snapshot', dir]);
    const handoff2 = fs.readFileSync(path.join(dir, 'HANDOFF.md'), 'utf8');
    assert.ok(handoff2.includes('1 个文件'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('check --strict 精确匹配根目录未提交文件且按问题返回退出码', () => {
  const dir = makeTempDir('cb-check-');
  try {
    runGit(['init'], dir);
    runGit(['config', 'user.email', 'test@example.com'], dir);
    runGit(['config', 'user.name', 'Test'], dir);
    runCli(['init', dir]);

    // 有占位符 + 未提交，--strict 应返回 1
    const cFail = runCli(['check', dir, '--strict']);
    assert.strictEqual(cFail.status, 1);

    // 填完占位符并提交三件套，再在子目录放一个未追踪的 docs/AGENTS.md（不应误判根目录）
    const agentsPath = path.join(dir, 'AGENTS.md');
    fs.writeFileSync(agentsPath, fs.readFileSync(agentsPath, 'utf8').replace(/【占位[：:][^】]*】/g, '已填写'));
    runGit(['add', 'AGENTS.md', 'TASKS.md', 'HANDOFF.md'], dir);
    runGit(['commit', '-m', 'chore: add baton files'], dir);
    fs.mkdirSync(path.join(dir, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'docs', 'AGENTS.md'), '# sub\n');

    const cOk = runCli(['check', dir, '--strict']);
    assert.strictEqual(cOk.status, 0, cOk.stdout + cOk.stderr);
    assert.ok(cOk.stdout.includes('一切正常'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('hook install/uninstall 自动建父目录并支持 zcode 与 claude 双引擎幂等操作', () => {
  const dir = makeTempDir('cb-hook-');
  try {
    // 1. ZCode（父目录尚不存在）
    const zCfg = path.join(dir, 'nested', 'zcode', 'config.json');
    const r1 = runCli(['hook', 'install'], { env: { CODEBATON_CONFIG: zCfg } });
    assert.strictEqual(r1.status, 0, r1.stderr);
    const parsedZ = JSON.parse(fs.readFileSync(zCfg, 'utf8'));
    assert.strictEqual(parsedZ.hooks.enabled, true);
    assert.strictEqual(parsedZ.hooks.events.Stop.length, 1);

    // 幂等再安装一次仍为 1 条
    runCli(['hook', 'install'], { env: { CODEBATON_CONFIG: zCfg } });
    const parsedZ2 = JSON.parse(fs.readFileSync(zCfg, 'utf8'));
    assert.strictEqual(parsedZ2.hooks.events.Stop.length, 1);

    const ru = runCli(['hook', 'uninstall'], { env: { CODEBATON_CONFIG: zCfg } });
    assert.strictEqual(ru.status, 0);
    const parsedZ3 = JSON.parse(fs.readFileSync(zCfg, 'utf8'));
    assert.strictEqual(parsedZ3.hooks.events.Stop, undefined);

    // 2. Claude Code（保留已有钩子 + 幂等安装/卸载）
    const cCfg = path.join(dir, 'claude', 'settings.json');
    fs.mkdirSync(path.dirname(cCfg), { recursive: true });
    fs.writeFileSync(cCfg, JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo keep-me' }] }] } }));
    const rc1 = runCli(['hook', 'install', '--target', 'claude'], { env: { CODEBATON_CONFIG: cCfg } });
    assert.strictEqual(rc1.status, 0, rc1.stderr);
    const parsedC = JSON.parse(fs.readFileSync(cCfg, 'utf8'));
    assert.strictEqual(parsedC.hooks.Stop.length, 2);

    const rc2 = runCli(['hook', 'uninstall', '--target', 'claude'], { env: { CODEBATON_CONFIG: cCfg } });
    assert.strictEqual(rc2.status, 0);
    const parsedC2 = JSON.parse(fs.readFileSync(cCfg, 'utf8'));
    assert.strictEqual(parsedC2.hooks.Stop.length, 1);
    assert.strictEqual(parsedC2.hooks.Stop[0].hooks[0].command, 'echo keep-me');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (!process.exitCode) {
  console.log(`\nALL ${passed} TESTS PASSED`);
}
