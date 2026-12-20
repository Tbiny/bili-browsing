// lib/bili.js — B 站接口：搜索(WBI 签名) / 视频信息(bvid→cid) / playurl DASH 流地址
// 签名、响应解析、挑流都是纯函数并单独导出，网络调用通过可注入的 fetchJson 走 http.js。
import { createHash } from 'node:crypto';
import { BiliError, biliFetchJson } from './http.js';

const API = 'https://api.bilibili.com';

export const BVID_RE = /^BV[0-9A-Za-z]{8,12}$/;
export const SEARCH_ORDERS = ['', 'pubdate', 'click', 'stow'];

// ---- WBI 签名（参考 bilibili-API-collect 的标准实现）----
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

export function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((i) => orig[i]).join('').slice(0, 32);
}

// MD5 并非安全用途：B 站 WBI 签名协议本身规定 w_rid = md5(query + mixinKey)，
// 算法由服务端约定，无法更换为更强的哈希。
function md5(s) {
  return createHash('md5').update(s).digest('hex');
}

// 对参数签名：加 wts、过滤 value 中的 "!'()*" 字符、按 key 排序、md5(query+mixinKey)
export function buildWbiQuery(params, { imgKey, subKey, wts }) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const clean = {};
  for (const [k, v] of Object.entries({ ...params, wts })) {
    if (v === undefined || v === null) continue;
    clean[k] = String(v).replace(/[!'()*]/g, '');
  }
  const query = Object.keys(clean)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(clean[k])}`)
    .join('&');
  return `${query}&w_rid=${md5(query + mixinKey)}`;
}

// 缓存 nav 里的 img/sub key（30 分钟）
let wbiCache = { keys: null, at: 0 };

async function getWbiKeys(fetchJson) {
  const now = Date.now();
  if (wbiCache.keys && now - wbiCache.at < 30 * 60 * 1000) return wbiCache.keys;
  const nav = await fetchJson(`${API}/x/web-interface/nav`);
  const wbi = nav?.data?.wbi_img; // 匿名访问时 code 为 -101，但 wbi_img 照常返回
  if (!wbi?.img_url || !wbi?.sub_url) throw new BiliError('nav 接口未返回 wbi_img，可能被风控', 'no-wbi');
  const keyOf = (u) => String(u).split('/').pop().split('.')[0];
  wbiCache = { keys: { imgKey: keyOf(wbi.img_url), subKey: keyOf(wbi.sub_url) }, at: now };
  return wbiCache.keys;
}

// 测试用：清掉 nav key 缓存
export function resetWbiCache() {
  wbiCache = { keys: null, at: 0 };
}

export async function signWbi(params, { fetchJson = biliFetchJson } = {}) {
  const { imgKey, subKey } = await getWbiKeys(fetchJson);
  return buildWbiQuery(params, { imgKey, subKey, wts: Math.floor(Date.now() / 1000) });
}

const API_ERROR_HINTS = {
  '-412': '触发风控（-412）。可在 config.json 里配置登录后的 sessdata 再试',
  '-403': '权限不足（-403），通常需要登录 cookie（sessdata）',
  '-404': '内容不存在（-404）',
};

export function assertApiOk(json, what) {
  if (!json || typeof json.code !== 'number') throw new BiliError(`${what}: 响应结构异常`, 'bad-response');
  if (json.code !== 0) {
    const hint = API_ERROR_HINTS[String(json.code)];
    throw new BiliError(`${what} 失败 code=${json.code} ${json.message || ''}${hint ? '；' + hint : ''}`, String(json.code));
  }
  return json.data;
}

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, e) => {
    if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? whole;
    const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

// 搜索接口的标题/简介带 <em class="keyword"> 高亮标签和 HTML 实体，两层都要还原
export function cleanText(s) {
  return decodeEntities(String(s || '').replace(/<\/?em[^>]*>/g, ''));
}

// "MM:SS" / "HH:MM:SS" → 秒
export function parseDuration(s) {
  const parts = String(s || '0:00').split(':').map((x) => parseInt(x, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

export function mapSearchItem(r) {
  return {
    bvid: r.bvid,
    title: cleanText(r.title),
    duration_sec: parseDuration(r.duration),
    play: r.play ?? 0,
    danmaku: r.video_review ?? 0,
    author: r.author,
    pubdate: r.pubdate,
    description: cleanText(r.description).slice(0, 120),
  };
}

// ---- 搜索 ----
export async function searchVideos(keyword, { page = 1, order = '', fetchJson = biliFetchJson } = {}) {
  if (!keyword || !String(keyword).trim()) throw new BiliError('搜索关键词不能为空');
  if (!Number.isInteger(page) || page < 1) throw new BiliError(`page 必须是 >= 1 的整数（收到：${page}）`, 'bad-arg');
  if (!SEARCH_ORDERS.includes(order)) throw new BiliError(`order 只能是空/pubdate/click/stow（收到：${order}）`, 'bad-arg');
  const signed = await signWbi({
    search_type: 'video',
    keyword: String(keyword),
    order,
    duration: 0,
    tids: 0,
    page,
  }, { fetchJson });
  const json = await fetchJson(`${API}/x/web-interface/wbi/search/type?${signed}`);
  const data = assertApiOk(json, '搜索');
  const list = Array.isArray(data?.result) ? data.result.filter((r) => r.type === 'video') : [];
  return list.map(mapSearchItem);
}

// ---- 视频信息（bvid → cid 等）----
// 只看 P1：流地址取 pages[0].cid，所以时长也必须用 P1 的时长（d.duration 是全部分 P 的总和）
export function mapVideoInfo(d) {
  const page0 = d?.pages?.[0];
  if (!page0?.cid) throw new BiliError('未能取到 cid');
  return {
    bvid: d.bvid,
    aid: d.aid,
    cid: page0.cid,
    title: cleanText(d.title),
    description: cleanText(d.desc).slice(0, 300),
    duration_sec: page0.duration || d.duration,
    up: d.owner?.name,
    view: d.stat?.view,
    pages_count: d.pages?.length || 1,
  };
}

export async function getVideoInfo(bvid, { fetchJson = biliFetchJson } = {}) {
  if (typeof bvid !== 'string' || !BVID_RE.test(bvid)) throw new BiliError(`bvid 格式不对: ${bvid}`, 'bad-bvid');
  const json = await fetchJson(`${API}/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`);
  return mapVideoInfo(assertApiOk(json, '视频信息'));
}

// ---- playurl：DASH 流地址（不下载整段）----
const AVC_CODECID = 7;
const MIN_VIDEO_HEIGHT = 324;
const firstUrl = (s) => s?.baseUrl || s?.base_url || null;
const backupsOf = (s) => (s?.backupUrl || s?.backup_url || []).filter(Boolean);
const byBandwidth = (a, b) => (a.bandwidth || 0) - (b.bandwidth || 0);

// 挑流策略：视频取高度 >= 324 且带宽最小的流（拼图只缩到 360 宽），同等条件下优先 AVC（解码兼容性最好）；
// 音频取带宽最小的流（ASR 只需要听得清）。主地址失败时还有 *Backups 里的备用 CDN。
export function pickStreams(d) {
  const dash = d?.dash;
  if (!dash?.video?.length) {
    // 某些老视频只有 durl（音视频合一的直链）：抽帧和 ASR 都用它
    const seg = d?.durl?.[0];
    if (!seg?.url) return null;
    return {
      video: seg.url,
      videoBackups: (d.durl.slice(1)).map((x) => x.url).filter(Boolean),
      audio: seg.url,
      audioBackups: [],
      quality: d.accept_description?.[0] || 'durl',
    };
  }
  const tall = dash.video.filter((v) => (v.height || 0) >= MIN_VIDEO_HEIGHT);
  const preferAvc = (a, b) => (a.codecid !== AVC_CODECID) - (b.codecid !== AVC_CODECID);
  const video = [...(tall.length ? tall : dash.video)].sort((a, b) => preferAvc(a, b) || byBandwidth(a, b))[0];
  const audio = dash.audio?.length
    ? [...dash.audio].sort(byBandwidth)[0]
    : (dash.dolby?.audio?.[0] || dash.flac?.audio || null);
  return {
    video: firstUrl(video),
    videoBackups: backupsOf(video),
    audio: firstUrl(audio),
    audioBackups: backupsOf(audio),
    quality: `DASH ${video.height}p`,
  };
}

export async function getPlayUrls(bvid, cid, { fetchJson = biliFetchJson } = {}) {
  // 匿名访问的已知约束：fnval=16（基础 DASH）+ try_look=1（游客试看）；
  // fnval=404（4K/HDR 标志）在未登录时会报 -400。
  const signed = await signWbi({
    bvid,
    cid,
    qn: 0,
    fnval: 16,
    fnver: 0,
    try_look: 1,
  }, { fetchJson });
  const json = await fetchJson(`${API}/x/player/wbi/playurl?${signed}`);
  const streams = pickStreams(assertApiOk(json, 'playurl'));
  if (!streams?.video) throw new BiliError('playurl 未返回可用的视频流（可能需要登录 cookie）', 'no-stream');
  return streams;
}
