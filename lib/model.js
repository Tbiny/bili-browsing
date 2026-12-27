// lib/model.js — SenseVoice 模型定位与自动准备（首次使用自动下载到用户目录）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { BiliError } from './errors.js';

export const PROJECT_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const MODEL_REPO = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17';
export const MODEL_REVISION = '2365baeacb507f821a0c8120fcee3d484dba7a07';
export const MODELSCOPE_REPO = 'pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue';
export const MODELSCOPE_MODEL_BASE = `https://modelscope.cn/models/${MODELSCOPE_REPO}/resolve/master`;

// 文件名、大小与 SHA256 来自 HuggingFace 该 revision 的元数据和本地实测
export const MODEL_FILES = Object.freeze([
  Object.freeze({
    name: 'model.int8.onnx',
    size: 239233841,
    sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
  }),
  Object.freeze({
    name: 'tokens.txt',
    size: 315894,
    sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
  }),
]);

// ModelScope 国内直连通常最快；hf-mirror 与 HuggingFace 作为回退。
export const DEFAULT_MODEL_MIRRORS = Object.freeze([
  MODELSCOPE_MODEL_BASE,
  'https://hf-mirror.com',
  'https://huggingface.co',
]);

function defaultLog(msg) {
  process.stderr.write(`${msg}\n`);
}

export function userModelDir() {
  return path.join(os.homedir(), '.dsh', 'bili-browsing', 'models', 'sensevoice');
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

export function modelFilesPresent(dir, files = MODEL_FILES, exists = fs.existsSync, sizeOf = fileSize) {
  return files.every((f) => {
    const full = path.join(dir, f.name);
    if (!exists(full)) return false;
    return !f.size || sizeOf(full) === f.size;
  });
}

// 解析顺序：显式 modelDir → 项目内 models/sensevoice（老用户已有文件时继续用）→ 用户目录（自动下载位置）
export function resolveModelDir(
  config = {},
  {
    projectRoot = PROJECT_ROOT,
    userDir = userModelDir(),
    exists = fs.existsSync,
    files = MODEL_FILES,
    sizeOf = fileSize,
  } = {}
) {
  const configured = String(config?.modelDir || '').trim();
  if (configured) return path.isAbsolute(configured) ? configured : path.resolve(projectRoot, configured);
  const local = path.join(projectRoot, 'models', 'sensevoice');
  if (modelFilesPresent(local, files, exists, sizeOf)) return local;
  return userDir;
}

export function modelMirrors(env = process.env) {
  const raw = String(env.BILI_MODEL_MIRROR || '').trim();
  if (raw) {
    const list = raw.split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
    if (list.length) return list;
  }
  return [...DEFAULT_MODEL_MIRRORS];
}

export function modelFileUrl(base, name, revision = MODEL_REVISION) {
  const b = String(base).replace(/\/+$/, '');
  if (/modelscope\.cn/i.test(b)) {
    return /\/resolve\//i.test(b)
      ? `${b}/${name}`
      : `${b}/models/${MODELSCOPE_REPO}/resolve/master/${name}`;
  }
  return `${b}/${MODEL_REPO}/resolve/${revision}/${name}`;
}

export function proxyUrlFromEnv(env = process.env) {
  return env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || env.ALL_PROXY || env.all_proxy || '';
}

export function noProxyList(env = process.env) {
  const raw = String(env.NO_PROXY || env.no_proxy || '').trim();
  if (!raw) return [];
  return raw.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);
}

export function proxyBypassForUrl(url, env = process.env) {
  const entries = noProxyList(env);
  if (!entries.length) return false;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = target.port || (target.protocol === 'https:' ? '443' : '80');
  for (let entry of entries) {
    if (entry === '*') return true;
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    let hostPart = entry;
    let portPart = '';
    const bracket = /^\[([^\]]+)\](?::(\d+))?$/.exec(entry);
    if (bracket) {
      hostPart = bracket[1];
      portPart = bracket[2] || '';
    } else {
      const colon = entry.lastIndexOf(':');
      if (colon > -1 && entry.indexOf(':') === colon) {
        hostPart = entry.slice(0, colon);
        portPart = entry.slice(colon + 1);
      }
    }
    if (portPart && portPart !== port) continue;
    hostPart = hostPart.toLowerCase().replace(/^\*\./, '.').replace(/^\./, '');
    if (!hostPart) continue;
    if (host === hostPart || host.endsWith(`.${hostPart}`)) return true;
  }
  return false;
}

