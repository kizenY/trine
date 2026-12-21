// 主管收件箱（~/.claude-float/inbox.json）的读写。
//
// 这份文件归 claude-float 写（浮窗、push.js），这里只读，以及原子地把个别消息标成已读。
// 为了不破坏它：格式、字段顺序、上限都与 claude-float 的 inbox.js 保持一致；
// 读改写全程持有同一个 `<file>.lock`（open 'wx'），落盘用「临时文件 + rename」原子替换。
// 并发安全的前提是双方用同一个锁协议，所以这里不要自创别的锁文件名 / 写法。
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const MAX_MESSAGES = 200; // 与 claude-float 一致：只留最近 200 条
const MAX_TEXT = 12000;
const LOCK_STALE_MS = 10000;
const LOCK_WAIT_MS = 5000;
const TRANSIENT = new Set(['EPERM', 'EACCES', 'EBUSY']); // Windows 上并发 rename/open 会偶发

function inboxPath() {
  // 扩展进程的白名单环境里没有 CLAUDE_FLOAT_INBOX；它只用于测试 / 排障。
  if (process.env.CLAUDE_FLOAT_INBOX) return path.resolve(process.env.CLAUDE_FLOAT_INBOX);
  return path.join(os.homedir(), '.claude-float', 'inbox.json');
}

function newId(at = Date.now()) {
  return `m-${at.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
}

function normalize(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((m) => m && typeof m === 'object' && typeof m.text === 'string')
    .map((m) => {
      const msg = {
        id: typeof m.id === 'string' && m.id ? m.id : newId(),
        at: Number.isFinite(m.at) ? m.at : Date.now(),
        text: m.text.slice(0, MAX_TEXT),
        read: m.read === true,
      };
      if (Number.isFinite(m.playedAt)) msg.playedAt = m.playedAt;
      return msg;
    });
}

function load(filePath = inboxPath()) {
  try {
    return normalize(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    return []; // 没有文件 / 写坏了：当空收件箱，不在这里修它
  }
}

// 与 claude-float 相同的落盘方式：临时文件 + rename；只保留最新 MAX_MESSAGES 条
function save(list, filePath = inboxPath()) {
  const kept = normalize(list).slice(-MAX_MESSAGES);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(kept, null, 2));
  let lastErr;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      fs.renameSync(tmp, filePath);
      return kept;
    } catch (e) {
      lastErr = e;
      if (!TRANSIENT.has(e.code)) break;
      sleepMs(15);
    }
  }
  try {
    fs.unlinkSync(tmp);
  } catch {
    // 临时文件可能已被 rename / 清理
  }
  throw lastErr;
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function withLock(fn, filePath = inboxPath()) {
  const lock = `${filePath}.lock`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const started = Date.now();
  let fd = null;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx');
      break;
    } catch (e) {
      if (e.code !== 'EEXIST' && !TRANSIENT.has(e.code)) throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lock);
          continue;
        }
      } catch {
        // 锁刚好被释放：下一轮重抢
      }
      if (Date.now() - started > LOCK_WAIT_MS) throw new Error('收件箱正被其他进程写入，请稍后重试');
      sleepMs(25);
    }
  }
  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // 已关闭
    }
    try {
      fs.unlinkSync(lock);
    } catch {
      // 已被 stale 清理
    }
  }
}

function unreadCount(list) {
  return (list || []).filter((m) => !m.read).length;
}

/** 标一条已读；已经读过的不重复改 playedAt。找不到返回 null。 */
function markRead(id, filePath = inboxPath()) {
  return withLock(() => {
    const list = load(filePath);
    const msg = list.find((m) => m.id === id);
    if (!msg) return null;
    if (!msg.read) {
      msg.read = true;
      msg.playedAt = Date.now();
      save(list, filePath);
    }
    return msg;
  }, filePath);
}

/** 全部标已读，返回这次真正改动的条数 */
function markAllRead(filePath = inboxPath()) {
  return withLock(() => {
    const list = load(filePath);
    let changed = 0;
    for (const m of list) {
      if (!m.read) {
        m.read = true;
        m.playedAt = Date.now();
        changed++;
      }
    }
    if (changed) save(list, filePath);
    return changed;
  }, filePath);
}

module.exports = {
  MAX_MESSAGES,
  MAX_TEXT,
  inboxPath,
  newId,
  normalize,
  load,
  save,
  withLock,
  unreadCount,
  markRead,
  markAllRead,
};
