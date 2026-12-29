// DSH Host 插件外壳用的配置拼装（纯函数，便于离线测试）。
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const MCP_ENTRY = path.join(PACKAGE_ROOT, 'mcp.js');
export const SKILLS_DIR = path.join(PACKAGE_ROOT, 'skills');

export const DEFAULT_SERVER_NAME = 'bili';
export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 3600000;
export const SKILL_PROVIDER_NAME = 'bili-browsing';
const SERVER_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;

// DSH 会清洗名含 KEY/PASSWORD/SECRET/TOKEN 与 DSH_* 的环境变量；
// 这里显式转发这个 MCP 需要的 BILI_* 环境变量，保证子进程能读到配置。
const FORWARDED_ENV = [
  'BILI_SESSDATA',
  'BILI_FFMPEG_PATH',
  'BILI_MODEL_DIR',
  'BILI_DEBUG',
  'BILI_NO_AUTO_DOWNLOAD',
  'BILI_MODEL_MIRROR',
  'BILI_DOWNLOAD_TIMEOUT_MS',
];

export function buildMcpConfig(config = {}, env = process.env) {
  const options = config && typeof config === 'object' ? config : {};
  let serverName = DEFAULT_SERVER_NAME;
  if (typeof options.serverName === 'string' && options.serverName.trim()) {
    const candidate = options.serverName.trim();
    if (SERVER_NAME_RE.test(candidate)) {
      serverName = candidate;
    } else {
      process.stderr.write(`[bili] 非法 serverName ${candidate.slice(0, 80)}，使用默认 ${DEFAULT_SERVER_NAME}\n`);
    }
  }
  const toolCallTimeoutMs = Number.isInteger(options.toolCallTimeoutMs) && options.toolCallTimeoutMs > 0
    ? options.toolCallTimeoutMs
    : DEFAULT_TOOL_CALL_TIMEOUT_MS;

  const childEnv = { ELECTRON_RUN_AS_NODE: '1' };
  for (const key of FORWARDED_ENV) {
    if (typeof env[key] === 'string' && env[key] !== '') childEnv[key] = env[key];
  }
  const configPath = typeof options.configPath === 'string' && options.configPath.trim()
    ? options.configPath.trim()
    : (typeof env.BILI_CONFIG_PATH === 'string' && env.BILI_CONFIG_PATH.trim() ? env.BILI_CONFIG_PATH.trim() : '');
  if (configPath) childEnv.BILI_CONFIG_PATH = path.isAbsolute(configPath) ? configPath : path.resolve(PACKAGE_ROOT, configPath);
  if (typeof options.modelDir === 'string' && options.modelDir.trim()) {
    const modelDir = options.modelDir.trim();
    childEnv.BILI_MODEL_DIR = path.isAbsolute(modelDir) ? modelDir : path.resolve(PACKAGE_ROOT, modelDir);
  }
  if (typeof options.ffmpegPath === 'string' && options.ffmpegPath.trim()) {
    const ffmpegPath = options.ffmpegPath.trim();
    childEnv.BILI_FFMPEG_PATH = path.isAbsolute(ffmpegPath) || !/[\\/]/.test(ffmpegPath)
      ? ffmpegPath
      : path.resolve(PACKAGE_ROOT, ffmpegPath);
  }

  return {
    transport: 'stdio',
    serverName,
    command: process.execPath,
    args: [MCP_ENTRY],
    env: childEnv,
    toolCallTimeoutMs,
  };
}

export function buildSkillsConfig() {
  return {
    providerName: SKILL_PROVIDER_NAME,
    includeDefaultRoots: false,
    bundledSkillDir: SKILLS_DIR,
    // 打包的技能只在升级时变化；Windows 上 watcher 可能阻碍覆盖更新。
    watch: false,
  };
}
