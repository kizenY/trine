// 把 ~/.claude-float/inbox.json 的消息转成 trine 扩展视图（apiVersion 1 的视图词汇）。
//
// 约束（见 docs/EXTENSIONS.md）：
// - 只渲染结构化数据，不返回 HTML；文字都当纯文本。
// - speak / speak.stop 需要特性协商：只有 context.features 里含 speak（新 web + 新 agent）才输出，
//   否则旧 agent 会把整份视图判为无效。旧的「已读」动作只是 invoke，不受特性影响。
'use strict';

const MAX_TITLE = 120;
const MAX_SUBTITLE = 500;
const MIN_RATE = 0.5;
const MAX_RATE = 2;
/** 单次视图最多返回多少条（与宿主 ExtWireSection.items 上限一致） */
const MAX_ITEMS = 200;

function pad2(n) {
  return String(n).padStart(2, '0');
}

/** 本地时间 MM-DD HH:mm */
function formatAt(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return '';
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function clampRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return undefined;
  return Math.min(MAX_RATE, Math.max(MIN_RATE, n));
}

/** 单页条数：整数 1–200；缺省 / 非法返回 undefined（调用方决定默认值） */
function clampLimit(limit) {
  const n = Number(limit);
  if (!Number.isFinite(n)) return undefined;
  const int = Math.trunc(n);
  if (int < 1) return undefined;
  return Math.min(MAX_ITEMS, int);
}

/** 条目标题取第一行；多出来的部分放 subtitle，点开看全文 */
function splitTitle(text) {
  const trimmed = String(text).trim() || '（无内容）';
  const nl = trimmed.indexOf('\n');
  if (nl < 0) {
    return trimmed.length > MAX_TITLE
      ? { title: trimmed.slice(0, MAX_TITLE - 1) + '…', subtitle: undefined }
      : { title: trimmed, subtitle: undefined };
  }
  const first = trimmed.slice(0, nl).trim();
  const rest = trimmed.slice(nl + 1).trim();
  const title = first.length > MAX_TITLE ? first.slice(0, MAX_TITLE - 1) + '…' : first || '（无标题）';
  return { title, subtitle: rest.slice(0, MAX_SUBTITLE) };
}

/**
 * @param {Array<{id:string,at:number,text:string,read:boolean,playedAt?:number}>} messages
 * @param {{features?: string[], rate?: number, limit?: number, targetSessionId?: string}} options
 *   context.features、扩展配置里的语速、单页最多下发多少条（limit，省略 = 全部），
 *   以及主管会话 id（每条消息都带上，手机助手据此确定回复目标）
 */
function buildView(messages, options = {}) {
  const features = Array.isArray(options.features) ? options.features : [];
  const canSpeak = features.includes('speak');
  const rate = clampRate(options.rate);
  const targetSessionId =
    typeof options.targetSessionId === 'string' && options.targetSessionId.trim() !== ''
      ? options.targetSessionId.trim()
      : undefined;
  // 空文本不算消息（speak.text 也要求非空）；历史里万一有就跳过
  const visible = messages.filter((m) => m.text.trim() !== '');
  const unread = visible.filter((m) => !m.read).length;
  // inbox.json 是追加顺序（旧 → 新），面板要新的在前
  const allOrdered = visible.slice().reverse();
  // limit 只截断下发的条目（最新的在前）；未读计数与标题里的总数始终按全部消息算
  const limit = clampLimit(options.limit);
  const ordered = limit === undefined ? allOrdered : allOrdered.slice(0, limit);

  const toolbar = [];
  if (canSpeak && ordered.length > 0) {
    toolbar.push({ id: 'stop', label: '停止朗读', effects: [{ type: 'speak.stop' }] });
  }
  if (unread > 0) {
    toolbar.push({ id: 'read-all', label: `全部已读（${unread}）`, invoke: { params: { scope: 'all' } } });
  }

  const items = ordered.map((m) => {
    const { title, subtitle } = splitTitle(m.text);
    const actions = [];
    if (canSpeak) {
      actions.push({
        id: 'play',
        label: '朗读',
        primary: true,
        effects: [{ type: 'speak', text: m.text, ...(rate === undefined ? {} : { rate }) }],
      });
    }
    if (!m.read) {
      actions.push({ id: 'read', label: '已读', invoke: { params: { id: m.id } } });
    }
    return {
      id: m.id,
      title,
      ...(subtitle === undefined ? {} : { subtitle }),
      meta: formatAt(m.at),
      // 主管会话引用：宿主的 ExtWireItem.sessions 允许 1..N 个会话 id
      ...(targetSessionId === undefined ? {} : { sessions: [targetSessionId] }),
      // 多行 / 被截断 / 一屏放不下的：点开看全文（detail 是受限 Markdown，纯文本内容照样能读）
      ...(m.text.trim().length > 40 || m.text.trim().length > title.length ? { detail: m.text } : {}),
      ...(m.read ? {} : { badges: [{ text: '未读', tone: 'info' }] }),
      ...(actions.length === 0 ? {} : { actions }),
    };
  });

  return {
    title: '主管收件箱',
    empty: '还没有主管消息。',
    ...(toolbar.length === 0 ? {} : { toolbar }),
    sections: [
      {
        id: 'messages',
        title: unread > 0 ? `未读 ${unread} · 共 ${allOrdered.length}` : `共 ${allOrdered.length}`,
        empty: '收件箱是空的。',
        items,
      },
    ],
  };
}

module.exports = { MAX_TITLE, MAX_SUBTITLE, MAX_ITEMS, formatAt, clampRate, clampLimit, splitTitle, buildView };
