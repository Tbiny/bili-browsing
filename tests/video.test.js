import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cleanupStaleTempFiles, frameArgs, gridFor, makeSheet, pickPoints, streamHeaders } from '../lib/video.js';
import { BiliError } from '../lib/errors.js';

// 带合法签名和 IHDR 尺寸的最小 PNG 头（33 字节），足够让 pngSize 读出宽高
function fakePng(w = 360, h = 202, tag = 0) {
  const b = Buffer.alloc(33, tag);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'ascii');
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

test('gridFor: chooses grid from frame count', () => {
  assert.deepEqual(gridFor(9), { cols: 3, rows: 3 });
  assert.deepEqual(gridFor(6), { cols: 3, rows: 2 });
  assert.deepEqual(gridFor(5), { cols: 3, rows: 2 });
  assert.deepEqual(gridFor(2), { cols: 2, rows: 1 });
  assert.deepEqual(gridFor(1), { cols: 1, rows: 1 });
  assert.deepEqual(gridFor(25), { cols: 5, rows: 5 });
  assert.deepEqual(gridFor(7), { cols: 3, rows: 3 }); // 2 个空位由最后一帧补齐
});

test('pickPoints: normal video keeps requested distinct count', () => {
  const p = pickPoints(26, 9);
  assert.equal(p.length, 9);
  assert.equal(new Set(p).size, 9);
  assert.ok(p.every((s, i) => s >= 0 && s <= 25 && (i === 0 || s > p[i - 1])));
});

test('pickPoints: short video dedupes; count=1 returns one middle-ish frame', () => {
  assert.deepEqual(pickPoints(5, 9), [0, 1, 2, 3]);
  assert.deepEqual(pickPoints(60, 1), [30]);
  assert.deepEqual(pickPoints(1, 1), [0]);
});

test('pickPoints: keeps at least 1s away from the reported end (API duration is rounded up)', () => {
  // 实测：API 报 12s 的视频，真实流只有 11.00s，t=11 抽不到帧
  assert.ok(Math.max(...pickPoints(12, 9)) <= 10);
  for (const dur of [3, 4, 5, 12, 30, 1170, 143894]) {
    const pts = pickPoints(dur, 9);
    assert.ok(pts.every((p) => p >= 0 && p <= Math.max(0, dur - 2)), `${dur}: ${pts}`);
  }
});

test('pickPoints/gridFor reject invalid counts', () => {
  for (const bad of [0, -1, 26, 1.5, '9']) {
    assert.throws(
      () => pickPoints(60, bad),
      (e) => e instanceof BiliError && e.code === 'bad-count'
    );
    assert.throws(
      () => gridFor(bad),
      (e) => e instanceof BiliError && e.code === 'bad-count'
    );
  }
});

test('pickPoints: rejects unusable durations instead of emitting NaN timestamps', () => {
  for (const bad of [NaN, undefined, null, 0, -5, '60', Infinity]) {
    assert.throws(() => pickPoints(bad, 9), (e) => e instanceof BiliError && e.code === 'bad-duration', String(bad));
  }
  // sub-second clips still get one valid point
  assert.deepEqual(pickPoints(0.4, 9), [0]);
});

test('frameArgs: -headers goes before -i (otherwise the CDN answers 403)', () => {
  const args = frameArgs('https://c.bilivideo.com/v.m4s', 141, { headers: 'Referer: x\r\n\r\n' });
  assert.ok(args.indexOf('-headers') < args.indexOf('-i'));
  assert.equal(args[args.indexOf('-ss') + 1], '141');
  assert.equal(args[args.indexOf('-i') + 1], 'https://c.bilivideo.com/v.m4s');
  assert.equal(args[args.indexOf('-vf') + 1], 'scale=360:-2');
  assert.deepEqual(args.slice(-3), ['-c:v', 'png', 'pipe:1']);
  // 本地文件不需要 headers
  assert.equal(frameArgs('clip.mp4', 0).includes('-headers'), false);
  assert.match(streamHeaders(), /^Referer: https:\/\/www\.bilibili\.com\/\r\nUser-Agent: .+\r\n\r\n$/);
});

// ---- makeSheet：注入抓帧 / 黑帧 / 拼图三个步骤，离线验证编排逻辑 ----
const info = { duration_sec: 100, title: 't', up: 'u', pages_count: 1 };
const play = { video: 'https://a.bilivideo.com/v.m4s', videoBackups: ['https://b.bilivideo.com/v.m4s'], quality: 'DASH 360p' };

function harness(frameResults) {
  const log = { urls: null, points: null, black: 0, blackSize: null, tiled: null };
  const deps = {
    grab: async (urls, points) => {
      log.urls = urls;
      log.points = points;
      return frameResults(points);
    },
    black: async (size) => {
      log.black++;
      log.blackSize = size;
      return fakePng(size.width, size.height, 9);
    },
    tile: async (pngs, grid, outPath) => {
      log.tiled = { pngs, grid, outPath };
    },
  };
  return { log, deps };
}

