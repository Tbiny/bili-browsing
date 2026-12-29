// lib/config.js — 单一配置来源：项目根目录 config.json（可选）+ 环境变量覆盖。
// http.js / ffmpeg.js / asr.js 共用这一份，避免各自读盘、规则漂移。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const CONFIG_PATH = path.join(PROJECT_ROOT, 'config.json');

// 环境变量优先于 config.json（凭据更适合放在环境变量里）
const ENV_KEYS = { sessdata: 'BILI_SESSDATA', ffmpegPath: 'BILI_FFMPEG_PATH', modelDir: 'BILI_MODEL_DIR' };
export const DEFAULTS = { sessdata: '', buvid3: '', userAgent: '', ffmpegPath: '', modelDir: '', asrThreads: 2 };
const COOKIE_KEYS = new Set(['sessdata', 'buvid3']);

function warnToStderr(message) {
  // 只能写 stderr：MCP stdio 模式下 stdout 是协议通道
  console.error(`[bili] ${message}`);
}

// cookie 值清洗：去首尾空白和「SESSDATA=」前缀。
// 含空白/分号/逗号的值会破坏整个 Cookie 头（undici 会直接拒绝该请求），所以宁可丢弃并提示。
function cleanCookie(value) {
  const v = value.replace(/^\s*[A-Za-z0-9_]+\s*=\s*/, '').trim();
  return /[\s;,]/.test(v) ? '' : v;
}

function readJsonFile(file, warn, explicit) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code !== 'ENOENT') warn(`config.json 读取失败，已忽略（${e.message}）`);
    else if (explicit) warn(`找不到 BILI_CONFIG_PATH 指定的配置文件，已忽略：${file}`);
    return {};
  }
  try {
    const data = JSON.parse(text.replace(/^\uFEFF/, '')); // 记事本/PowerShell 存出的 UTF-8 带 BOM
    if (data === null || typeof data !== 'object' || Array.isArray(data)) {
      warn('config.json 顶层必须是 JSON 对象，已忽略');
      return {};
    }
    return data;
  } catch (e) {
    // 不静默：用户可能在这里配了 sessdata，写坏了却悄悄退化成匿名会很难排查
    // 部分 Node 版本的 SyntaxError 会回显附近的 Cookie，只保留位置。
    const location = /position \d+(?: \(line \d+ column \d+\))?/.exec(e.message)?.[0];
    warn(`config.json 不是合法 JSON，已忽略${location ? '（' + location + '）' : ''}`);
    return {};
  }
}

// 读取并归一化配置。file/env/warn 可注入，便于测试；运行时走 getConfig()。
export function loadConfig({ file = CONFIG_PATH, env = process.env, warn = warnToStderr } = {}) {
  const cfg = { ...DEFAULTS };
  const data = readJsonFile(file, warn, file === env.BILI_CONFIG_PATH);

  for (const key of Object.keys(data)) {
    // 「_」开头的字段是写给人看的说明（见 config.example.json）
    if (!key.startsWith('_') && !(key in DEFAULTS)) warn(`config.json 有未知字段 "${key}"，已忽略`);
  }

  const apply = (key, raw, source) => {
    if (key === 'asrThreads') {
      const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
      if (Number.isInteger(n) && n >= 1 && n <= 64) cfg.asrThreads = n;
      else warn(`${source}：asrThreads 必须是 1-64 的整数，改用默认值 ${DEFAULTS.asrThreads}`);
      return;
    }
    if (typeof raw !== 'string') {
      warn(`${source}：${key} 必须是字符串，已忽略`);
      return;
    }
    const isCookie = COOKIE_KEYS.has(key);
    const value = isCookie ? cleanCookie(raw) : raw.trim();
    if (!value) {
      if (isCookie) {
        warn(`${source}：${key} 为空或含空白/分号/逗号，已忽略（只填单个 Cookie 值，不要粘贴整段 Cookie 头）`);
      }
      return;
    }
    if (/[\x00-\x1f\x7f]/.test(value)) {
      warn(`${source}：${key} 含控制字符，已忽略`);
      return;
    }
    cfg[key] = value;
  };

  for (const key of Object.keys(DEFAULTS)) {
    const fromFile = data[key];
    if (fromFile !== undefined && fromFile !== null && fromFile !== '') apply(key, fromFile, 'config.json');
    const envName = ENV_KEYS[key];
    if (envName && env[envName]) apply(key, env[envName], envName);
  }
  return cfg;
}

let cached = null;

// 进程内只读一次（MCP server 常驻，避免每次请求都读盘）
export function getConfig() {
  cached ??= loadConfig({ file: process.env.BILI_CONFIG_PATH || CONFIG_PATH });
  return cached;
}
