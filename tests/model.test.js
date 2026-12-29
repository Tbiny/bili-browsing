import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  ensureModel,
  modelFilesPresent,
  modelFileUrl,
  modelMirrors,
  MODELSCOPE_MODEL_BASE,
  proxyBypassForUrl,
  proxyUrlFromEnv,
  resolveModelDir,
  systemProxyUrl,
} from '../lib/model.js';

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-model-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('resolveModelDir: explicit config wins; complete project models are reused; otherwise user dir', () => {
  const projectRoot = path.resolve('/proj/bili');
  const userDir = path.resolve('/home/u/.dsh/models/sensevoice');
  const files = [{ name: 'a.bin' }];
  const base = { projectRoot, userDir, files };
  assert.equal(resolveModelDir({ modelDir: ' models/x ' }, base), path.join(projectRoot, 'models', 'x'));
  assert.equal(resolveModelDir({ modelDir: path.resolve('/abs/models') }, base), path.resolve('/abs/models'));
  assert.equal(resolveModelDir({}, { ...base, exists: () => false }), userDir);
  assert.equal(
    resolveModelDir({}, { ...base, exists: (p) => p.startsWith(path.join(projectRoot, 'models', 'sensevoice')) }),
    path.join(projectRoot, 'models', 'sensevoice')
  );
});

test('modelMirrors: default mirrors and BILI_MODEL_MIRROR override', () => {
  assert.deepEqual(modelMirrors({}), [MODELSCOPE_MODEL_BASE, 'https://hf-mirror.com', 'https://huggingface.co']);
  assert.deepEqual(modelMirrors({ BILI_MODEL_MIRROR: 'https://a.test/, https://b.test ' }), ['https://a.test', 'https://b.test']);
});

test('modelFileUrl: ModelScope URL shape and HuggingFace fallback shape', () => {
  assert.equal(modelFileUrl(MODELSCOPE_MODEL_BASE, 'tokens.txt'), `${MODELSCOPE_MODEL_BASE}/tokens.txt`);
  assert.equal(
    modelFileUrl('https://modelscope.cn', 'tokens.txt'),
    'https://modelscope.cn/models/pengzhendong/sherpa-onnx-sense-voice-zh-en-ja-ko-yue/resolve/master/tokens.txt'
  );
  assert.equal(
    modelFileUrl('https://mirror.test/', 'model.bin'),
    'https://mirror.test/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/2365baeacb507f821a0c8120fcee3d484dba7a07/model.bin'
  );
});

test('proxyUrlFromEnv / systemProxyUrl: env variables win', () => {
  assert.equal(proxyUrlFromEnv({ HTTPS_PROXY: 'http://127.0.0.1:7897' }), 'http://127.0.0.1:7897');
  assert.equal(proxyUrlFromEnv({ HTTP_PROXY: 'http://127.0.0.1:8888' }), 'http://127.0.0.1:8888');
  assert.equal(proxyUrlFromEnv({}), '');
  assert.equal(systemProxyUrl({ env: { HTTPS_PROXY: 'http://proxy.test:7897' }, platform: 'linux' }), 'http://proxy.test:7897');
});

test('ensureModel: skips download when files already exist', async (t) => {
  const dir = tempDir(t);
  const files = [{ name: 'a.bin' }];
  fs.writeFileSync(path.join(dir, 'a.bin'), 'ready');
  let called = false;
  const result = await ensureModel({
    config: { modelDir: dir },
    files,
    fetchImpl: async () => { called = true; throw new Error('should not fetch'); },
    log: () => {},
  });
  assert.equal(result, dir);
  assert.equal(called, false);
});

