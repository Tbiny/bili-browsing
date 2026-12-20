// tests/fixtures/fake-ffmpeg.js — 假 ffmpeg：按环境变量 FAKE_FFMPEG_MODE 模拟几种进程行为，
// 用来测 lib/ffmpeg.js 的成功 / 非 0 退出 / 超时 / 提前退出等路径（不依赖真的 ffmpeg）。
//   echo     把 stdin 原样写到 stdout 后退出 0（模拟抽帧/拼图成功）
//   noframe  什么都不输出，退出 0（模拟选点越界）
//   fail     往 stderr 写一段话后退出 2
//   exitnow  不读 stdin 立刻退出 1
//   hang     一直不退出
import { setTimeout as delay } from 'node:timers/promises';

const mode = process.env.FAKE_FFMPEG_MODE || 'echo';

if (mode === 'fail') {
  process.stderr.write('Input #0, http\nServer returned 403 Forbidden\n');
  process.exit(2);
}
if (mode === 'exitnow') process.exit(1);
if (mode === 'noframe') process.exit(0);
if (mode === 'hang') {
  await delay(60000);
  process.exit(0);
}
const chunks = [];
for await (const c of process.stdin) chunks.push(c);
process.stdout.write(Buffer.concat(chunks));
