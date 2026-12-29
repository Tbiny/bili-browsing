import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CONFIG_PATH, DEFAULTS, PROJECT_ROOT, loadConfig } from '../lib/config.js';

// 占位值，不是真实 cookie
const FILE_COOKIE = 'placeholder-file-cookie-not-usable';
const ENV_COOKIE = 'placeholder-env-cookie-not-usable';

function load(content, env = {}) {
  const warns = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cfg-'));
  const file = path.join(dir, 'config.json');
  if (content !== undefined) fs.writeFileSync(file, content, 'utf8');
  try {
    const cfg = loadConfig({ file, env, warn: (m) => warns.push(m) });
    return { cfg, warns };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('config: defaults when there is no file, and no warnings', () => {
  const { cfg, warns } = load(undefined);
  assert.deepEqual(cfg, { sessdata: '', buvid3: '', userAgent: '', ffmpegPath: '', modelDir: '', asrThreads: 2 });
  assert.deepEqual(warns, []);
  assert.equal(DEFAULTS.asrThreads, 2);
});

test('config: fields from file, "_"-prefixed comment keys are silent', () => {
  const { cfg, warns } = load(JSON.stringify({ _说明: '给人看的', sessdata: FILE_COOKIE, asrThreads: 4, buvid3: 'fixed-buvid' }));
  assert.equal(cfg.sessdata, FILE_COOKIE);
  assert.equal(cfg.buvid3, 'fixed-buvid');
  assert.equal(cfg.asrThreads, 4);
  assert.deepEqual(warns, []);
});

test('config: environment variables override the file', () => {
  const { cfg } = load(JSON.stringify({ sessdata: FILE_COOKIE, ffmpegPath: '/from/file' }), {
    BILI_SESSDATA: ENV_COOKIE,
    BILI_FFMPEG_PATH: '/from/env',
    BILI_MODEL_DIR: '/models/env',
  });
  assert.equal(cfg.sessdata, ENV_COOKIE);
  assert.equal(cfg.ffmpegPath, '/from/env');
  assert.equal(cfg.modelDir, '/models/env');
});

test('config: empty environment variables are ignored', () => {
  const { cfg } = load(JSON.stringify({ sessdata: FILE_COOKIE }), { BILI_SESSDATA: '' });
  assert.equal(cfg.sessdata, FILE_COOKIE);
});

test('config: broken JSON is reported instead of silently ignored', () => {
  const { cfg, warns } = load('{"sessdata": "x", ');
  assert.equal(cfg.sessdata, '');
  assert.equal(warns.length, 1);
  assert.match(warns[0], /不是合法 JSON/);
});

test('config: diagnostics never echo malformed cookie or thread values', () => {
  const malformed = load('{"sessdata": DEMO_SECRET}');
  assert.match(malformed.warns.join(' '), /不是合法 JSON/);
  assert.doesNotMatch(malformed.warns.join(' '), /DEMO/);
  for (const raw of ['DEMO_SECRET', true, [4], { toString: null }]) {
    const { cfg, warns } = load(JSON.stringify({ asrThreads: raw }));
    assert.equal(cfg.asrThreads, 2);
    assert.match(warns.join(' '), /asrThreads/);
    assert.doesNotMatch(warns.join(' '), /DEMO/);
  }
});

test('config: non-object top level, unknown keys and wrong types produce warnings', () => {
  assert.match(load('[1,2]').warns.join('\n'), /顶层必须是 JSON 对象/);
  assert.match(load('null').warns.join('\n'), /顶层必须是 JSON 对象/);

  const { cfg, warns } = load(JSON.stringify({ typoKey: 1, sessdata: 123, asrThreads: 0, userAgent: 'a\u0000b' }));
  assert.equal(cfg.sessdata, '');
  assert.equal(cfg.userAgent, '');
  assert.equal(cfg.asrThreads, 2);
  assert.match(warns.join('\n'), /未知字段 "typoKey"/);
  assert.match(warns.join('\n'), /asrThreads 必须是 1-64/);
  assert.match(warns.join('\n'), /sessdata 必须是字符串/);
});

test('config: asrThreads may come as a numeric string, modelDir relative is kept as given', () => {
  const { cfg, warns } = load(JSON.stringify({ asrThreads: '8', modelDir: ' models/x ' }));
  assert.equal(cfg.asrThreads, 8);
  assert.equal(cfg.modelDir, 'models/x');
  assert.deepEqual(warns, []);
});

test('config: cookie values are trimmed and a "SESSDATA=" prefix is stripped', () => {
  const { cfg, warns } = load(JSON.stringify({ sessdata: '  SESSDATA=placeholder-not-a-real-cookie  ' }));
  assert.equal(cfg.sessdata, 'placeholder-not-a-real-cookie');
  assert.deepEqual(warns, []);
});

test('config: a cookie value that would break the Cookie header is dropped', () => {
  // 粘贴了整段 cookie（含分号）→ 丢掉 sessdata 而不是让每个请求都因非法 header 失败
  const { cfg, warns } = load(JSON.stringify({ sessdata: 'a=1; bili_jct=xyz' }));
  assert.equal(cfg.sessdata, '');
  assert.match(warns.join('\n'), /sessdata .*已忽略/);
});

test('config: UTF-8 BOM is tolerated', () => {
  const { cfg, warns } = load('\uFEFF' + JSON.stringify({ sessdata: FILE_COOKIE }));
  assert.equal(cfg.sessdata, FILE_COOKIE);
  assert.deepEqual(warns, []);
});

test('config: unreadable path is reported', () => {
  const warns = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cfg-'));
  try {
    // 目录而不是文件：readFileSync 抛 EISDIR（非 ENOENT）
    loadConfig({ file: dir, env: {}, warn: (m) => warns.push(m) });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(warns.length, 1);
  assert.match(warns[0], /读取失败/);
});

test('config: default locations point into the project root', () => {
  assert.equal(CONFIG_PATH, path.join(PROJECT_ROOT, 'config.json'));
  assert.equal(path.dirname(CONFIG_PATH), PROJECT_ROOT);
});
