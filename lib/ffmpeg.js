// lib/ffmpeg.js — ffmpeg 定位与进程调用（video.js / asr.js 共用）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { BiliError } from './errors.js';
import { PROJECT_ROOT, getConfig } from './config.js';

const STDERR_LIMIT = 20000;

export const FFMPEG_NOT_FOUND =
  '未找到 ffmpeg：本包应自带 @ffmpeg-installer/ffmpeg（重装即可恢复）；也可在 config.json / BILI_FFMPEG_PATH 指定 ffmpegPath，或把 ffmpeg 放到 PATH';

let bundledFfmpegChecked = false;
let bundledFfmpeg = null;

// 打包进 npm 依赖的 ffmpeg（@ffmpeg-installer/ffmpeg 会按平台自动装好二进制，无需用户手动安装）
function getBundledFfmpegPath() {
  if (bundledFfmpegChecked) return bundledFfmpeg;
  bundledFfmpegChecked = true;
  try {
    const require = createRequire(import.meta.url);
    const mod = require('@ffmpeg-installer/ffmpeg');
    const candidate = typeof mod === 'string' ? mod : (mod?.path || mod?.default?.path);
    if (typeof candidate === 'string' && candidate.trim()) bundledFfmpeg = candidate;
  } catch {}
  return bundledFfmpeg;
}

// 解析顺序：显式配置（config.json / BILI_FFMPEG_PATH）→ 项目内 tools/ffmpeg(.exe) → 包内依赖自带 → PATH 里的 ffmpeg。
// 返回的是候选路径；配置的路径不存在时继续往后找，最终找不到会在启动时给出明确提示。
export function findFfmpegPath({ config = getConfig(), platform = process.platform, exists = fs.existsSync } = {}) {
  if (config.ffmpegPath && exists(config.ffmpegPath)) return config.ffmpegPath;
  const local = path.join(PROJECT_ROOT, 'tools', platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
  if (exists(local)) return local;
  const bundled = getBundledFfmpegPath();
  if (bundled && exists(bundled)) return bundled;
  return 'ffmpeg';
}

// 运行 ffmpeg，stdout 以 Buffer 返回。启动失败 / 非 0 退出 / 超时都转成带 code 的 BiliError，
// 并附上 stderr 末尾，方便定位（抽帧失败最常见的原因是 CDN 403/超时）。
//   label：写进错误信息里的一段描述（如「抽帧 t=141s」）
//   input：可选，写入 stdin 后关闭（拼图阶段用管道喂 PNG 帧）
//   ffmpegPath：可注入（测试时指向一个假 ffmpeg 脚本）
export function runFfmpeg(args, { timeoutMs = 90000, label = '', input, ffmpegPath = findFfmpegPath() } = {}) {
  return new Promise((resolve, reject) => {
    const what = label ? `ffmpeg ${label}` : 'ffmpeg';
    const child = spawn(ffmpegPath, args, { windowsHide: true });
    const chunks = [];
    let stderr = '';
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new BiliError(`${what} 超时（${timeoutMs}ms）`, 'ffmpeg-timeout'));
    }, timeoutMs);

    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => {
      stderr = (stderr + c.toString()).slice(-STDERR_LIMIT);
    });
    // ffmpeg 提前退出后 stdin 可能触发 error（EPIPE）；真正的原因由下面的退出码给出，这里只保证它不冒泡成未捕获异常
    child.stdin.on('error', () => {});
    child.on('error', (e) => finish(reject, new BiliError(
      e.code === 'ENOENT' ? FFMPEG_NOT_FOUND : `${what} 启动失败：${e.message}`,
      'ffmpeg-spawn'
    )));
    child.on('close', (code) => {
      if (code === 0) return finish(resolve, { stdout: Buffer.concat(chunks), stderr });
      const detail = stderr.trim().slice(-400);
      finish(reject, new BiliError(`${what} 退出码 ${code}${detail ? `：${detail}` : ''}`, 'ffmpeg-exit'));
    });

    if (input) child.stdin.end(input);
  });
}
