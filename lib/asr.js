// lib/asr.js — 音频转写：DASH 音频流 → ffmpeg 直转 16k 单声道 wav（限时）→ SenseVoice int8
// 一条 ffmpeg 命令完成「下载音频流 + 裁剪时长 + 重采样」，不落盘原始 m4a。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { BiliError, assertStreamUrl, UA } from './http.js';
import { getPlayUrls, getVideoInfo } from './bili.js';
import { runFfmpeg } from './ffmpeg.js';
import { getConfig } from './config.js';
import { ensureModel, resolveModelDir } from './model.js';

const require = createRequire(import.meta.url);
const CHUNK_SECONDS = 30;
const MIN_CHUNK_SECONDS = 0.5;
const AUDIO_TIMEOUT_MS = 120000;
const AUDIO_PHASE_TIMEOUT_MS = 180000;

export function modelDirPath(config = getConfig(), options) {
  return resolveModelDir(config, options);
}

let recognizer = null;
let recognizerKey = '';

function getRecognizer(modelDir = modelDirPath(), config = getConfig()) {
  const key = `${modelDir}|${config.asrThreads}`;
  if (recognizer && recognizerKey === key) return recognizer;
  const model = path.join(modelDir, 'model.int8.onnx');
  const tokens = path.join(modelDir, 'tokens.txt');
  if (!fs.existsSync(model) || !fs.existsSync(tokens)) {
    throw new BiliError(
      `SenseVoice 模型缺失（${model} / ${tokens}）。目录：${modelDir}；` +
        '首次 watch 会自动下载到用户目录，也可运行 `node cli.js setup` 手动预下载。',
      'no-model'
    );
  }
  // 原生模块懒加载：只有真的要转写时才加载（不做 ASR 的机器不需要碰它）
  const sherpa = require('sherpa-onnx-node');
  recognizer = new sherpa.OfflineRecognizer({
    modelConfig: {
      // SenseVoice 专用配置块（sherpa-onnx >= 1.10 要求 model 放在 senseVoice.model）
      senseVoice: {
        model,
        language: '', // 空串 = 自动检测语言
        useInverseTextNormalization: 1,
      },
      tokens,
      numThreads: config.asrThreads,
      debug: 0,
      provider: 'cpu',
    },
  });
  recognizerKey = key;
  return recognizer;
}

// 解析 ffmpeg 产出的 WAV：只接受 PCM 16bit 单声道，采样率以 fmt 块为准
export function parseWavPcm(buf) {
  if (buf.length < 12 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new BiliError('wav 文件损坏（不是 RIFF/WAVE）', 'bad-wav');
  }
  let fmt = null;
  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    const end = Math.min(buf.length, body + size);
    if (id === 'fmt ' && end - body >= 16) {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      if (!fmt) throw new BiliError('wav 缺少 fmt 块', 'bad-wav');
      if (fmt.format !== 1 || fmt.bitsPerSample !== 16 || fmt.channels !== 1) {
        throw new BiliError(
          `wav 格式不支持（需要 PCM 16bit 单声道，实际 format=${fmt.format} bits=${fmt.bitsPerSample} ch=${fmt.channels}）`,
          'bad-wav'
        );
      }
      const pcm = buf.subarray(body, end);
      const samples = new Float32Array(Math.floor(pcm.length / 2));
      for (let i = 0; i < samples.length; i++) {
        samples[i] = pcm.readInt16LE(i * 2) / 32768;
      }
      return { samples, sampleRate: fmt.sampleRate };
    }
    off = body + size + (size % 2);
  }
  throw new BiliError('wav 缺少 data 块', 'bad-wav');
}

// 相邻两块都以字母/数字相接时补一个空格，避免英文单词在切块处粘连
export function joinTexts(texts) {
  let out = '';
  for (const t of texts) {
    if (!t) continue;
    if (out && /[A-Za-z0-9]$/.test(out) && /^[A-Za-z0-9]/.test(t)) out += ' ';
    out += t;
  }
  return out;
}

