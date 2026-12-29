import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { joinTexts, modelDirPath, parseWavPcm, transcribeSamples, transcribeVideo } from '../lib/asr.js';
import { BiliError } from '../lib/errors.js';
import { MODEL_FILES } from '../lib/model.js';

// 构造 ffmpeg wav 封装格式的最小文件；extraChunk 用来验证非 fmt/data 块（含奇数长度补齐）会被正确跳过
function buildWav({ format = 1, channels = 1, sampleRate = 16000, bits = 16, samples = [0, 16384, -32768], extraChunk, withData = true } = {}) {
  const chunk = (id, body) => {
    const head = Buffer.alloc(8);
    head.write(id, 0, 'ascii');
    head.writeUInt32LE(body.length, 4);
    return Buffer.concat([head, body, body.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(format, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE((sampleRate * channels * bits) / 8, 8);
  fmt.writeUInt16LE((channels * bits) / 8, 12);
  fmt.writeUInt16LE(bits, 14);
  // 统一按每样本 2 字节布局；非 16bit 的用例在解析器读样本之前就该被拒绝
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((s, i) => data.writeInt16LE(s, i * 2));
  const chunks = [chunk('fmt ', fmt)];
  if (extraChunk) chunks.push(chunk('LIST', Buffer.from(extraChunk)));
  if (withData) chunks.push(chunk('data', data));
  const body = Buffer.concat(chunks);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

test('parseWavPcm: reads PCM16 mono samples as floats and the fmt sample rate', () => {
  const { samples, sampleRate } = parseWavPcm(buildWav({ samples: [0, 16384, -32768], sampleRate: 8000 }));
  assert.equal(sampleRate, 8000);
  assert.deepEqual([...samples], [0, 0.5, -1]);
});

test('parseWavPcm: skips extra chunks with odd-length padding before data', () => {
  const { samples } = parseWavPcm(buildWav({ extraChunk: 'abc' })); // 3 字节 → 1 字节补齐
  assert.equal(samples.length, 3);
});

test('parseWavPcm: tolerates a truncated data chunk', () => {
  const wav = buildWav({ samples: [1, 2, 3, 4] }).subarray(0, 12 + 24 + 8 + 6); // data 块声明 8 字节，实际只剩 6
  assert.equal(parseWavPcm(wav).samples.length, 3);
});

test('parseWavPcm: rejects anything that is not PCM 16bit mono', () => {
  const cases = [
    [Buffer.alloc(10), /RIFF\/WAVE/],
    [Buffer.from('RIFFxxxxWAVEjunk'), /缺少 data 块/],
    [buildWav({ format: 3 }), /wav 格式不支持/],     // IEEE float
    [buildWav({ channels: 2 }), /ch=2/],
    [buildWav({ bits: 8 }), /bits=8/],
  ];
  for (const [buf, re] of cases) {
    assert.throws(() => parseWavPcm(buf), (e) => e instanceof BiliError && e.code === 'bad-wav' && re.test(e.message));
  }
});

test('joinTexts: keeps CJK glued, separates words at chunk boundaries', () => {
  assert.equal(joinTexts(['你好', '世界']), '你好世界');
  assert.equal(joinTexts(['hello world', 'again']), 'hello world again');
  assert.equal(joinTexts(['第一段。', '第二段，']), '第一段。第二段，');
  assert.equal(joinTexts(['a', '', null, '2']), 'a 2');
  assert.equal(joinTexts([]), '');
});

// 假识别器：第 i 次 decode 返回 scripts[i]（用完后重复最后一项）
function fakeRecognizer(scripts) {
  const calls = [];
  let i = 0;
  const createStream = () => ({ acceptWaveform() {} });
  return {
    calls,
    createStream,
    decode: (stream) => calls.push(stream),
    getResult: () => ({ text: scripts[Math.min(i++, scripts.length - 1)] ?? '' }),
  };
}

test('transcribeSamples: 30s chunks, drops punctuation-only chunks and the trailing sliver', () => {
  const rec = fakeRecognizer(['第一段。', '。。。', '....', '第二段，', '不应出现']);
  const seconds = 30 + 30 + 30 + 10 + 0.2; // 3 个整块 + 10s + 0.2s 碎块
  const samples = new Float32Array(Math.round(seconds * 16000));
  const text = transcribeSamples(rec, samples, 16000);
  assert.equal(text, '第一段。第二段，');
  assert.equal(rec.calls.length, 4); // 0.2s 的碎块没有送进识别器
});

test('transcribeSamples: passes sampleRate and chunk sizes through', () => {
  const seen = [];
  const rec = {
    createStream: () => ({ acceptWaveform: (w) => seen.push(w) }),
    decode() {},
    getResult: () => ({ text: 'x' }),
  };
  transcribeSamples(rec, new Float32Array(16000 * 61), 16000);
  assert.deepEqual(seen.map((w) => [w.sampleRate, w.samples.length]), [[16000, 480000], [16000, 480000], [16000, 16000]]);
});

test('transcribeSamples: empty audio produces empty text without decoding', () => {
  const rec = fakeRecognizer(['x']);
  assert.equal(transcribeSamples(rec, new Float32Array(100), 16000), '');
  assert.equal(rec.calls.length, 0);
});

test('transcribeSamples: invalid sample rates fail before decoding a zero-length chunk', () => {
  const rec = { createStream: () => assert.fail('invalid audio must not reach the recognizer') };
  for (const rate of [0, -1, NaN]) {
    assert.throws(() => transcribeSamples(rec, new Float32Array(1), rate), (e) => e.code === 'bad-wav');
  }
});

test('modelDirPath: explicit overrides, project model dir, and user-dir fallback', () => {
  const projectRoot = path.resolve('/proj/bili');
  const userDir = path.resolve('/home/u/.dsh/bili-browsing/models/sensevoice');
  assert.equal(modelDirPath({ modelDir: ' models/x ' }, { projectRoot }), path.join(projectRoot, 'models', 'x'));
  assert.equal(modelDirPath({ modelDir: path.resolve('/abs/models') }, { projectRoot }), path.resolve('/abs/models'));
  assert.equal(modelDirPath({}, { projectRoot, userDir, exists: () => false }), userDir);
  const complete = (p) => p.startsWith(path.join(projectRoot, 'models', 'sensevoice'));
  const sizeOf = (p) => MODEL_FILES.find((f) => p.endsWith(f.name))?.size ?? -1;
  assert.equal(modelDirPath({}, { projectRoot, userDir, exists: complete, sizeOf }), path.join(projectRoot, 'models', 'sensevoice'));
});

test('transcribeVideo: rejects invalid maxSeconds before touching the network', async () => {
  for (const bad of [0, -1, NaN, Infinity, '600']) {
    await assert.rejects(transcribeVideo('BV1pEwvevEYU', { maxSeconds: bad }), (e) => e.code === 'bad-arg');
  }
});
