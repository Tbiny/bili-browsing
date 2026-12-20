#!/usr/bin/env node
// cli.js — 命令行入口（也是 MCP 的底层，JSON 输出）
//   node cli.js search <关键词> [--page N] [--order pubdate|click|stow]
//   node cli.js watch <bvid> [--no-asr] [--asr-min N] [--frames 1-25]
//   node cli.js info <bvid>
//   node cli.js --help
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BiliError } from './lib/errors.js';
import { getPlayUrls, getVideoInfo, searchVideos } from './lib/bili.js';
import { cleanupStaleTempFiles, makeSheet, MAX_FRAMES } from './lib/video.js';
import { transcribeVideo } from './lib/asr.js';

const USAGE = `用法:
  node cli.js search <关键词> [--page N] [--order pubdate|click|stow]
  node cli.js watch <bvid> [--no-asr] [--asr-min N] [--frames 1-${MAX_FRAMES}]
  node cli.js info <bvid>`;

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

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(USAGE + '\n');
    return;
  }

  const args = parseArgs(argv);
  const cmd = args._[0];
  if (!cmd) throw new BiliError(`缺少命令\n\n${USAGE}`, 'bad-args');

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
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) main().catch(fail);
