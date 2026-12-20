import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertAllowedUrl, assertPublicResolve, biliFetchJson, ensureConnectAttemptTimeout, isReservedIp, parseIpv6,
} from '../lib/http.js';
import { BiliError } from '../lib/errors.js';

const PUBLIC = [{ address: '103.151.151.134', family: 4 }];
const lookupPublic = async () => PUBLIC;

test('assertAllowedUrl: allows Bilibili API and CDN hosts', () => {
  assert.equal(
    assertAllowedUrl('https://api.bilibili.com/x/web-interface/nav').hostname,
    'api.bilibili.com'
  );
  assert.equal(
    assertAllowedUrl('https://upos-sz-mirror08c.bilivideo.com/x').hostname,
    'upos-sz-mirror08c.bilivideo.com'
  );
  for (const u of [
    'https://i0.hdslb.com/a.png',
    'https://xy123.bilivideo.cn/a',
    'https://api.biliapi.net/x',
    'https://www.bilibili.tv/',
    'HTTPS://API.BILIBILI.COM./x',          // 大小写与结尾的点
    'https://user:pw@api.bilibili.com/x',   // userinfo 不影响 host 判定
    'https://api.bilibili.com:8443/x',
  ]) {
    assert.doesNotThrow(() => assertAllowedUrl(u), BiliError, u);
  }
});

test('assertAllowedUrl: rejects non-allowlisted, local, private, non-http', () => {
  const bad = [
    'http://127.0.0.1/x',
    'http://2130706433/x',                    // 整数形式的 IPv4，被 URL 解析成 127.0.0.1
    'http://localhost/x',
    'https://foo.localhost/x',
    'https://printer.local/',
    'http://192.168.1.1/x',
    'https://example.com/x',
    'https://api.bilibili.com.evil.com/x',   // 后缀伪装
    'https://evilbilivideo.com/x',            // 少了点号边界
    'https://api.bilibili.com@evil.com/',    // userinfo 伪装
    'file:///etc/passwd',
    'ftp://api.bilibili.com/x',
    'javascript:alert(1)',
    'http://[::1]/x',
    'http://[::ffff:127.0.0.1]/x',
  ];
  for (const u of bad) assert.throws(() => assertAllowedUrl(u), BiliError, u);
  assert.throws(() => assertAllowedUrl('not a url'), BiliError);
});

test('parseIpv6: handles ::, embedded IPv4 and rejects malformed input', () => {
  assert.equal(parseIpv6('::'), 0n);
  assert.equal(parseIpv6('::1'), 1n);
  assert.equal(parseIpv6('2001:DB8::1'), (0x20010db8n << 96n) | 1n);
  assert.equal(parseIpv6('2001:0db8:0000:0000:0000:0000:0000:0001'), parseIpv6('2001:db8::1'));
  assert.equal(parseIpv6('::ffff:127.0.0.1'), (0xffffn << 32n) | 0x7f000001n);
  assert.equal(parseIpv6('::ffff:7f00:1'), parseIpv6('::ffff:127.0.0.1'));
  assert.equal(parseIpv6('2001:db8::192.0.2.1'), parseIpv6('2001:db8::c000:201')); // 末尾内嵌 IPv4 的两种写法
  assert.equal(parseIpv6('fe80::1%eth0'), (0xfe80n << 112n) | 1n); // 去掉 zone id
  for (const bad of ['1::2::3', '12345::', '1:2:3', '::ffff:999.1.1.1', 'gg::1', '127.0.0.1', '']) {
    assert.equal(parseIpv6(bad), null, bad);
  }
});

