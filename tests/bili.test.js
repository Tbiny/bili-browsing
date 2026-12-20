import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertApiOk, buildWbiQuery, cleanText, getMixinKey, getPlayUrls, getVideoInfo, mapSearchItem, mapVideoInfo,
  parseDuration, pickStreams, resetWbiCache, searchVideos,
} from '../lib/bili.js';
import { BiliError } from '../lib/errors.js';

// bilibili-API-collect 文档里的示例 key；文档给出的 mixin_key 可用来独立校验混淆表
const IMG_KEY = '7cd084941338484aae1ad9425b84077c';
const SUB_KEY = '4932caff0ff746eab6f01bf08b70ac45';

test('WBI: mixin key matches the documented example', () => {
  assert.equal(getMixinKey(IMG_KEY + SUB_KEY), 'ea1db124af3c7062474693fa704f4ff8');
});

test('WBI: sorted query, filtered characters and w_rid (regression snapshot)', () => {
  const q = buildWbiQuery({ foo: 114, bar: 514, baz: 1919810 }, { imgKey: IMG_KEY, subKey: SUB_KEY, wts: 1702204169 });
  assert.equal(q, 'bar=514&baz=1919810&foo=114&wts=1702204169&w_rid=6149fdadf571698ca7e6a567265cd0ee');
});

test('WBI: percent-encodes non-ASCII, drops !\'()* from values, skips undefined', () => {
  const q = buildWbiQuery({ keyword: '机甲 测试', skip: undefined, also: null, q: "a!'()*b" }, { imgKey: IMG_KEY, subKey: SUB_KEY, wts: 1 });
  const [query, rid] = q.split('&w_rid=');
  assert.equal(query, 'keyword=%E6%9C%BA%E7%94%B2%20%E6%B5%8B%E8%AF%95&q=ab&wts=1');
  assert.match(rid, /^[0-9a-f]{32}$/);
});

test('cleanText: strips <em> highlight tags and decodes HTML entities', () => {
  assert.equal(
    cleanText('<em class="keyword">机甲</em> &amp; 高达 &lt;b&gt; &#39;x&#39; &#x1F600; &unknown;'),
    '机甲 & 高达 <b> \'x\' 😀 &unknown;'
  );
  assert.equal(cleanText(undefined), '');
});

test('parseDuration: MM:SS / HH:MM:SS / fallbacks', () => {
  assert.equal(parseDuration('12:34'), 754);
  assert.equal(parseDuration('1:02:03'), 3723);
  assert.equal(parseDuration('0:05'), 5);
  assert.equal(parseDuration('7'), 7);
  assert.equal(parseDuration(''), 0);
  assert.equal(parseDuration(undefined), 0);
});

test('assertApiOk: returns data, maps error codes with hints, rejects odd payloads', () => {
  assert.deepEqual(assertApiOk({ code: 0, data: { x: 1 } }, '搜索'), { x: 1 });
  assert.throws(
    () => assertApiOk({ code: -412, message: '请求被拦截' }, '搜索'),
    (e) => e instanceof BiliError && e.code === '-412' && /搜索 失败 code=-412/.test(e.message) && /风控/.test(e.message)
  );
  assert.throws(() => assertApiOk({ code: -999 }, '搜索'), (e) => e.code === '-999' && !/；/.test(e.message));
  for (const bad of [null, undefined, {}, { code: '0' }]) {
    assert.throws(() => assertApiOk(bad, '搜索'), (e) => e.code === 'bad-response');
  }
});

test('mapSearchItem: normalizes a raw search hit', () => {
  const r = mapSearchItem({
    type: 'video', bvid: 'BV1', title: '<em class="keyword">a</em> &amp; b', duration: '1:20',
    play: 5, video_review: 7, author: 'u', pubdate: 1, description: 'd'.repeat(200),
  });
  assert.deepEqual(r, {
    bvid: 'BV1', title: 'a & b', duration_sec: 80, play: 5, danmaku: 7, author: 'u', pubdate: 1, description: 'd'.repeat(120),
  });
});

test('mapVideoInfo: uses P1 duration, not the total across all parts', () => {
  const d = {
    bvid: 'BV1', aid: 1, title: 't', desc: 'x', duration: 11843, owner: { name: 'up' }, stat: { view: 9 },
    pages: [{ cid: 11, duration: 320 }, { cid: 12, duration: 11523 }],
  };
  assert.deepEqual(mapVideoInfo(d), {
    bvid: 'BV1', aid: 1, cid: 11, title: 't', description: 'x', duration_sec: 320, up: 'up', view: 9, pages_count: 2,
  });
  // 单 P 且没有分 P 时长：退回总时长
  assert.equal(mapVideoInfo({ ...d, pages: [{ cid: 5 }], duration: 100 }).duration_sec, 100);
  assert.throws(() => mapVideoInfo({ ...d, pages: [] }), /未能取到 cid/);
  assert.throws(() => mapVideoInfo(null), /未能取到 cid/);
});