test('makeSheet: all frames OK → 3x3 sheet, candidates and points passed down', async () => {
  const { log, deps } = harness((points) => points.map((_, i) => ({ png: fakePng(360, 202, i) })));
  const r = await makeSheet('BV1pEwvevEYU', { info, play, ...deps });
  assert.equal(r.framesOk, 9);
  assert.equal(r.framesTotal, 9);
  assert.equal(r.framesError, null);
  assert.equal(r.grid, '3x3');
  assert.equal(r.quality, 'DASH 360p');
  assert.ok(r.sheetPath.endsWith('bili-sheet-BV1pEwvevEYU.png'));
  assert.deepEqual(r.points, pickPoints(100, 9));
  assert.deepEqual(log.urls, [play.video, ...play.videoBackups]);
  assert.equal(log.black, 0);
  assert.equal(log.tiled.pngs.length, 9);
  assert.deepEqual(log.tiled.grid, { cols: 3, rows: 3 });
  assert.equal(log.tiled.outPath, r.sheetPath);
});

test('makeSheet: failed frames become one shared black placeholder and the reason is reported', async () => {
  const { log, deps } = harness((points) => points.map((_, i) => (
    i % 3 === 0 ? { error: `ffmpeg 抽帧 t=${points[i]}s 退出码 1：Server returned 403 Forbidden` } : { png: fakePng(360, 202, i) }
  )));
  const r = await makeSheet('BV1pEwvevEYU', { info, play, ...deps });
  assert.equal(r.framesOk, 6);
  assert.match(r.framesError, /^3 帧失败：.*403 Forbidden/);
  assert.equal(log.black, 1); // 黑帧只生成一次、三处共用
  assert.deepEqual(log.blackSize, { width: 360, height: 202 });
  assert.equal(log.tiled.pngs.length, 9);
  // 假 PNG 的第 24 字节是标记位：正常帧 0-8，黑帧 9
  const placeholders = log.tiled.pngs.filter((p) => p[24] === 9);
  assert.equal(placeholders.length, 3);
  assert.equal(new Set(placeholders).size, 1);
});

test('makeSheet: every frame failing is an error that carries the last reason', async () => {
  const { log, deps } = harness((points) => points.map((sec) => ({ error: `ffmpeg 抽帧 t=${sec}s 无画面输出（ffmpeg 退出码 0）` })));
  await assert.rejects(
    makeSheet('BV1pEwvevEYU', { info, play, ...deps }),
    (e) => e instanceof BiliError && e.code === 'no-frames' && /抽帧全部失败/.test(e.message) && /t=95s 无画面输出/.test(e.message)
  );
  assert.equal(log.tiled, null);
  assert.equal(log.black, 0);
});

test('makeSheet: fewer frames than slots are padded with the last frame', async () => {
  const { log, deps } = harness((points) => points.map((_, i) => ({ png: fakePng(360, 202, i) })));
  await makeSheet('BV1pEwvevEYU', { count: 5, info, play, ...deps });
  assert.equal(log.points.length, 5);
  assert.deepEqual(log.tiled.grid, { cols: 3, rows: 2 });
  assert.equal(log.tiled.pngs.length, 6);
  assert.equal(log.tiled.pngs[5], log.tiled.pngs[4]);
});

test('makeSheet: invalid inputs fail before any frame is grabbed', async () => {
  const { log, deps } = harness(() => { throw new Error('must not be called'); });
  await assert.rejects(makeSheet('BV1pEwvevEYU', { info, play: { video: '' }, ...deps }), /没有可用的视频流地址/);
  await assert.rejects(makeSheet('BV1pEwvevEYU', { count: 0, info, play, ...deps }), (e) => e.code === 'bad-count');
  await assert.rejects(makeSheet('BV1pEwvevEYU', { info: { duration_sec: NaN }, play, ...deps }), (e) => e.code === 'bad-duration');
  assert.equal(log.urls, null);
});

test('cleanupStaleTempFiles: removes only this tool\'s old temp files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-cleanup-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const old = new Date(Date.now() - 48 * 3600 * 1000);
  const files = {
    'bili-sheet-BV1old.png': old,
    'bili-asr-BV1old-1234.wav': old,
    'bili-sheet-BV1old.png.bak': old,   // 扩展名不符
    'other-1.png': old,                 // 不是本工具的文件
    'bili-sheet-BV1new.png': new Date(), // 还新
  };
  for (const [name, mtime] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), 'x');
    fs.utimesSync(path.join(dir, name), mtime, mtime);
  }
  fs.mkdirSync(path.join(dir, 'bili-sheet-dir.png')); // 同名前缀的目录不碰

  assert.equal(cleanupStaleTempFiles(dir), 2);
  assert.deepEqual(fs.readdirSync(dir).sort(), [
    'bili-sheet-BV1new.png', 'bili-sheet-BV1old.png.bak', 'bili-sheet-dir.png', 'other-1.png',
  ]);
  // 目录不存在 / 无权读取：静默返回 0
  assert.equal(cleanupStaleTempFiles(path.join(dir, 'nope')), 0);
});