test('isReservedIp: IPv4 private/reserved ranges', () => {
  for (const ip of ['0.1.2.3', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.1.1', '172.16.0.1', '172.31.255.255',
    '192.0.2.1', '192.168.1.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '240.0.0.1', '255.255.255.255']) {
    assert.equal(isReservedIp(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '103.151.151.134', '172.32.0.1', '100.63.255.255', '100.128.0.1', '1.1.1.1']) {
    assert.equal(isReservedIp(ip), false, ip);
  }
});

test('isReservedIp: IPv6 loopback/ULA/link-local/multicast/mapped are reserved', () => {
  for (const ip of ['::', '::1', 'fc00::1', 'fd12:3456::1', 'fe80::1', 'fe80::1%eth0', 'ff02::1', '::127.0.0.1',
    '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:10.0.0.1', '::ffff:192.168.1.1', '::ffff:169.254.169.254',
    '2001:db8::1', '2001::1', '2002:7f00:1::', '3fff::1', 'not-an-ip']) {
    assert.equal(isReservedIp(ip), true, ip);
  }
  for (const ip of ['2400:3200::1', '240e::1', '2001:4860:4860::8888', '::ffff:8.8.8.8']) {
    assert.equal(isReservedIp(ip), false, ip);
  }
});

test('assertPublicResolve: passes for IP literals and public answers', async () => {
  await assert.doesNotReject(assertPublicResolve('8.8.8.8'));
  await assert.doesNotReject(assertPublicResolve('api.bilibili.com', lookupPublic));
});

test('assertPublicResolve: rejects answers pointing at private space and wraps DNS failures', async () => {
  for (const address of ['127.0.0.1', '10.0.0.1', '::1', '::ffff:127.0.0.1', 'fd00::1']) {
    await assert.rejects(
      assertPublicResolve('api.bilibili.com', async () => [{ address, family: address.includes(':') ? 6 : 4 }]),
      (e) => e instanceof BiliError && e.code === 'private-resolve' && e.message.includes(address)
    );
  }
  await assert.rejects(
    assertPublicResolve('api.bilibili.com', async () => { throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' }); }),
    (e) => e instanceof BiliError && e.code === 'dns' && /ENOTFOUND/.test(e.message)
  );
  await assert.rejects(assertPublicResolve('api.bilibili.com', async () => []), (e) => e.code === 'dns');
});

const jsonResponse = (body, init = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), {
  status: 200, headers: { 'content-type': 'application/json' }, ...init,
});
const connectTimeout = () => Object.assign(new TypeError('fetch failed'), {
  cause: Object.assign(new Error('Connect Timeout Error'), { code: 'UND_ERR_CONNECT_TIMEOUT' }),
});

test('biliFetchJson: retries network failures and keeps the underlying cause in the message', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (calls < 3) throw connectTimeout();
    return jsonResponse({ code: 0, data: { ok: true } });
  };
  const json = await biliFetchJson('https://api.bilibili.com/x', { fetchImpl, lookupImpl: lookupPublic });
  assert.deepEqual(json, { code: 0, data: { ok: true } });
  assert.equal(calls, 3);
});

test('biliFetchJson: gives up after the retries with a BiliError that names the cause', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; throw connectTimeout(); };
  await assert.rejects(
    biliFetchJson('https://api.bilibili.com/x', { fetchImpl, lookupImpl: lookupPublic }),
    (e) => e instanceof BiliError && e.code === 'network' && /UND_ERR_CONNECT_TIMEOUT/.test(e.message)
  );
  assert.equal(calls, 3);
});

test('biliFetchJson: HTTP errors, redirects and bad JSON are not retried', async () => {
  const cases = [
    [() => jsonResponse('', { status: 412 }), 'http-412', /HTTP 412/],
    [() => jsonResponse('', { status: 302, headers: { location: 'https://example.com/' } }), 'http-302', /HTTP 302/],
    [() => jsonResponse('<html>blocked</html>'), 'bad-json', /非 JSON/],
  ];
  for (const [make, code, re] of cases) {
    let calls = 0;
    await assert.rejects(
      biliFetchJson('https://api.bilibili.com/x', { fetchImpl: async () => { calls++; return make(); }, lookupImpl: lookupPublic }),
      (e) => e instanceof BiliError && e.code === code && re.test(e.message)
    );
    assert.equal(calls, 1, code);
  }
});

test('biliFetchJson: our own timeout is reported as timeout and not retried', async () => {
  let calls = 0;
  const fetchImpl = async (u, { signal }) => {
    calls++;
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      const e = new Error('The operation was aborted');
      e.name = 'AbortError';
      reject(e);
    }));
  };
  await assert.rejects(
    biliFetchJson('https://api.bilibili.com/x', { fetchImpl, lookupImpl: lookupPublic, timeoutMs: 50 }),
    (e) => e.code === 'timeout'
  );
  assert.equal(calls, 1);
});

test('biliFetchJson: oversized responses are rejected', async () => {
  await assert.rejects(
    biliFetchJson('https://api.bilibili.com/x', {
      fetchImpl: async () => new Response('x', { headers: { 'content-length': String(9 * 1024 * 1024) } }),
      lookupImpl: lookupPublic,
    }),
    (e) => e.code === 'too-large'
  );
});

test('biliFetchJson: validates host and resolution before touching the network', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return jsonResponse({}); };
  await assert.rejects(biliFetchJson('https://evil.com/x', { fetchImpl, lookupImpl: lookupPublic }), BiliError);
  await assert.rejects(
    biliFetchJson('https://api.bilibili.com/x', { fetchImpl, lookupImpl: async () => [{ address: '10.0.0.1', family: 4 }] }),
    BiliError
  );
  assert.equal(calls, 0);
});

test('ensureConnectAttemptTimeout: raises the 250ms default, respects larger explicit values', () => {
  const make = (current) => {
    const net = { value: current, set(v) { this.value = v; } };
    net.getDefaultAutoSelectFamilyAttemptTimeout = () => net.value;
    net.setDefaultAutoSelectFamilyAttemptTimeout = (v) => { net.set(v); };
    return net;
  };
  const low = make(250);
  ensureConnectAttemptTimeout(low);
  assert.equal(low.value, 3000);

  const high = make(5000);
  ensureConnectAttemptTimeout(high);
  assert.equal(high.value, 5000);

  // 旧版 Node 没有 getter：仍然要能设置
  const legacy = { value: 250, setDefaultAutoSelectFamilyAttemptTimeout(v) { this.value = v; } };
  ensureConnectAttemptTimeout(legacy);
  assert.equal(legacy.value, 3000);

  assert.doesNotThrow(() => ensureConnectAttemptTimeout({}));
});