// 代理可用性只做 TCP 探测：探测失败才回退直连；
// 代理已通但后续出现 ECONNRESET/UND_ERR_SOCKET 时不切直连（强代理网络应走代理）。
export function probeProxyReachability(proxyUrl, { timeoutMs = 2000 } = {}) {
  return new Promise((resolve) => {
    let target;
    try {
      target = new URL(proxyUrl);
    } catch {
      resolve(false);
      return;
    }
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const port = Number(target.port || (target.protocol === 'https:' ? 443 : 80));
    if (!host || !Number.isInteger(port) || port <= 0) {
      resolve(false);
      return;
    }
    let settled = false;
    let socket;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch {}
      resolve(ok);
    };
    try {
      socket = net.connect({ host, port });
    } catch {
      finish(false);
      return;
    }
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
    socket.once('timeout', () => finish(false));
  });
}

// 模型下载的代理：环境变量优先；Windows 下若系统代理开着也用上（Node 的 fetch 默认不读系统代理）。
export function systemProxyUrl({ env = process.env, platform = process.platform } = {}) {
  const fromEnv = proxyUrlFromEnv(env);
  if (fromEnv) return fromEnv;
  if (platform !== 'win32') return '';
  try {
    const out = execFileSync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { encoding: 'utf8', timeout: 2000, windowsHide: true }
    );
    if (!/ProxyEnable\s+REG_DWORD\s+0x1\b/i.test(out)) return '';
    const m = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(out);
    if (!m) return '';
    let raw = m[1].trim();
    if (raw.includes('=')) {
      const map = Object.fromEntries(
        raw.split(';').map((x) => x.split('=')).filter((x) => x.length === 2).map(([k, v]) => [k.trim(), v.trim()])
      );
      raw = map.https || map.http || '';
    }
    if (!raw) return '';
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;
  } catch {
    return '';
  }
}

function redactProxyUrl(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '(proxy)';
  }
}

