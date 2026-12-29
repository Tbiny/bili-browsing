// lib/video.js — 抽帧拼图：ffmpeg 从 DASH 网络流按时间点直接拉帧（不下载整段），
// 每帧各自 scale=360:-2，按实际帧数选择 tile 网格拼成一张总览图。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BiliError, assertStreamUrl, UA } from './http.js';
import { getVideoInfo, getPlayUrls } from './bili.js';
import { runFfmpeg } from './ffmpeg.js';

export const MIN_FRAMES = 1;
export const MAX_FRAMES = 25;
export const FRAME_WIDTH = 360;
export const FRAME_TIMEOUT_MS = 30000;
export const FRAME_PHASE_TIMEOUT_MS = 300000;
const LOCAL_FFMPEG_TIMEOUT_MS = 60000;
// 总览图要留给读图工具打开，不能用完即删；只清理超过这个时长的遗留临时文件
const STALE_TEMP_MS = 24 * 60 * 60 * 1000;
const TEMP_PATTERNS = [/^bili-sheet-[A-Za-z0-9]+\.png$/, /^bili-asr-[A-Za-z0-9-]+\.wav$/];
const NO_FRAME_MARK = '无画面输出';

function even(n) {
  return Math.max(2, 2 * Math.round(n / 2));
}

export function validateCount(count) {
  if (!Number.isInteger(count) || count < MIN_FRAMES || count > MAX_FRAMES) {
    throw new BiliError(`frames 必须是 ${MIN_FRAMES}-${MAX_FRAMES} 的整数（收到：${count}）`, 'bad-count');
  }
}

// 实际帧数 → 网格（cols 尽量接近 sqrt，空位用最后一帧补齐）
export function gridFor(count) {
  validateCount(count);
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  return { cols, rows };
}

// 选时间点：跳过片头 5%，均匀铺满到 95%，且距结尾至少 1 秒；短于帧数的视频会去重到更少的点。
// 接口给的时长按秒取整，可能比真实流长近 1 秒（实测 API 报 12s 的流只有 11.00s），
// 最后一个点贴着「时长-1」会落到流末尾之外、抽不到帧。
export function pickPoints(durationSec, count = 9) {
  validateCount(count);
  if (typeof durationSec !== 'number' || !Number.isFinite(durationSec) || durationSec <= 0) {
    throw new BiliError(`视频时长无效，无法选点（收到：${durationSec}）`, 'bad-duration');
  }
  const dur = Math.max(1, Math.floor(durationSec));
  if (count === 1) return [Math.min(dur - 1, Math.max(0, Math.floor(dur / 2)))];
  const start = Math.min(2, dur * 0.05);
  const last = Math.max(0, dur - 2);
  const end = Math.max(start + 1, Math.min(dur * 0.95, last));
  const pts = [];
  for (let i = 0; i < count; i++) {
    pts.push(Math.min(last, Math.round(start + ((end - start) * i) / (count - 1))));
  }
  return [...new Set(pts)];
}

function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24 || buf.toString('ascii', 1, 4) !== 'PNG') return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

// CDN 需要 Referer/UA；注意 -headers 必须放在 -i 之前，否则只作用于输出端，CDN 会 403
export function streamHeaders() {
  return `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n\r\n`;
}

// 单帧抽取的 ffmpeg 参数：输入可以是网络流，也可以是本地文件（离线测试用）
export function frameArgs(input, sec, { headers = '' } = {}) {
  const args = ['-hide_banner', '-loglevel', 'error', '-ss', String(sec)];
  if (headers) args.push('-headers', headers);
  args.push('-i', input, '-frames:v', '1', '-vf', `scale=${FRAME_WIDTH}:-2`, '-f', 'image2pipe', '-c:v', 'png', 'pipe:1');
  return args;
}

// 单帧抽取。失败不抛出而是返回 { error }：由上层决定换备用 CDN 重试、补黑帧，并把原因带回给调用方
async function grabFrame(streamUrl, sec, timeoutMs = FRAME_TIMEOUT_MS) {
  const url = await assertStreamUrl(streamUrl);
  const label = `抽帧 t=${sec}s`;
  try {
    const { stdout, stderr } = await runFfmpeg(frameArgs(url, sec, { headers: streamHeaders() }), { timeoutMs, label });
    if (pngSize(stdout)) return { png: stdout };
    // 退出码 0 却没有图：通常是选点越过了流末尾（例如时长与实际流不符）
    const detail = stderr.trim().slice(-200);
    return { error: `${label} ${NO_FRAME_MARK}（ffmpeg 退出码 0）${detail ? `：${detail}` : ''}` };
  } catch (e) {
    return { error: e.message };
  }
}

