import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildMcpConfig,
  buildSkillsConfig,
  DEFAULT_SERVER_NAME,
  DEFAULT_TOOL_CALL_TIMEOUT_MS,
  MCP_ENTRY,
  SKILLS_DIR,
} from '../lib/plugin-config.js';
import { DEFAULT_DOWNLOAD_TIMEOUT_MS } from '../lib/model.js';

const ROOT = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('plugin: package.json is a DSH bundle and ships its runtime files', () => {
  assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');
  assert.equal(pkg.exports?.['.'], './index.js');
  assert.equal(pkg.exports?.['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports?.['./icon'], './icon.svg');
  assert.match(pkg.engines?.node || '', />=\s*22\.19/);
  assert.match(pkg.engines?.dsh || '', /0\.3\.0-rc\.2/);
  for (const rel of [
    'index.js',
    'cordis.patch.yml',
    'icon.svg',
    'locale/en.json',
    'locale/zh.json',
    'lib/plugin-config.js',
    'lib/entry.js',
    'lib/model.js',
    'mcp.js',
    'cli.js',
    'skills/bili-browsing/SKILL.md',
    'README.md',
    'config.example.json',
  ]) {
    assert.ok(fs.existsSync(path.join(ROOT, rel)), `missing ${rel}`);
  }
  for (const entry of ['index.js', 'lib/', 'skills/', 'cordis.patch.yml', 'locale/', 'icon.svg', 'mcp.js', 'cli.js']) {
    assert.ok(pkg.files.includes(entry), `files is missing ${entry}`);
  }
});

test('plugin: bundle patch, locale metadata and icon are present', () => {
  const patch = fs.readFileSync(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*bili-browsing/);
  assert.match(patch, /name:\s*dsh-bili/);
  for (const lang of ['en', 'zh']) {
    const locale = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', `${lang}.json`), 'utf8'));
    assert.ok(locale.meta?.title);
    assert.ok(locale.meta?.description);
  }
  const icon = fs.readFileSync(path.join(ROOT, 'icon.svg'), 'utf8');
  assert.ok(Buffer.byteLength(icon) <= 256 * 1024);
  assert.match(icon, /^<svg[\s>]/);
});

test('plugin: entry files parse and mount the MCP client and skill provider', () => {
  for (const rel of ['index.js', 'lib/plugin-config.js']) {
    const result = spawnSync(process.execPath, ['--check', path.join(ROOT, rel)], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
  }
  const index = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.match(index, /export\s+function\s+apply/);
  assert.match(index, /ctx\.plugin\(mcpClient/);
  assert.match(index, /ctx\.plugin\(skillFilesystem/);
});

test('plugin: buildMcpConfig uses explicit stdio settings and forwards only BILI_* env', () => {
  const env = {
    BILI_SESSDATA: 'cookie-test-value',
    BILI_FFMPEG_PATH: '/bin/ffmpeg',
    BILI_MODEL_DIR: '/models',
    BILI_DEBUG: '1',
    BILI_CONFIG_PATH: '/tmp/bili.json',
    OPENAI_API_KEY: 'must-not-leak',
    DSH_TOKEN: 'must-not-leak',
  };
  const config = buildMcpConfig({}, env);
  assert.equal(config.transport, 'stdio');
  assert.equal(config.serverName, DEFAULT_SERVER_NAME);
  assert.equal(config.command, process.execPath);
  assert.deepEqual(config.args, [MCP_ENTRY]);
  assert.equal(config.toolCallTimeoutMs, DEFAULT_TOOL_CALL_TIMEOUT_MS);
  assert.deepEqual(config.env, {
    ELECTRON_RUN_AS_NODE: '1',
    BILI_SESSDATA: 'cookie-test-value',
    BILI_FFMPEG_PATH: '/bin/ffmpeg',
    BILI_MODEL_DIR: '/models',
    BILI_DEBUG: '1',
    BILI_CONFIG_PATH: '/tmp/bili.json',
  });
});

test('plugin: buildMcpConfig accepts overrides and ignores invalid values', () => {
  const configPath = path.join(ROOT, 'my-config.json');
  const custom = buildMcpConfig({ serverName: ' mybili ', toolCallTimeoutMs: 5000, configPath }, {});
  assert.equal(custom.serverName, 'mybili');
  assert.equal(custom.toolCallTimeoutMs, 5000);
  assert.equal(custom.env.BILI_CONFIG_PATH, configPath);
  assert.equal(custom.env.BILI_SESSDATA, undefined);
  const relative = buildMcpConfig({}, { BILI_CONFIG_PATH: ' my-config.json ' });
  assert.equal(relative.env.BILI_CONFIG_PATH, configPath);

  const fallback = buildMcpConfig({ serverName: ' ', toolCallTimeoutMs: 0 }, {});
  assert.equal(fallback.serverName, DEFAULT_SERVER_NAME);
  assert.equal(fallback.toolCallTimeoutMs, DEFAULT_TOOL_CALL_TIMEOUT_MS);
  assert.equal(buildMcpConfig({ serverName: 'bad name!' }, {}).serverName, DEFAULT_SERVER_NAME);
  assert.equal(buildMcpConfig({ serverName: 'a'.repeat(33) }, {}).serverName, DEFAULT_SERVER_NAME);
  assert.equal(buildMcpConfig({ serverName: 'good-name_1' }, {}).serverName, 'good-name_1');

  const model = buildMcpConfig({ modelDir: ' models/mine ', ffmpegPath: 'tools/ffmpeg.exe' }, {});
  assert.equal(model.env.BILI_MODEL_DIR, path.join(ROOT, 'models', 'mine'));
  assert.equal(model.env.BILI_FFMPEG_PATH, path.join(ROOT, 'tools', 'ffmpeg.exe'));
  assert.equal(buildMcpConfig({ ffmpegPath: 'ffmpeg' }, {}).env.BILI_FFMPEG_PATH, 'ffmpeg');

  const forwarded = buildMcpConfig({}, {
    BILI_NO_AUTO_DOWNLOAD: '1',
    BILI_MODEL_MIRROR: 'https://mirror.test',
    BILI_DOWNLOAD_TIMEOUT_MS: '12345',
  });
  assert.equal(forwarded.env.BILI_NO_AUTO_DOWNLOAD, '1');
  assert.equal(forwarded.env.BILI_MODEL_MIRROR, 'https://mirror.test');
  assert.equal(forwarded.env.BILI_DOWNLOAD_TIMEOUT_MS, '12345');
});

test('plugin: default model download timeout leaves room before the tool-call timeout', () => {
  assert.ok(DEFAULT_DOWNLOAD_TIMEOUT_MS < DEFAULT_TOOL_CALL_TIMEOUT_MS);
  assert.equal(DEFAULT_DOWNLOAD_TIMEOUT_MS, 2_700_000);
});

test('plugin: buildSkillsConfig points at the bundled bili-browsing skill', () => {
  const config = buildSkillsConfig();
  assert.equal(config.providerName, 'bili-browsing');
  assert.equal(config.includeDefaultRoots, false);
  assert.equal(config.bundledSkillDir, SKILLS_DIR);
  assert.equal(config.watch, false);
  assert.ok(fs.existsSync(path.join(SKILLS_DIR, 'bili-browsing', 'SKILL.md')));
});
