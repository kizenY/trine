#!/usr/bin/env node
// 主管收件箱 —— trine 扩展（apiVersion 1）。
//
// 只读 claude-float 的 ~/.claude-float/inbox.json，把主管推来的消息列成 trine 面板；
// 「朗读」是 web 的本地 speak 效果，「已读 / 全部已读」通过 invoke 回调这里原子地更新 read 字段。
// 不碰其他会话消息、不发消息、不联网。
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { load, markRead, markAllRead } = require('../lib/inbox');
const { buildView, clampLimit } = require('../lib/view');

// 扩展进程的白名单环境里没有 SUPERVISOR_INBOX_CONFIG；它只用于测试 / 排障。
const CONFIG_FILE = process.env.SUPERVISOR_INBOX_CONFIG
  ? path.resolve(process.env.SUPERVISOR_INBOX_CONFIG)
  : path.join(os.homedir(), '.trine', 'supervisor-inbox.json');

/** 语速等可选配置；文件不存在 / 写坏就用默认值 */
function readConfig() {
  try {
    const conf = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    return conf && typeof conf === 'object' ? conf : {};
  } catch {
    return {};
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let raw = '';
    process.stdin.on('data', (c) => {
      raw += c;
    });
    process.stdin.on('end', () => resolve(raw));
    process.stdin.on('error', () => resolve(raw));
  });
}

function out(obj) {
  process.stdout.write(JSON.stringify(obj));
}

function error(code, message) {
  return { error: { code, message: String(message).slice(0, 500) } };
}

/** 视图分页参数：args.query 里可带 `limit=<条数>`（如 "limit=20"），限制只下发最近若干条 */
function limitFromArgs(args) {
  const query = args && typeof args.query === 'string' ? args.query : '';
  const match = /(?:^|[\s&])limit=(\d+)(?:$|[\s&])/.exec(query);
  if (match === null) return undefined;
  return clampLimit(match[1]);
}

/** 处理一次调用；输入是扩展契约里的 JSON，返回要写回 stdout 的对象 */
function run(input) {
  const op = input && input.op;
  const context = (input && input.context) || {};
  const args = (input && input.args) || {};
  if (op === 'view') {
    const conf = readConfig();
    const limit = limitFromArgs(args);
    return {
      view: buildView(load(), {
        features: context.features,
        rate: conf.rate,
        ...(limit === undefined ? {} : { limit }),
        // 手机助手据此把回复目标锁到主管会话，不再按「最近活动」猜
        targetSessionId: conf.supervisorSessionId,
      }),
    };
  }
  if (op === 'action') {
    const params = args.params || {};
    if (args.actionId === 'read-all' || params.scope === 'all') {
      const changed = markAllRead();
      return { ok: true, message: changed > 0 ? `已把 ${changed} 条标为已读` : '没有未读消息' };
    }
    // 条目的「已读」动作带 params.id；也接受宿主把 itemId 放在 args 里
    const id = typeof params.id === 'string' && params.id ? params.id : args.itemId;
    if (typeof id === 'string' && id !== '') {
      const msg = markRead(id);
      if (msg === null) return error('not_found', '找不到这条消息（可能已被清理）');
      return { ok: true, message: '已标为已读' };
    }
    return error('unsupported', '不支持的操作');
  }
  return error('unsupported', `不支持 op：${String(op)}`);
}

function main() {
  readStdin().then((raw) => {
    let input = {};
    try {
      input = raw.trim() === '' ? {} : JSON.parse(raw);
      out(run(input));
    } catch (err) {
      out(error('io', err instanceof Error ? err.message : String(err)));
    }
  });
}

if (require.main === module) main();

module.exports = { CONFIG_FILE, readConfig, run };