async function createProxyFetch(proxyUrl) {
  const mod = await import('undici');
  const agent = new mod.ProxyAgent(proxyUrl);
  return {
    fetchImpl: (url, init = {}) => mod.fetch(url, { ...init, dispatcher: agent }),
    close: async () => {
      try { await agent.close?.(); } catch {}
    },
  };
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

const PARALLEL_MIN_BYTES = 1024 * 1024;
const DEFAULT_DOWNLOAD_CONCURRENCY = 4;
// 下载总超时要明显短于插件默认 toolCallTimeoutMs（3600000），留时间把“可续传”错误返回给模型
export const DEFAULT_DOWNLOAD_TIMEOUT_MS = 45 * 60 * 1000;

function waitForDrain(stream) {
  return new Promise((resolve, reject) => {
    const onDrain = () => { cleanup(); resolve(); };
    const onError = (err) => { cleanup(); reject(err); };
    const cleanup = () => {
      stream.off('drain', onDrain);
      stream.off('error', onError);
    };
    stream.once('drain', onDrain);
    stream.once('error', onError);
  });
}

async function streamBodyToFile(res, file, { flags, onBytes }) {
  const out = fs.createWriteStream(file, { flags });
  const finished = new Promise((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
  finished.catch(() => {});
  try {
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const buf = chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(chunk);
        if (!buf.length) continue;
        onBytes?.(buf.length);
        if (!out.write(buf)) await waitForDrain(out);
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length) {
        onBytes?.(buf.length);
        out.write(buf);
      }
    }
    out.end();
    await finished;
  } catch (e) {
    out.destroy();
    throw e;
  }
}

function chunkFilesFor(part) {
  const dir = path.dirname(part);
  const prefix = `${path.basename(part)}.chunk`;
  try {
    return fs.readdirSync(dir).filter((n) => n.startsWith(prefix)).map((n) => path.join(dir, n));
  } catch {
    return [];
  }
}

function removeChunkFiles(part) {
  for (const f of chunkFilesFor(part)) {
    try { fs.rmSync(f, { force: true }); } catch {}
  }
}

async function probeRangeSupport(url, meta, fetchImpl, signal) {
  const res = await fetchImpl(url, { headers: { Range: 'bytes=0-0' }, redirect: 'follow', signal });
  try {
    if (res.status !== 206) return null;
    const m = /^bytes 0-0\/(\d+)$/.exec(res.headers.get('content-range') || '');
    if (!m) return null;
    const total = Number(m[1]);
    if (meta.size && total !== meta.size) {
      throw new Error(`服务器文件大小不匹配（期望 ${meta.size}，实际 ${total}）`);
    }
    return total;
  } finally {
    try { await res.body?.cancel?.(); } catch {}
  }
}

async function downloadParallel(url, part, meta, { fetchImpl, log, concurrency = DEFAULT_DOWNLOAD_CONCURRENCY, signal }) {
  const total = meta.size;
  const count = Math.max(1, Math.min(concurrency, Math.ceil(total / (256 * 1024))));
  const chunkSize = Math.ceil(total / count);
  const chunks = [];
  for (let i = 0, start = 0; start < total; i++, start += chunkSize) {
    const end = Math.min(total - 1, start + chunkSize - 1);
    chunks.push({ start, end, file: `${part}.chunk${i}` });
  }
  log(`[bili] 分片下载 ${meta.name}：${chunks.length} 路 Range 并发`);

  const chunkHave = (c) => {
    const len = c.end - c.start + 1;
    try {
      const st = fs.statSync(c.file);
      if (st.isFile() && st.size <= len) return st.size;
    } catch {}
    return 0;
  };
  let progress = chunks.reduce((sum, c) => sum + chunkHave(c), 0);
  let lastStep = Math.floor((progress / total) * 10);
  const report = () => {
    const step = Math.min(10, Math.floor((progress / total) * 10));
    if (step > lastStep) {
      lastStep = step;
      if (step > 0) log(`[bili] ${meta.name}: ${step * 10}%`);
    }
  };

  const controller = new AbortController();
  const taskSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const tasks = chunks.map(async (c) => {
    const len = c.end - c.start + 1;
    let have = chunkHave(c);
    if (have === len) return;
    const wantStart = c.start + have;
    const res = await fetchImpl(url, {
      headers: { Range: `bytes=${wantStart}-${c.end}` },
      redirect: 'follow',
      signal: taskSignal,
    });
    try {
      if (res.status !== 206) {
        throw new Error(`服务器不支持 Range（HTTP ${res.status}）`);
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(res.headers.get('content-range') || '');
      if (!m || Number(m[1]) !== wantStart || Number(m[2]) !== c.end || Number(m[3]) !== total) {
        throw new Error(`服务器返回的 Range 不匹配（${res.headers.get('content-range') || '缺少 Content-Range'}）`);
      }
      await streamBodyToFile(res, c.file, {
        flags: have > 0 ? 'a' : 'w',
        onBytes: (n) => { progress += n; report(); },
      });
    } catch (e) {
      try { await res.body?.cancel?.(); } catch {}
      throw e;
    }
  });

  try {
    await Promise.all(tasks);
  } catch (e) {
    controller.abort();
    await Promise.allSettled(tasks);
    throw e;
  }

  const out = fs.createWriteStream(part, { flags: 'w' });
  const finished = new Promise((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
  finished.catch(() => {});
  try {
    for (const c of chunks) {
      const len = c.end - c.start + 1;
      const st = fs.statSync(c.file);
      if (st.size !== len) throw new Error(`分片不完整（${c.file} 期望 ${len}，实际 ${st.size}）`);
      for await (const buf of fs.createReadStream(c.file)) {
        if (!out.write(buf)) await waitForDrain(out);
      }
    }
    out.end();
    await finished;
  } catch (e) {
    out.destroy();
    throw e;
  }
  removeChunkFiles(part);
}

async function downloadRange(url, part, meta, { fetchImpl, log, signal }) {
  let start = 0;
  try {
    const st = fs.statSync(part);
    if (st.isFile()) start = st.size;
  } catch {}
  if (meta.size && start > meta.size) {
    fs.rmSync(part, { force: true });
    start = 0;
  }

  const headers = {};
  if (start > 0) headers.Range = `bytes=${start}-`;
  const res = await fetchImpl(url, { headers, redirect: 'follow', signal });
  if (res.status === 416 && meta.size && start === meta.size) {
    try { await res.body?.cancel?.(); } catch {}
    return;
  }
  if (!res.ok) {
    try { await res.body?.cancel?.(); } catch {}
    throw new Error(`HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`);
  }
  if (res.status === 200) {
    start = 0;
  } else if (res.status === 206) {
    const contentRange = res.headers.get('content-range') || '';
    const m = /^bytes (\d+)-/.exec(contentRange);
    if (!m || Number(m[1]) !== start) {
      try { await res.body?.cancel?.(); } catch {}
      throw new Error(`服务器返回的 Range 不匹配（${contentRange || '缺少 Content-Range'}）`);
    }
  }

  const out = fs.createWriteStream(part, { flags: start > 0 ? 'a' : 'w' });
  const finished = new Promise((resolve, reject) => {
    out.on('finish', resolve);
    out.on('error', reject);
  });
  let progress = start;
  let lastStep = -1;
  const report = () => {
    if (!meta.size) return;
    const step = Math.min(10, Math.floor((progress / meta.size) * 10));
    if (step > lastStep) {
      lastStep = step;
      if (step > 0) log(`[bili] ${meta.name}: ${step * 10}%`);
    }
  };

  try {
    if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      for await (const chunk of res.body) {
        const buf = chunk instanceof Uint8Array
          ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
          : Buffer.from(chunk);
        progress += buf.length;
        if (!out.write(buf)) {
          await new Promise((resolve, reject) => {
            const onDrain = () => { cleanup(); resolve(); };
            const onError = (err) => { cleanup(); reject(err); };
            const cleanup = () => {
              out.off('drain', onDrain);
              out.off('error', onError);
            };
            out.once('drain', onDrain);
            out.once('error', onError);
          });
        }
        report();
      }
    } else {
      const buf = Buffer.from(await res.arrayBuffer());
      progress += buf.length;
      out.write(buf);
      report();
    }
    out.end();
    await finished;
  } catch (e) {
    out.destroy();
    throw e;
  }
}

// 下载单个模型文件：断点续传 .part，完成后校验大小与 SHA256，再原子改名为正式文件
export async function downloadModelFile(
  dest,
  meta,
  {
    mirrors = DEFAULT_MODEL_MIRRORS,
    fetchImpl = fetch,
    log = defaultLog,
    concurrency = DEFAULT_DOWNLOAD_CONCURRENCY,
    signal,
  } = {}
) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = `${dest}.part`;
  const attempts = [];

  for (let pass = 0; pass < 2; pass++) {
    for (const base of mirrors) {
      try {
        log(`[bili] 下载模型 ${meta.name}（来源 ${base}）...`);
        const url = modelFileUrl(base, meta.name);
        let usedParallel = false;
        if (meta.size && meta.size >= PARALLEL_MIN_BYTES) {
          const total = await probeRangeSupport(url, meta, fetchImpl, signal);
          if (total) {
            await downloadParallel(url, part, meta, { fetchImpl, log, concurrency, signal });
            usedParallel = true;
          }
        }
        if (!usedParallel) await downloadRange(url, part, meta, { fetchImpl, log, signal });
        if (signal?.aborted) throw new Error(signal.reason?.message || '下载超时或已取消');
        const size = fs.statSync(part).size;
        if (meta.size && size !== meta.size) {
          if (size > meta.size) fs.rmSync(part, { force: true });
          throw new Error(`文件不完整（期望 ${meta.size} 字节，实际 ${size}）`);
        }
        if (meta.sha256) {
          const actual = await sha256File(part);
          if (actual !== meta.sha256) {
            fs.rmSync(part, { force: true });
            removeChunkFiles(part);
            const err = new Error(`SHA256 校验失败（期望 ${meta.sha256}，实际 ${actual}）`);
            err.verify = true;
            throw err;
          }
        }
        fs.renameSync(part, dest);
        removeChunkFiles(part);
        return dest;
      } catch (e) {
        if (signal?.aborted) {
          const reason = signal.reason instanceof Error ? signal.reason.message : String(signal.reason || '下载超时或已取消');
          const message = `模型下载超时或已取消：${meta.name}（${reason}）`;
          log(`[bili] ${message}`);
          throw new BiliError(message, 'model-download-timeout');
        }
        attempts.push({ base, message: String(e?.message || e) });
        log(`[bili] 下载 ${meta.name} 失败（${base}）：${e.message}`);
      }
    }
  }
  const detail = attempts
    .slice(-4)
    .map((a) => `${a.base}: ${a.message.slice(0, 160)}`)
    .join('；');
  throw new BiliError(`模型下载失败：${meta.name}（${detail || '未知错误'}）`, 'model-download-failed');
}

// 确保模型存在：已有就直接用；缺失时默认自动下载（BILI_NO_AUTO_DOWNLOAD=1 可禁用）
export async function ensureModel({
  config = {},
  env = process.env,
  files = MODEL_FILES,
  mirrors,
  fetchImpl,
  exists = fs.existsSync,
  log = defaultLog,
  projectRoot,
  userDir,
  platform = process.platform,
  concurrency = DEFAULT_DOWNLOAD_CONCURRENCY,
  ignoreNoAutoDownload = false,
  downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
} = {}) {
  const dir = resolveModelDir(config, { projectRoot, userDir, exists, files });
  const allPresent = () => modelFilesPresent(dir, files, exists);
  if (allPresent()) return dir;

  if (!ignoreNoAutoDownload && env.BILI_NO_AUTO_DOWNLOAD === '1') {
    throw new BiliError(
      `SenseVoice 模型缺失（${dir}）。已禁用自动下载（BILI_NO_AUTO_DOWNLOAD=1）；` +
        '运行 `node cli.js setup` 可自动下载，或用 BILI_MODEL_DIR 指向已有模型目录。',
      'no-model'
    );
  }

  fs.mkdirSync(dir, { recursive: true });
  const totalMb = Math.round(files.reduce((sum, f) => sum + (f.size || 0), 0) / 1048576);
  log(`[bili] 首次使用：自动下载 SenseVoice 模型（约 ${totalMb} MB）到 ${dir}，只需一次...`);
  let doFetch = fetchImpl;
  let closeProxy = null;
  if (!doFetch) {
    const proxyUrl = systemProxyUrl({ env, platform });
    let proxiedFetch = null;
    if (proxyUrl) {
      if (await probeProxyReachability(proxyUrl)) {
        try {
          const proxied = await createProxyFetch(proxyUrl);
          proxiedFetch = proxied.fetchImpl;
          closeProxy = proxied.close;
          log(`[bili] 模型下载使用代理 ${redactProxyUrl(proxyUrl)}`);
        } catch (e) {
          log(`[bili] 代理不可用（${e.message}），尝试直连`);
        }
      } else {
        log(`[bili] 代理不可达（${redactProxyUrl(proxyUrl)}），尝试直连`);
      }
    } else {
      proxiedFetch = null;
    }
    doFetch = (url, init = {}) => (
      proxiedFetch && !proxyBypassForUrl(url, env)
        ? proxiedFetch(url, init)
        : fetch(url, init)
    );
  }
  const envTimeout = Number(env.BILI_DOWNLOAD_TIMEOUT_MS);
  const effectiveTimeoutMs = Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : downloadTimeoutMs;
  const timeoutController = new AbortController();
  let timeoutTimer = null;
  if (effectiveTimeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      timeoutController.abort(new Error(`下载超过 ${Math.round(effectiveTimeoutMs / 1000)} 秒`));
    }, effectiveTimeoutMs);
    timeoutTimer.unref?.();
  }
  try {
    const list = mirrors || modelMirrors(env);
    for (const meta of files) {
      const dest = path.join(dir, meta.name);
      if (exists(dest) && (!meta.size || fileSize(dest) === meta.size)) continue;
      await downloadModelFile(dest, meta, {
        mirrors: list,
        fetchImpl: doFetch,
        log,
        concurrency,
        signal: timeoutController.signal,
      });
    }
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (closeProxy) await closeProxy();
  }
  if (!allPresent()) {
    throw new BiliError(`SenseVoice 模型仍不完整（${dir}）`, 'no-model');
  }
  return dir;
}
