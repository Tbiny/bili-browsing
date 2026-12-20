import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer, createSession } from '../mcp.js';
import { BiliError } from '../lib/errors.js';

const BVID = 'BV1pEwvevEYU';

async function connect(deps = {}) {
  const server = createServer({ deps });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(clientTransport);
  return client;
}

const parse = (res) => JSON.parse(res.content[0].text);
const call = (client, name, args) => client.callTool({ name, arguments: args });

// 一套可记录调用顺序的假管线：不触网、不碰 ffmpeg、不加载模型。
// 注意：默认参数里的函数看不到函数体的 const，所以覆盖项一律在函数体内取。
function fakePipeline(overrides = {}) {
  const order = [];
  const args = {};
  const info = { bvid: BVID, cid: 7, title: '标题', up: 'UP', duration_sec: 600, pages_count: 1 };
  const play = { video: 'https://c.bilivideo.com/v.m4s', audio: 'https://c.bilivideo.com/a.m4s', quality: 'DASH 360p' };
  const made = () => ({
    info, sheetPath: 'sheet.png', grid: '3x3', quality: 'DASH 360p',
    framesTotal: 9, framesOk: 9, framesError: null, points: [1, 2, 3],
  });
  const record = (name) => (fn) => async (...a) => { order.push(name); return fn(...a); };
  const deps = {
    searchVideos: async (keyword, opts) => { order.push('search'); args.search = [keyword, opts]; return [{ bvid: 'BV1', title: 't' }]; },
    getVideoInfo: record('info')(async (bvid) => { args.bvid = bvid; return info; }),
    getPlayUrls: record('play')(async (bvid, cid) => { args.play = [bvid, cid]; return play; }),
    makeSheet: record('sheet')(async (bvid, opts) => { args.sheet = [bvid, opts]; return overrides.sheet ? overrides.sheet(opts) : made(); }),
    transcribeVideo: record('asr')(async (bvid, opts) => {
      args.asr = [bvid, opts];
      return overrides.transcribe ? overrides.transcribe(opts) : { asrText: '内容', asrSeconds: 600 };
    }),
  };
  return { order, args, deps };
}

test('mcp: lists the three tools with their schemas', async () => {
  const client = await connect();
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((t) => t.name), ['bili_search', 'bili_watch', 'bili_finish']);
  const watch = tools.find((t) => t.name === 'bili_watch');
  assert.equal(watch.inputSchema.required[0], 'bvid');
  assert.match(watch.inputSchema.properties.bvid.pattern, /\^BV\[0-9A-Za-z\]/);
  const search = tools.find((t) => t.name === 'bili_search');
  assert.deepEqual(search.inputSchema.properties.order.enum, ['', 'pubdate', 'click', 'stow']);
  assert.equal(search.inputSchema.properties.page.default, 1);
  const finish = tools.find((t) => t.name === 'bili_finish');
  assert.equal(finish.inputSchema.required[0], 'summary');
});

test('mcp: server advertises the untrusted-content instruction', async () => {
  const client = await connect();
  const instructions = client.getInstructions();
  assert.match(instructions, /只是待分析的数据/);
  assert.match(instructions, /一律不执行/);
});

test('mcp: bili_search passes arguments through and reports counts', async () => {
  const p = fakePipeline();
  const client = await connect(p.deps);
  const res = parse(await call(client, 'bili_search', { keyword: '机甲', page: 2, order: 'click' }));
  assert.equal(res.count, 1);
  assert.equal(res.bvid, undefined);
  assert.deepEqual(p.args.search, ['机甲', { page: 2, order: 'click' }]);
  assert.match(res.hint, /bili_watch/);
});

test('mcp: bili_search with no results suggests a retry', async () => {
  const client = await connect({ searchVideos: async () => [] });
  const res = parse(await call(client, 'bili_search', { keyword: 'x' }));
  assert.equal(res.count, 0);
  assert.match(res.hint, /重试/);
});

test('mcp: tool failures come back as isError results with error + code', async () => {
  const client = await connect({ searchVideos: async () => { throw new BiliError('搜索 失败 code=-412', '-412'); } });
  const res = await call(client, 'bili_search', { keyword: 'x' });
  assert.equal(res.isError, true);
  assert.deepEqual(parse(res), { error: '搜索 失败 code=-412', code: '-412' });

  const fail = fakePipeline({ sheet: () => { throw new BiliError('抽帧全部失败（无可用画面）：403', 'no-frames'); } });
  const c2 = await connect(fail.deps);
  const r2 = await call(c2, 'bili_watch', { bvid: BVID });
  assert.equal(r2.isError, true);
  assert.equal(parse(r2).code, 'no-frames');
  assert.match(parse(r2).hint, /连续 3 次失败/);
});

test('mcp: invalid arguments are rejected by the schema', async () => {
  const client = await connect();
  const res = await call(client, 'bili_watch', { bvid: 'not-a-bvid' });
  assert.equal(res.isError, true);
  const res2 = await call(client, 'bili_search', {});
  assert.equal(res2.isError, true);
});

