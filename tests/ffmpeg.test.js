import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FFMPEG_NOT_FOUND, findFfmpegPath, runFfmpeg } from '../lib/ffmpeg.js';
import { BiliError } from '../lib/errors.js';

const FAKE = fileURLToPath(new URL('./fixtures/fake-ffmpeg.js', import.meta.url));

// 用 node 运行假 ffmpeg 脚本；行为通过环境变量传给子进程
async function fake(mode, opts = {}) {
  const prev = process.env.FAKE_FFMPEG_MODE;
  process.env.FAKE_FFMPEG_MODE = mode;
  try {
    return await runFfmpeg([FAKE], { ffmpegPath: process.execPath, ...opts });
  } finally {
    if (prev === undefined) delete process.env.FAKE_FFMPEG_MODE;
    else process.env.FAKE_FFMPEG_MODE = prev;
  }
}

const isBili = (code) => (e) => e instanceof BiliError && e.code === code;

test('runFfmpeg: exit 0 returns stdout as Buffer', async () => {
  const input = Buffer.from('png-bytes\x00\x01');
  const { stdout } = await fake('echo', { input });
  assert.ok(Buffer.isBuffer(stdout));
  assert.deepEqual(stdout, input);
});

test('runFfmpeg: non-zero exit → ffmpeg-exit with label and stderr tail', async () => {
  await assert.rejects(
    fake('fail', { label: '抽帧 t=141s' }),
    (e) => isBili('ffmpeg-exit')(e) && /抽帧 t=141s/.test(e.message) && /退出码 2/.test(e.message) && /403 Forbidden/.test(e.message)
  );
});

test('runFfmpeg: exit 0 without output is not an error here (caller inspects stdout)', async () => {
  const { stdout } = await fake('noframe', { input: Buffer.alloc(10) });
  assert.equal(stdout.length, 0);
});

test('runFfmpeg: a hanging process is killed and reported as ffmpeg-timeout', async () => {
  await assert.rejects(fake('hang', { timeoutMs: 300 }), isBili('ffmpeg-timeout'));
});

test('runFfmpeg: child exiting before reading stdin rejects cleanly (no crash)', async () => {
  // 以前的做法是循环 write 一个已关闭的 stdin；这里保证走的是带退出码的 BiliError
  await assert.rejects(fake('exitnow', { input: Buffer.alloc(2 * 1024 * 1024) }), isBili('ffmpeg-exit'));
});

test('runFfmpeg: missing binary → ffmpeg-spawn with an actionable hint', async () => {
  await assert.rejects(
    runFfmpeg([], { ffmpegPath: path.join(os.tmpdir(), 'no-such-ffmpeg', 'ffmpeg') }),
    (e) => isBili('ffmpeg-spawn')(e) && e.message === FFMPEG_NOT_FOUND
  );
});

test('findFfmpegPath: configured path wins, then tools/ffmpeg(.exe), then PATH', () => {
  const cfg = { ffmpegPath: '/cfg/ffmpeg' };
  const only = (...wanted) => (p) => wanted.some((w) => p === w || p.endsWith(w));
  assert.equal(findFfmpegPath({ config: cfg, exists: only('/cfg/ffmpeg') }), '/cfg/ffmpeg');
  // 配置的路径不存在 → 项目内 tools/
  assert.ok(findFfmpegPath({ config: cfg, platform: 'linux', exists: only(path.join('tools', 'ffmpeg')) }).endsWith(path.join('tools', 'ffmpeg')));
  assert.ok(findFfmpegPath({ config: {}, platform: 'win32', exists: only(path.join('tools', 'ffmpeg.exe')) }).endsWith(path.join('tools', 'ffmpeg.exe')));
  // 都没有 → 交给 PATH
  assert.equal(findFfmpegPath({ config: cfg, platform: 'linux', exists: () => false }), 'ffmpeg');
  assert.equal(findFfmpegPath({ config: {}, platform: 'darwin', exists: () => false }), 'ffmpeg');
});