// 先用主地址把所有点抽一遍，失败的点再逐个换备用 CDN 补一次
async function grabFrames(urls, points) {
  const [primary, ...backups] = urls;
  const deadlineAt = Date.now() + FRAME_PHASE_TIMEOUT_MS;
  const grabOne = async (url, sec) => {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      return { error: `抽帧 t=${sec}s 跳过：整轮抽帧已超过 ${FRAME_PHASE_TIMEOUT_MS / 1000} 秒` };
    }
    return grabFrame(url, sec, Math.min(FRAME_TIMEOUT_MS, remaining));
  };
  const frames = [];
  for (const sec of points) frames.push(await grabOne(primary, sec));
  // 每一帧都是「正常退出但没有画面」：换 CDN 也没用，不必再等
  const allBeyondEnd = frames.every((f) => !f.png && f.error.includes(NO_FRAME_MARK));
  if (!allBeyondEnd) {
    for (let i = 0; i < frames.length && backups.length; i++) {
      for (const url of backups) {
        if (frames[i].png) break;
        frames[i] = await grabOne(url, points[i]);
      }
    }
  }
  return frames;
}

// 与正常帧同尺寸的黑帧，用来占住失败帧的位置
async function makeBlackFrame({ width, height }) {
  const { stdout } = await runFfmpeg([
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `color=c=black:s=${even(width)}x${even(height)}`,
    '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1',
  ], { label: '生成占位黑帧', timeoutMs: LOCAL_FFMPEG_TIMEOUT_MS });
  return stdout;
}

// 拼图：多张 PNG 从管道进，tile=colsxrows 出一张
export async function tilePngs(pngs, grid, outPath) {
  await runFfmpeg([
    '-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'image2pipe', '-framerate', '1', '-c:v', 'png', '-i', 'pipe:0',
    '-vf', `tile=${grid.cols}x${grid.rows}`,
    '-frames:v', '1',
    outPath,
  ], { label: '拼图', input: Buffer.concat(pngs), timeoutMs: LOCAL_FFMPEG_TIMEOUT_MS });
  // 纯色单帧压缩后可能只有几百字节。检查 PNG 尺寸和结束块，不用文件大小猜测。
  const sheet = fs.existsSync(outPath) ? fs.readFileSync(outPath) : null;
  const size = pngSize(sheet);
  if (!size?.width || !size.height || sheet.toString('ascii', sheet.length - 8, sheet.length - 4) !== 'IEND') {
    throw new BiliError('拼图输出异常', 'tile-empty');
  }
}

// 清理之前运行遗留的临时文件（总览图 / 已中断的 wav），只删本工具命名且超过 maxAgeMs 的普通文件
export function cleanupStaleTempFiles(dir = os.tmpdir(), { maxAgeMs = STALE_TEMP_MS, now = Date.now() } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  let removed = 0;
  for (const name of names) {
    if (!TEMP_PATTERNS.some((re) => re.test(name))) continue;
    const file = path.join(dir, name);
    try {
      const stat = fs.statSync(file);
      if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) {
        fs.unlinkSync(file);
        removed++;
      }
    } catch {
      // 被占用或刚被别的进程删掉：忽略
    }
  }
  return removed;
}

// 主入口：bvid → 总览图（默认 9 帧 3x3；可传 info/play 复用已取到的视频信息）。
// grab/black/tile 是内部步骤，可注入以便离线测试。
export async function makeSheet(bvid, { count = 9, info, play, grab = grabFrames, black = makeBlackFrame, tile = tilePngs } = {}) {
  validateCount(count);
  if (!info) info = await getVideoInfo(bvid);
  if (!play) play = await getPlayUrls(bvid, info.cid);
  if (!play.video) throw new BiliError('没有可用的视频流地址');
  const points = pickPoints(info.duration_sec, count);

  const grabbed = await grab([play.video, ...(play.videoBackups || [])], points);
  const okFrames = grabbed.filter((f) => f.png).map((f) => f.png);
  if (!okFrames.length) {
    const reason = grabbed[grabbed.length - 1]?.error || '未知原因';
    throw new BiliError(`抽帧全部失败（无可用画面）：${reason}`, 'no-frames');
  }
  const failed = grabbed.filter((f) => !f.png);
  let blackFrame = null;
  const frames = [];
  for (const f of grabbed) {
    if (f.png) frames.push(f.png);
    else frames.push(blackFrame ??= await black(pngSize(okFrames[0])));
  }

  const grid = gridFor(frames.length);
  const padded = frames.slice();
  while (padded.length < grid.cols * grid.rows) padded.push(padded[padded.length - 1]);
  const outPath = path.join(os.tmpdir(), `bili-sheet-${bvid}.png`);
  await tile(padded, grid, outPath);

  return {
    info,
    sheetPath: outPath,
    points,
    quality: play.quality,
    framesTotal: points.length,
    framesOk: okFrames.length,
    framesError: failed.length ? `${failed.length} 帧失败：${failed[0].error}` : null,
    grid: `${grid.cols}x${grid.rows}`,
  };
}
