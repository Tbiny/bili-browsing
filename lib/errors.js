// lib/errors.js — 统一错误类型：message 给人看，code 给程序看（原样透传到 CLI JSON / MCP 工具结果）
export class BiliError extends Error {
  constructor(message, code = '') {
    super(message);
    this.name = 'BiliError';
    this.code = code;
  }
}
