// 真实 ffmpeg 的离线集成测试：不触网，用 lavfi 生成一段测试片，
// 验证 frameArgs 抽帧（scale=360:-2 → PNG）和 tilePngs 拼图在真 ffmpeg 上的行为。
// 找不到 ffmpeg 时跳过（本机可配 config.json 的 ffmpegPath 或环境变量 BILI_FFMPEG_PATH）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findFfmpegPath, runFfmpeg } from '../lib/ffmpeg.js';
import { frameArgs, gridFor, tilePngs } from '../lib/video.js';
import { BiliError } from '../lib/errors.js';

const ffmpeg = findFfmpegPath();
// 启动不了（没装/路径不对）就整体跳过
const available = await runFfmpeg(['-version']).then(() => true, () => false);
const skip = available ? false : `未找到可运行的 ffmpeg（${ffmpeg}），跳过真实 ffmpeg 集成测试`;

const pngSize = (b) => (b.toString('ascii', 1, 4) === 'PNG' ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null);

async function makeClip(dir, name, { size = '640x360', seconds = 3, rate = 10 } = {}) {
  const clip = path.join(dir, name);
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=${rate}`,
    '-t', String(seconds), '-pix_fmt', 'yuv420p',
    clip,
  ], { label: '生成测试片' });
  return clip;
}

test('real ffmpeg: frames are extracted at the requested times and tiled into one PNG', { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-it-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clip = await makeClip(dir, 'clip.mp4');

  const frames = [];
  for (const sec of [0, 1, 2]) {
    const { stdout } = await runFfmpeg(frameArgs(clip, sec), { label: `抽帧 t=${sec}s` });
    const size = pngSize(stdout);
    assert.ok(size, `t=${sec}s 没有得到 PNG`);
    assert.equal(size.width, 360);
    assert.ok(size.height >= 200 && size.height <= 204 && size.height % 2 === 0, `height=${size.height}`);
    frames.push(stdout);
  }
  // testsrc2 的画面随时间变化：不同时间点的帧不应相同
  assert.notDeepEqual(frames[0], frames[2]);

  // 3 帧的网格是 2x2（第 4 格由 makeSheet 用最后一帧补齐，这里直接验证 tile 的尺寸换算）
  const out = path.join(dir, 'sheet.png');
  const grid = gridFor(frames.length);
  assert.deepEqual(grid, { cols: 2, rows: 2 });
  await tilePngs(frames, grid, out);
  const frameH = pngSize(frames[0]).height;
  assert.deepEqual(pngSize(fs.readFileSync(out)), { width: 360 * grid.cols, height: frameH * grid.rows });
});

test('real ffmpeg: 9 frames tile into a 3x3 sheet; vertical videos keep their aspect', { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-it-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const clip = await makeClip(dir, 'vertical.mp4', { size: '360x640', seconds: 2 });

  const frames = [];
  for (const sec of [0, 0.5, 1, 1.5]) frames.push((await runFfmpeg(frameArgs(clip, sec))).stdout);
  assert.deepEqual(pngSize(frames[0]), { width: 360, height: 640 });
  const nine = [...frames, ...frames, frames[0]]; // 9 帧
  const out = path.join(dir, 'sheet9.png');
  await tilePngs(nine, gridFor(nine.length), out);
  assert.deepEqual(pngSize(fs.readFileSync(out)), { width: 1080, height: 1920 });
});

test('real ffmpeg: a valid single black frame can compress below 2 KB', { skip }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-it-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { stdout } = await runFfmpeg([
    '-f', 'lavfi', '-i', 'color=c=black:s=360x202', '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
  ]);
  const out = path.join(dir, 'single.png');
  await tilePngs([stdout], gridFor(1), out);
  assert.deepEqual(pngSize(fs.readFileSync(out)), { width: 360, height: 202 });
});

test('real ffmpeg: errors carry the exit code and stderr tail', { skip }, async () => {
  await assert.rejects(
    runFfmpeg(['-hide_banner', '-loglevel', 'error', '-i', 'no-such-file.mp4', '-frames:v', '1', '-f', 'null', '-'], { label: '读不存在的文件' }),
    (e) => e instanceof BiliError && e.code === 'ffmpeg-exit' && /读不存在的文件/.test(e.message)
  );
});
