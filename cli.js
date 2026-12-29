#!/usr/bin/env node
// cli.js — 命令行入口（也是 MCP 的底层，JSON 输出）
//   node cli.js search <关键词> [--page N] [--order pubdate|click|stow]
//   node cli.js watch <bvid> [--no-asr] [--asr-min N] [--frames 1-25]
//   node cli.js info <bvid>
//   node cli.js setup            # 首次准备（自动下载模型，检查 ffmpeg）
//   node cli.js doctor           # 环境自检（JSON）
//   node cli.js --help
import { isMain } from './lib/entry.js';
import { BiliError } from './lib/errors.js';
import { getPlayUrls, getVideoInfo, searchVideos } from './lib/bili.js';
import { cleanupStaleTempFiles, makeSheet, MAX_FRAMES } from './lib/video.js';
import { transcribeVideo } from './lib/asr.js';
import { CONFIG_PATH, getConfig } from './lib/config.js';
import { findFfmpegPath, runFfmpeg } from './lib/ffmpeg.js';
import { MODEL_FILES, ensureModel, modelFilesPresent, resolveModelDir } from './lib/model.js';

const USAGE = `用法:
  node cli.js search <关键词> [--page N] [--order pubdate|click|stow]
  node cli.js watch <bvid> [--no-asr] [--asr-min N] [--frames 1-${MAX_FRAMES}]
  node cli.js info <bvid>
  node cli.js setup                （首次准备：自动下载模型、检查 ffmpeg）
  node cli.js doctor               （环境自检，JSON 输出）`;

function positiveInt(name, raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new BiliError(`${name} 必须是 >= 1 的整数（收到：${raw}）`, 'bad-args');
  return n;
}

// 选项 → 参数名与解析方式。没列在这里的 --xxx 一律报错：拼错的参数被静默忽略会让流程悄悄变样
const OPTIONS = {
  '--page': { key: 'page', parse: (v) => positiveInt('--page', v) },
  '--order': { key: 'order', parse: (v) => v },
  '--no-asr': { key: 'noAsr', parse: () => true, flag: true },
  '--asr-min': { key: 'asrMin', parse: (v) => positiveInt('--asr-min', v) },
  '--frames': {
    key: 'frames',
    parse: (v) => {
      const n = positiveInt('--frames', v);
      if (n > MAX_FRAMES) throw new BiliError(`--frames 必须是 1-${MAX_FRAMES} 的整数（收到：${v}）`, 'bad-args');
      return n;
    },
  },
};

export function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) {
      args._.push(a);
      continue;
    }
    const spec = OPTIONS[a];
    if (!spec) throw new BiliError(`未知参数 ${a}\n\n${USAGE}`, 'bad-args');
    const value = spec.flag ? undefined : argv[++i];
    if (!spec.flag && value === undefined) throw new BiliError(`${a} 缺少取值\n\n${USAGE}`, 'bad-args');
    args[spec.key] = spec.parse(value);
  }
  return args;
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj, null, 2) + '\n');
}

function fail(e) {
  // 设了 BILI_DEBUG 时带上堆栈，方便提 issue 时定位
  out({ error: e.message, code: e.code || '', ...(process.env.BILI_DEBUG ? { stack: e.stack } : {}) });
  process.exit(1);
}

async function environmentReport(config) {
  const modelDir = resolveModelDir(config);
  const modelFiles = Object.fromEntries(
    MODEL_FILES.map((f) => [f.name, modelFilesPresent(modelDir, [f])])
  );
  const ffmpegPath = findFfmpegPath({ config });
  let ffmpegOk = false;
  let ffmpegVersion = null;
  let ffmpegError = null;
  try {
    const { stdout } = await runFfmpeg(['-version'], { ffmpegPath, timeoutMs: 10000, label: '版本检查' });
    ffmpegVersion = stdout.toString('utf8').split('\n')[0].trim();
    ffmpegOk = true;
  } catch (e) {
    ffmpegError = e.message;
  }
  const modelOk = MODEL_FILES.every((f) => modelFiles[f.name]);
  return {
    ok: modelOk && ffmpegOk,
    configPath: process.env.BILI_CONFIG_PATH || CONFIG_PATH,
    modelDir,
    modelOk,
    modelFiles,
    ffmpegOk,
    ffmpegPath,
    ffmpegVersion,
    ffmpegError,
  };
}