// 分块解码：30s 一块，避免一次性长音频爆内存。
// 纯静音/背景音乐段 SenseVoice 会吐出一串「。」「.」，没有实际内容，不拼进结果
export function transcribeSamples(rec, samples, sampleRate) {
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
    throw new BiliError('wav 采样率必须是正整数', 'bad-wav');
  }
  const chunkLen = CHUNK_SECONDS * sampleRate;
  const texts = [];
  for (let start = 0; start < samples.length; start += chunkLen) {
    const piece = samples.subarray(start, Math.min(samples.length, start + chunkLen));
    if (piece.length < sampleRate * MIN_CHUNK_SECONDS) break; // 丢掉末尾不足 0.5s 的碎块
    const stream = rec.createStream();
    stream.acceptWaveform({ sampleRate, samples: piece });
    rec.decode(stream);
    const text = (rec.getResult(stream)?.text || '').trim();
    if (/[\p{L}\p{N}]/u.test(text)) texts.push(text);
  }
  return joinTexts(texts);
}

// 用 ffmpeg 把前 maxSeconds 秒音频拉成 wav；主地址失败换备用 CDN。无论成败都不留 wav 文件。
async function fetchAudioWav(urls, maxSeconds, bvid) {
  const wavPath = path.join(os.tmpdir(), `bili-asr-${bvid}-${process.pid}.wav`);
  try {
    const deadlineAt = Date.now() + AUDIO_PHASE_TIMEOUT_MS;
    let lastError;
    for (const raw of urls) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        lastError = new BiliError(`提取音频超时（整轮超过 ${AUDIO_PHASE_TIMEOUT_MS / 1000} 秒）`, 'audio-timeout');
        break;
      }
      const audioUrl = await assertStreamUrl(raw);
      try {
        await runFfmpeg([
          '-hide_banner', '-loglevel', 'error', '-y',
          '-t', String(maxSeconds),
          // -headers 必须在 -i 之前（作用于输入端）
          '-headers', `Referer: https://www.bilibili.com/\r\nUser-Agent: ${UA}\r\n`,
          '-i', audioUrl,
          '-ac', '1',
          '-ar', '16000',
          '-f', 'wav',
          wavPath,
        ], { timeoutMs: Math.min(AUDIO_TIMEOUT_MS, remaining), label: '提取音频' });
        const buf = fs.readFileSync(wavPath);
        if (buf.length < 44) throw new BiliError('音频流没有产出数据（可能需要登录 cookie）', 'empty-audio');
        return buf;
      } catch (e) {
        lastError = e;
      }
    }
    throw lastError;
  } finally {
    try {
      fs.unlinkSync(wavPath);
    } catch {}
  }
}

// 主入口：bvid → 音频转写文本
// maxSeconds: 只转写前 N 秒（默认 600）
export async function transcribeVideo(bvid, { maxSeconds = 600, info, play } = {}) {
  if (!Number.isFinite(maxSeconds) || maxSeconds <= 0) {
    throw new BiliError(`maxSeconds 必须是正数（收到：${maxSeconds}）`, 'bad-arg');
  }
  if (!info) info = await getVideoInfo(bvid);
  if (!play) play = await getPlayUrls(bvid, info.cid);
  if (!play.audio) {
    throw new BiliError('该视频没有可用的音频流（可能被风控）', 'no-audio');
  }
  // 先准备模型再下载音频：首次使用会自动下载；缺模型没必要等音频下载完才发现
  const config = getConfig();
  const modelDir = await ensureModel({ config });
  const rec = getRecognizer(modelDir, config);
  const buf = await fetchAudioWav([play.audio, ...(play.audioBackups || [])], maxSeconds, bvid);
  const { samples, sampleRate } = parseWavPcm(buf);
  return { info, asrText: transcribeSamples(rec, samples, sampleRate), asrSeconds: Math.round(samples.length / sampleRate) };
}
