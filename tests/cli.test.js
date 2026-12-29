import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../cli.js';
import { isMain } from '../lib/entry.js';
import { BiliError } from '../lib/errors.js';
import { MODEL_FILES } from '../lib/model.js';

const CLI = fileURLToPath(new URL('../cli.js', import.meta.url));

// 用当前 node 运行 cli.js（参数数组，不经过 shell），收集 stdout/stderr 和退出码
function run(args, { env = process.env, entry = CLI } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { windowsHide: true, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

test('parseArgs: commands, values and flags', () => {
  assert.deepEqual(parseArgs(['watch', 'BV1pEwvevEYU', '--no-asr', '--frames', '4', '--asr-min', '3']), {
    _: ['watch', 'BV1pEwvevEYU'], frames: 4, noAsr: true, asrMin: 3,
  });
  assert.deepEqual(parseArgs(['search', '机甲 测试', '--page', '2', '--order', 'click']), {
    _: ['search', '机甲 测试'], page: 2, order: 'click',
  });
  assert.deepEqual(parseArgs(['info', 'BV1pEwvevEYU']), { _: ['info', 'BV1pEwvevEYU'] });
});

test('parseArgs: unknown options, missing values and bad numbers are errors', () => {
  const isUsage = (e) => e instanceof BiliError && e.code === 'bad-args' && /用法/.test(e.message);
  assert.throws(() => parseArgs(['watch', 'BV1pEwvevEYU', '--asar']), (e) => isUsage(e) && /未知参数 --asar/.test(e.message));
  assert.throws(() => parseArgs(['search', 'x', '--page']), (e) => isUsage(e) && /--page 缺少取值/.test(e.message));
  assert.throws(() => parseArgs(['search', 'x', '--page', 'abc']), /--page 必须是 >= 1 的整数/);
  assert.throws(() => parseArgs(['search', 'x', '--page', '1.5']), /--page 必须是 >= 1 的整数/);
  assert.throws(() => parseArgs(['watch', 'BV1pEwvevEYU', '--frames', '0']), /--frames 必须是 >= 1 的整数/);
  assert.throws(() => parseArgs(['watch', 'BV1pEwvevEYU', '--frames', '26']), /--frames 必须是 1-25 的整数/);
  // --no-asr 是开关，不吞下一个 token
  assert.deepEqual(parseArgs(['watch', '--no-asr', 'BV1pEwvevEYU']), { _: ['watch', 'BV1pEwvevEYU'], noAsr: true });
});

test('cli: --help / -h print usage and exit 0', async () => {
  for (const flag of ['--help', '-h']) {
    const r = await run([flag]);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /用法:/);
    assert.match(r.stdout, /--frames 1-25/);
    assert.match(r.stdout, /--order pubdate\|click\|stow/);
  }
});

test('cli: npm bin symlinks run the entry point', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili bin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const entry = path.join(dir, 'dsh-bili');
  fs.symlinkSync(CLI, entry);
  assert.equal(isMain({ filename: CLI }, entry), true); // Node 24.0 / 24.1
  assert.equal(isMain({ filename: CLI }, import.meta.filename), false);
  assert.equal(isMain({ filename: CLI }, path.join(dir, 'missing')), false);
  const help = await run(['--help'], { entry });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /用法:/);
  const bad = await run(['info', 'invalid'], { entry });
  assert.equal(bad.status, 1);
  assert.equal(JSON.parse(bad.stdout).code, 'bad-bvid');
});

test('doctor: missing explicit config and disabled downloads give actionable warnings', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili doctor-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const r = await run(['doctor'], {
    env: { ...process.env, BILI_CONFIG_PATH: path.join(dir, 'missing.json'),
      BILI_MODEL_DIR: dir, BILI_NO_AUTO_DOWNLOAD: '1' },
  });
  assert.equal(r.status, 1);
  const out = JSON.parse(r.stdout);
  assert.match(out.hint, /BILI_NO_AUTO_DOWNLOAD=1/);
  assert.match(out.hint, /setup/);
  assert.match(r.stderr, /BILI_CONFIG_PATH/);
});

test('cli: no command, unknown command and unknown option exit 1 with JSON errors', async () => {
  const cases = [
    [[], /缺少命令/],
    [['frobnicate'], /未知命令 frobnicate/],
    [['search', 'x', '--bogus'], /未知参数 --bogus/],
    [['watch'], /用法: node cli\.js watch <bvid>/],
  ];
  for (const [args, re] of cases) {
    const r = await run(args);
    assert.equal(r.status, 1, args.join(' '));
    const out = JSON.parse(r.stdout);
    assert.match(out.error, re);
    assert.equal(out.code, 'bad-args');
    assert.equal(out.stack, undefined); // 默认不带堆栈
  }
});

test('cli: invalid bvid fails locally with a JSON error (no network needed)', async () => {
  const r = await run(['info', 'not-a-bvid']);
  assert.equal(r.status, 1);
  assert.deepEqual(JSON.parse(r.stdout), { error: 'bvid 格式不对: not-a-bvid', code: 'bad-bvid' });
});

test('cli: BILI_DEBUG attaches the stack to errors', async () => {
  const r = await run(['info', 'nope'], { env: { ...process.env, BILI_DEBUG: '1' } });
  const out = JSON.parse(r.stdout);
  assert.equal(out.code, 'bad-bvid');
  assert.match(out.stack, /BiliError/);
});

test('cli doctor: a wrong-size model file makes the model not ready', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-doctor-'));
  try {
    fs.writeFileSync(path.join(dir, 'model.int8.onnx'), Buffer.alloc(9));
    const tokens = MODEL_FILES.find((f) => f.name === 'tokens.txt');
    fs.writeFileSync(path.join(dir, 'tokens.txt'), Buffer.alloc(tokens.size));
    const r = await run(['doctor'], {
      env: { ...process.env, BILI_MODEL_DIR: dir, BILI_CONFIG_PATH: path.join(dir, 'no-config.json') },
    });
    const out = JSON.parse(r.stdout);
    assert.equal(out.modelOk, false);
    assert.equal(out.modelFiles['model.int8.onnx'], false);
    assert.equal(out.modelFiles['tokens.txt'], true);
    assert.equal(out.ok, false);
    assert.equal(r.status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('cli.js can be imported without running main', () => {
  // 本文件 import 了 cli.js：如果它 import 时就执行 main，上面这些用例根本跑不到
  assert.equal(typeof parseArgs, 'function');
});