test('ensureModel: auto-downloads missing files and verifies sha256', async (t) => {
  const root = tempDir(t);
  const modelDir = path.join(root, 'models', 'sensevoice');
  const data = Buffer.from('fake model bytes '.repeat(200));
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  const urls = [];
  const fakeFetch = async (url) => {
    urls.push(url);
    return new Response(data, { status: 200 });
  };
  const dir = await ensureModel({
    config: { modelDir: modelDir },
    files,
    mirrors: ['https://mirror.test'],
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(dir, modelDir);
  assert.deepEqual(fs.readFileSync(path.join(modelDir, 'model.bin')), data);
  assert.equal(fs.existsSync(path.join(modelDir, 'model.bin.part')), false);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /^https:\/\/mirror\.test\/csukuangfj\//);
});

test('ensureModel: BILI_NO_AUTO_DOWNLOAD=1 fails with no-model instead of downloading', async (t) => {
  const dir = tempDir(t);
  await assert.rejects(
    ensureModel({
      config: { modelDir: path.join(dir, 'missing') },
      files: [{ name: 'a.bin' }],
      env: { BILI_NO_AUTO_DOWNLOAD: '1' },
      fetchImpl: async () => { throw new Error('should not fetch'); },
      log: () => {},
    }),
    (e) => e.code === 'no-model'
  );
});

test('ensureModel: rejects a corrupted download and cleans up the partial file', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.from('not the expected content');
  const files = [{ name: 'bad.bin', size: data.length, sha256: '0'.repeat(64) }];
  await assert.rejects(
    ensureModel({
      config: { modelDir: dir },
      files,
      mirrors: ['https://mirror.test'],
      fetchImpl: async () => new Response(data, { status: 200 }),
      log: () => {},
    }),
    (e) => e.code === 'model-download-failed'
  );
  assert.equal(fs.existsSync(path.join(dir, 'bad.bin')), false);
  assert.equal(fs.existsSync(path.join(dir, 'bad.bin.part')), false);
});

test('ensureModel: downloads large files with concurrent Range chunks and verifies sha256', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.alloc(1_200_000);
  for (let i = 0; i < data.length; i++) data[i] = i % 251;
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  const ranges = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const fakeFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || init.headers?.range || '';
    ranges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) return new Response(data, { status: 200 });
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start === 0 && end === 0) {
      return new Response(data.subarray(0, 1), {
        status: 206,
        headers: { 'content-range': `bytes 0-0/${data.length}` },
      });
    }
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 15));
    inFlight--;
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${data.length}` },
    });
  };
  const result = await ensureModel({
    config: { modelDir: dir },
    files,
    mirrors: ['https://mirror.test'],
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(result, dir);
  assert.equal(fs.readFileSync(path.join(dir, 'model.bin')).equals(data), true);
  assert.ok(ranges.includes('bytes=0-0'));
  assert.ok(ranges.length >= 5);
  assert.ok(maxInFlight >= 2, `expected concurrent chunks, got ${maxInFlight}`);
  assert.deepEqual(fs.readdirSync(dir), ['model.bin']);
});

test('ensureModel: falls back to a single stream when the server ignores Range', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.alloc(1_100_000, 7);
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    return new Response(data, { status: 200 });
  };
  await ensureModel({
    config: { modelDir: dir },
    files,
    mirrors: ['https://mirror.test'],
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(calls, 2); // Range probe + single-stream fallback
  assert.equal(fs.readFileSync(path.join(dir, 'model.bin')).equals(data), true);
  assert.deepEqual(fs.readdirSync(dir), ['model.bin']);
});

test('ensureModel: resumes partial parallel chunk files', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.alloc(1_200_000);
  for (let i = 0; i < data.length; i++) data[i] = (i * 7) % 251;
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  fs.writeFileSync(path.join(dir, 'model.bin.part.chunk0'), data.subarray(0, 1000));
  const ranges = [];
  const fakeFetch = async (_url, init = {}) => {
    const range = init.headers?.Range || init.headers?.range || '';
    ranges.push(range);
    const m = /^bytes=(\d+)-(\d+)$/.exec(range);
    if (!m) return new Response(data, { status: 200 });
    const start = Number(m[1]);
    const end = Number(m[2]);
    if (start === 0 && end === 0) {
      return new Response(data.subarray(0, 1), {
        status: 206,
        headers: { 'content-range': `bytes 0-0/${data.length}` },
      });
    }
    return new Response(data.subarray(start, end + 1), {
      status: 206,
      headers: { 'content-range': `bytes ${start}-${end}/${data.length}` },
    });
  };
  await ensureModel({
    config: { modelDir: dir },
    files,
    mirrors: ['https://mirror.test'],
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.equal(fs.readFileSync(path.join(dir, 'model.bin')).equals(data), true);
  assert.ok(ranges.includes('bytes=1000-299999'));
  assert.deepEqual(fs.readdirSync(dir), ['model.bin']);
});

test('ensureModel: a mirror rejecting resume with 416 can serve a full file', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.from('complete model');
  const file = path.join(dir, 'model.bin');
  fs.writeFileSync(file + '.part', 'old');
  const ranges = [];
  await ensureModel({
    config: { modelDir: dir },
    files: [{ name: 'model.bin', size: data.length, sha256: sha256(data) }],
    mirrors: ['https://mirror.test'],
    fetchImpl: async (_, { headers }) => {
      ranges.push(headers.Range);
      return headers.Range ? new Response(null, { status: 416 }) : new Response(data);
    },
    log: () => {},
  });
  assert.deepEqual(ranges, ['bytes=3-', undefined]);
  assert.deepEqual(fs.readFileSync(file), data);
});

test('ensureModel: oversized response stops before writing excess bytes, existing file stays intact', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'model.bin');
  fs.writeFileSync(file, 'old');
  await assert.rejects(ensureModel({
    config: { modelDir: dir }, files: [{ name: 'model.bin', size: 4 }],
    mirrors: ['https://mirror.test'],
    fetchImpl: async () => new Response(Buffer.alloc(64 * 1024)),
    log: () => {},
  }), (e) => e.code === 'model-download-failed' && /超过模型文件预期大小/.test(e.message));
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.ok(!fs.existsSync(file + '.part') || fs.statSync(file + '.part').size <= 4);
});

test('ensureModel: a single-stream write failure returns a download error', async (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, 'model.bin.part'));
  await assert.rejects(ensureModel({
    config: { modelDir: dir }, files: [{ name: 'model.bin', size: 4 }],
    mirrors: ['https://mirror.test'],
    fetchImpl: async () => new Response('data'),
    log: () => {},
  }), (e) => e.code === 'model-download-failed' && /EISDIR|EPERM|EACCES/.test(e.message));
});

test('ensureModel: cleanup removes numbered chunks only', async (t) => {
  const dir = tempDir(t);
  const notes = path.join(dir, 'model.bin.part.chunk-notes');
  fs.writeFileSync(notes, 'keep');
  fs.writeFileSync(path.join(dir, 'model.bin.part.chunk0'), 'stale');
  await ensureModel({
    config: { modelDir: dir }, files: [{ name: 'model.bin', size: 4 }],
    mirrors: ['https://mirror.test'], fetchImpl: async () => new Response('data'), log: () => {},
  });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['model.bin', path.basename(notes)]);
  assert.equal(fs.readFileSync(notes, 'utf8'), 'keep');
});

test('ensureModel: mirror credentials, private paths and query strings stay out of diagnostics', async (t) => {
  const dir = tempDir(t);
  const logs = [];
  const mirrors = ['https://demo:DEMO_PASSWORD@mirror.test/DEMO_PATH?key=DEMO_QUERY'];
  await assert.rejects(ensureModel({
    config: { modelDir: dir }, files: [{ name: 'model.bin', size: 4 }], mirrors,
    fetchImpl: async (url) => { throw new Error('Failed to fetch ' + url); },
    log: (message) => logs.push(message),
  }), (e) => {
    assert.equal(e.code, 'model-download-failed');
    assert.match(e.message, /mirror\.test/);
    assert.doesNotMatch(e.message, /DEMO/);
    return true;
  });
  assert.doesNotMatch(logs.join(' '), /DEMO/);
});

test('modelFilesPresent: verifies file sizes when metadata provides one', (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, 'a.bin'), '12345');
  assert.equal(modelFilesPresent(dir, [{ name: 'a.bin' }]), true);
  assert.equal(modelFilesPresent(dir, [{ name: 'a.bin', size: 5 }]), true);
  assert.equal(modelFilesPresent(dir, [{ name: 'a.bin', size: 6 }]), false);
  assert.equal(modelFilesPresent(dir, [{ name: 'missing.bin', size: 5 }]), false);
});

test('proxyBypassForUrl: honours NO_PROXY entries, suffixes and ports', () => {
  const env = { NO_PROXY: 'localhost, .modelscope.cn, example.org:8443' };
  assert.equal(proxyBypassForUrl('https://modelscope.cn/models/x', env), true);
  assert.equal(proxyBypassForUrl('https://sub.modelscope.cn/x', env), true);
  assert.equal(proxyBypassForUrl('https://evilmodelscope.cn/x', env), false);
  assert.equal(proxyBypassForUrl('https://example.org/x', { NO_PROXY: 'example.org:8443' }), false);
  assert.equal(proxyBypassForUrl('https://example.org:8443/x', { NO_PROXY: 'example.org:8443' }), true);
  assert.equal(proxyBypassForUrl('http://localhost/x', { NO_PROXY: 'localhost' }), true);
  assert.equal(proxyBypassForUrl('https://other.test/x', { NO_PROXY: 'localhost,.modelscope.cn' }), false);
  assert.equal(proxyBypassForUrl('https://any.test/x', {}), false);
  assert.equal(proxyBypassForUrl('https://any.test/x', { NO_PROXY: '*' }), true);
});

test('ensureModel: repairs an existing file with the wrong size', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.from('correct model content');
  fs.writeFileSync(path.join(dir, 'model.bin'), 'short');
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  await ensureModel({
    config: { modelDir: dir },
    files,
    mirrors: ['https://mirror.test'],
    fetchImpl: async () => new Response(data, { status: 200 }),
    log: () => {},
  });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'model.bin')), data);
});

test('ensureModel: ignoreNoAutoDownload lets setup download despite BILI_NO_AUTO_DOWNLOAD=1', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.from('setup downloads anyway');
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  await ensureModel({
    config: { modelDir: dir },
    files,
    env: { BILI_NO_AUTO_DOWNLOAD: '1' },
    mirrors: ['https://mirror.test'],
    fetchImpl: async () => new Response(data, { status: 200 }),
    log: () => {},
    ignoreNoAutoDownload: true,
  });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'model.bin')), data);
});

test('ensureModel: continues to the next mirror after a SHA256 mismatch', async (t) => {
  const dir = tempDir(t);
  const data = Buffer.from('good model bytes');
  const bad = Buffer.from('bad model bytes!'.slice(0, data.length));
  const files = [{ name: 'model.bin', size: data.length, sha256: sha256(data) }];
  const seen = [];
  const fakeFetch = async (url) => {
    seen.push(url);
    return new Response(url.includes('bad.test') ? bad : data, { status: 200 });
  };
  await ensureModel({
    config: { modelDir: dir },
    files,
    mirrors: ['https://bad.test', 'https://good.test'],
    fetchImpl: fakeFetch,
    log: () => {},
  });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'model.bin')), data);
  assert.ok(seen.some((u) => u.includes('bad.test')));
  assert.ok(seen.some((u) => u.includes('good.test')));
});

test('ensureModel: aborts a stuck download when the total timeout expires', async (t) => {
  const dir = tempDir(t);
  const files = [{ name: 'model.bin', size: 100, sha256: '0'.repeat(64) }];
  const fakeFetch = (_url, init = {}) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('network stuck')), 2000);
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal.reason || new Error('aborted'));
    }, { once: true });
  });
  await assert.rejects(
    ensureModel({
      config: { modelDir: dir },
      files,
      mirrors: ['https://mirror.test'],
      fetchImpl: fakeFetch,
      log: () => {},
      downloadTimeoutMs: 40,
    }),
    (e) => e.code === 'model-download-timeout'
  );
});