test('pickStreams: prefers the lowest-bandwidth AVC stream ≥ 324p and exposes CDN backups', () => {
  const s = pickStreams({
    dash: {
      video: [
        { codecid: 12, baseUrl: 'https://c/hevc360', height: 360, bandwidth: 300000 },
        { codecid: 7, baseUrl: 'https://c/avc360', height: 360, bandwidth: 400000, backupUrl: ['https://b1/avc360'] },
        { codecid: 7, baseUrl: 'https://c/avc480', height: 480, bandwidth: 800000 },
      ],
      audio: [{ baseUrl: 'https://c/a132', bandwidth: 132000 }, { baseUrl: 'https://c/a64', bandwidth: 64000 }],
    },
  });
  assert.deepEqual(s, {
    video: 'https://c/avc360', videoBackups: ['https://b1/avc360'],
    audio: 'https://c/a64', audioBackups: [], quality: 'DASH 360p',
  });
});

test('pickStreams: falls back to any height, accepts snake_case keys, tolerates missing audio', () => {
  const low = pickStreams({ dash: { video: [{ codecid: 7, base_url: 'low', height: 144, bandwidth: 1, backup_url: ['b'] }] } });
  assert.equal(low.video, 'low');
  assert.deepEqual(low.videoBackups, ['b']);
  assert.equal(low.audio, null);
  assert.equal(low.quality, 'DASH 144p');
});

test('pickStreams: durl-only legacy video uses the muxed URL for both frames and ASR', () => {
  const s = pickStreams({ durl: [{ url: 'https://c/1.flv' }, { url: 'https://c/2.flv' }], accept_description: ['流畅 360P'] });
  assert.deepEqual(s, {
    video: 'https://c/1.flv', videoBackups: ['https://c/2.flv'], audio: 'https://c/1.flv', audioBackups: [], quality: '流畅 360P',
  });
  for (const empty of [null, {}, { dash: {} }, { durl: [] }]) assert.equal(pickStreams(empty), null);
});

// ---- 带注入 fetchJson 的接口层（不触网）----
const nav = () => ({
  code: -101,
  data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/IMGKEY.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/SUBKEY.png' } },
});

test('searchVideos: signs via nav keys (cached), maps hits and skips non-video entries', async () => {
  resetWbiCache();
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    if (url.endsWith('/x/web-interface/nav')) return nav();
    return { code: 0, data: { result: [{ type: 'video', bvid: 'BV1', title: 't', duration: '1:00' }, { type: 'ketang' }] } };
  };
  const results = await searchVideos('机甲', { page: 2, order: 'click', fetchJson });
  assert.deepEqual(results.map((r) => r.bvid), ['BV1']);
  const search = calls[1];
  assert.ok(search.startsWith('https://api.bilibili.com/x/web-interface/wbi/search/type?'));
  for (const part of ['search_type=video', 'keyword=%E6%9C%BA%E7%94%B2', 'order=click', 'page=2', 'wts=', 'w_rid=']) {
    assert.ok(search.includes(part), part);
  }
  // 第二次搜索复用缓存的 nav key
  await searchVideos('高达', { fetchJson });
  assert.equal(calls.filter((u) => u.endsWith('/nav')).length, 1);
});

test('searchVideos: validates arguments before any request and maps API errors', async () => {
  resetWbiCache();
  const calls = [];
  const fetchJson = async (url) => { calls.push(url); return url.endsWith('/nav') ? nav() : { code: -412 }; };
  for (const [keyword, opts] of [['', {}], ['  ', {}], ['x', { page: 0 }], ['x', { page: 1.5 }], ['x', { order: 'foo' }]]) {
    await assert.rejects(searchVideos(keyword, { ...opts, fetchJson }), (e) => e instanceof BiliError && calls.length === 0);
  }
  await assert.rejects(searchVideos('x', { fetchJson }), (e) => e.code === '-412' && /风控/.test(e.message));
});

test('getVideoInfo: rejects bad bvid locally, requests the view API otherwise', async () => {
  const calls = [];
  const fetchJson = async (url) => {
    calls.push(url);
    return { code: 0, data: { bvid: 'BV1pEwvevEYU', pages: [{ cid: 3, duration: 60 }], duration: 60 } };
  };
  await assert.rejects(getVideoInfo('not-a-bvid', { fetchJson }), (e) => e.code === 'bad-bvid');
  await assert.rejects(getVideoInfo(12345, { fetchJson }), (e) => e.code === 'bad-bvid');
  assert.equal(calls.length, 0);
  const info = await getVideoInfo('BV1pEwvevEYU', { fetchJson });
  assert.equal(info.cid, 3);
  assert.equal(calls[0], 'https://api.bilibili.com/x/web-interface/view?bvid=BV1pEwvevEYU');
});

test('getPlayUrls: requests anonymous DASH and fails clearly when nothing is playable', async () => {
  resetWbiCache();
  const calls = [];
  const make = (data) => async (url) => { calls.push(url); return url.endsWith('/nav') ? nav() : { code: 0, data }; };
  const play = await getPlayUrls('BV1pEwvevEYU', 3, { fetchJson: make({ dash: { video: [{ baseUrl: 'v', height: 360 }], audio: [] } }) });
  assert.equal(play.video, 'v');
  assert.ok(calls[1].startsWith('https://api.bilibili.com/x/player/wbi/playurl?'));
  for (const part of ['bvid=BV1pEwvevEYU', 'cid=3', 'fnval=16', 'try_look=1', 'w_rid=']) assert.ok(calls[1].includes(part), part);
  await assert.rejects(getPlayUrls('BV1pEwvevEYU', 3, { fetchJson: make({ dash: {} }) }), (e) => e.code === 'no-stream');
});