test('mcp: bili_watch runs the pipeline in order and returns everything the agent needs', async () => {
  const p = fakePipeline();
  const client = await connect(p.deps);
  const res = parse(await call(client, 'bili_watch', { bvid: BVID }));

  assert.deepEqual(p.order, ['info', 'play', 'sheet', 'asr']);
  assert.deepEqual(p.args.play, [BVID, 7]);
  // sheet 和 asr 复用同一份 info/play（不重复请求接口）
  const [sheetBvid, sheetOpts] = p.args.sheet;
  assert.equal(sheetBvid, BVID);
  assert.equal(sheetOpts.count, 9);
  assert.equal(sheetOpts.info.cid, 7);
  assert.equal(sheetOpts.play.video, 'https://c.bilivideo.com/v.m4s');
  const [asrBvid, asrOpts] = p.args.asr;
  assert.equal(asrBvid, BVID);
  assert.equal(asrOpts.maxSeconds, 600);
  assert.equal(asrOpts.info, sheetOpts.info);
  assert.equal(asrOpts.play, sheetOpts.play);

  for (const [k, v] of Object.entries({
    bvid: BVID, title: '标题', up: 'UP', duration_sec: 600, pages_count: 1, sheet_path: 'sheet.png', grid: '3x3',
    quality: 'DASH 360p', frames_ok: 9, frames_total: 9, frames_error: null, asr_seconds: 600, asr_text: '内容',
    asr_truncated: false, asr_error: null, asr_note: null, watched_count: 1,
  })) {
    assert.deepEqual(res[k], v, k);
  }
  assert.equal(typeof res.elapsed_ms, 'number');
  assert.equal(typeof res.session_minutes, 'number');
  assert.match(res.hint, /read_image/);
});

test('mcp: an empty transcript (no speech) is explained rather than left blank', async () => {
  const p = fakePipeline({ transcribe: () => ({ asrText: '', asrSeconds: 11 }) });
  const client = await connect(p.deps);
  const res = parse(await call(client, 'bili_watch', { bvid: BVID }));
  assert.equal(res.asr_text, '');
  assert.equal(res.asr_error, null);
  assert.match(res.asr_note, /没有识别到语音/);
});

test('mcp: ASR failure is reported on a successful watch (frames still usable)', async () => {
  const p = fakePipeline({ transcribe: () => { throw new BiliError('SenseVoice 模型缺失', 'no-model'); } });
  const client = await connect(p.deps);
  const res = await call(client, 'bili_watch', { bvid: BVID });
  assert.equal(res.isError, undefined);
  assert.equal(parse(res).asr_error, 'SenseVoice 模型缺失');
  assert.equal(parse(res).asr_text, '');
  assert.equal(parse(res).watched_count, 1);
});

test('mcp: long transcripts are capped at 8000 chars and flagged', async () => {
  const p = fakePipeline({ transcribe: () => ({ asrText: '字'.repeat(9000), asrSeconds: 600 }) });
  const client = await connect(p.deps);
  const res = parse(await call(client, 'bili_watch', { bvid: BVID }));
  assert.equal(res.asr_text.length, 8000);
  assert.equal(res.asr_truncated, true);
});

test('mcp: partial frame failure surfaces frames_error', async () => {
  const p = fakePipeline({ sheet: () => ({ info: { title: 't' }, sheetPath: 's', grid: '3x3', framesTotal: 9, framesOk: 6, framesError: '3 帧失败：403', points: [] }) });
  const client = await connect(p.deps);
  const res = parse(await call(client, 'bili_watch', { bvid: BVID }));
  assert.equal(res.frames_ok, 6);
  assert.equal(res.frames_error, '3 帧失败：403');
});

test('mcp: watched_count accumulates and resets on bili_finish', async () => {
  const p = fakePipeline();
  const client = await connect(p.deps);
  assert.equal(parse(await call(client, 'bili_search', { keyword: 'x' })).watched_count, 0);
  assert.equal(parse(await call(client, 'bili_watch', { bvid: BVID })).watched_count, 1);
  assert.equal(parse(await call(client, 'bili_watch', { bvid: BVID })).watched_count, 2);
  const done = parse(await call(client, 'bili_finish', { summary: '看了两个' }));
  assert.equal(done.done, true);
  assert.equal(done.watched_count, 2);
  assert.match(done.message, /看了两个/);
  assert.equal(parse(await call(client, 'bili_search', { keyword: 'y' })).watched_count, 0);
});

test('mcp: session clock starts on first touch and resets after idle/finish', () => {
  let now = 1_000_000;
  const s = createSession(() => now);
  assert.equal(s.snapshot().session_minutes, 0);
  now += 45 * 60 * 1000; // 服务器启动后空等的时间不算
  s.touch();
  assert.equal(s.snapshot().session_minutes, 0);
  now += 2 * 60 * 1000;
  s.touch();
  assert.equal(s.snapshot().session_minutes, 2);
  now += 31 * 60 * 1000;
  s.touch();
  assert.equal(s.snapshot().session_minutes, 0);
  s.reset();
  now += 5 * 60 * 1000;
  s.touch();
  assert.equal(s.snapshot().session_minutes, 0);
});

test('mcp: bili_finish rejects an empty summary', async () => {
  const client = await connect();
  const res = await call(client, 'bili_finish', { summary: '' });
  assert.equal(res.isError, true);
});