async function setup() {
  const config = getConfig();
  const modelDir = await ensureModel({ config, ignoreNoAutoDownload: true });
  const report = await environmentReport(config);
  out({
    ...report,
    modelDir,
    hint: report.ok
      ? '环境就绪：可以直接说「刷B站：关键词」或调用 bili_search / bili_watch'
      : '模型已就绪，但 ffmpeg 不可用：请重装本包，或配置 ffmpegPath',
  });
  if (!report.ok) process.exitCode = 1;
}

async function doctor() {
  const config = getConfig();
  const report = await environmentReport(config);
  const hints = [];
  if (!report.modelOk) {
    hints.push(process.env.BILI_NO_AUTO_DOWNLOAD === '1'
      ? '已禁用自动下载（BILI_NO_AUTO_DOWNLOAD=1）。请运行 dsh-bili setup（源码用 node cli.js setup），或设置 BILI_MODEL_DIR。'
      : '首次 bili_watch 会自动下载模型，也可运行 dsh-bili setup（源码用 node cli.js setup）提前下载。');
  }
  if (!report.ffmpegOk) hints.push('ffmpeg 不可用，请重装本包或配置 ffmpegPath。');
  out({ ...report, hint: hints.join(' ') || '环境就绪' });
  if (!report.ok) process.exitCode = 1;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE + '\n');
    return;
  }

  const args = parseArgs(argv);
  const cmd = args._[0];
  if (!cmd) throw new BiliError(`缺少命令\n\n${USAGE}`, 'bad-args');

  if (cmd === 'setup') return setup();
  if (cmd === 'doctor') return doctor();

  if (cmd === 'search') {
    const kw = args._[1];
    if (!kw) throw new BiliError('用法: node cli.js search <关键词>', 'bad-args');
    const page = args.page ?? 1;
    const results = await searchVideos(kw, { page, order: args.order ?? '' });
    return out({
      keyword: kw,
      page,
      count: results.length,
      results,
      hint: results.length
        ? '用 bvid 调 watch 观看某个视频；翻页用 --page'
        : '没有结果：匿名访问偶尔会返回空，可重试一次或换关键词',
    });
  }

  if (cmd === 'watch') {
    const bvid = args._[1];
    if (!bvid) throw new BiliError('用法: node cli.js watch <bvid>', 'bad-args');
    const startedAt = Date.now();
    cleanupStaleTempFiles();
    const count = args.frames ?? 9;
    const info = await getVideoInfo(bvid);
    const play = await getPlayUrls(bvid, info.cid);
    const sheet = await makeSheet(bvid, { count, info, play });
    let asr = null;
    if (!args.noAsr) {
      try {
        asr = await transcribeVideo(bvid, { maxSeconds: (args.asrMin ?? 10) * 60, info, play });
      } catch (e) {
        asr = { error: e.message, code: e.code || '' };
      }
    }
    return out({
      bvid,
      title: sheet.info.title,
      up: sheet.info.up,
      duration_sec: sheet.info.duration_sec,
      pages_count: sheet.info.pages_count,
      quality: sheet.quality,
      sheet_path: sheet.sheetPath,
      grid: sheet.grid,
      frames_ok: sheet.framesOk,
      frames_total: sheet.framesTotal,
      frames_error: sheet.framesError,
      points: sheet.points,
      asr_seconds: asr?.asrSeconds ?? 0,
      asr_text: asr?.asrText ?? '',
      asr_error: asr?.error || null,
      asr_error_code: asr?.code || null,
      asr_note: asr && !asr.error && !asr.asrText ? '没有识别到语音内容（可能是纯音乐或无解说）' : null,
      elapsed_ms: Date.now() - startedAt,
      hint: '用 read_image 工具打开 sheet_path 看画面',
    });
  }

  if (cmd === 'info') {
    const bvid = args._[1];
    if (!bvid) throw new BiliError('用法: node cli.js info <bvid>', 'bad-args');
    return out(await getVideoInfo(bvid));
  }

  throw new BiliError(`未知命令 ${cmd}\n\n${USAGE}`, 'bad-args');
}

// 作为脚本直接运行时才执行；被 import（如测试）时不产生副作用
if (isMain(import.meta)) main().catch(fail);
