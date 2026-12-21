/**
 * Web Push 通知分类 / 抑制的纯逻辑（Service Worker 与测试共用）。
 *
 * prefs 来自页面写入 IndexedDB `trine` / `docs` 的 `push:prefs`：
 *   { sessions: boolean, supervisor: boolean }
 * 没存过 / 读不到时按「全开」，与升级前行为一致；两个类别都关时页面会退订，
 * 但即使还有在途推送，这里也会返回 show=false。
 *
 * 主管会话由 `push:supervisor` 的单值判断；命中时标题固定「主管」、正文
 * 「有新消息」、点击打开 /assistant。普通会话沿用原来的标题补全逻辑。
 */
(function (root) {
  function planPush(prefs, supervisorSessionId, data, resolvedTitle) {
    const d = data && typeof data === 'object' ? data : {};
    const supervisorId = typeof supervisorSessionId === 'string' ? supervisorSessionId.trim() : '';
    const isSupervisor = supervisorId !== '' && d.sessionId === supervisorId;
    const category = isSupervisor ? 'supervisor' : 'sessions';
    const settings = prefs && typeof prefs === 'object' ? prefs : {};
    if (settings[category] === false) return { show: false, category };

    if (isSupervisor) {
      return {
        show: true,
        category,
        title: '主管',
        body: '有新消息',
        tag: 'supervisor',
        data: {
          ...(d.machineId === undefined ? {} : { machineId: d.machineId }),
          ...(d.sessionId === undefined ? {} : { sessionId: d.sessionId }),
          category,
          url: '/assistant',
        },
      };
    }

    const title = resolvedTitle || d.title || 'trine';
    const body = resolvedTitle ? `${d.title ? d.title + ' · ' : ''}${d.body || ''}` : d.body || '';
    const url =
      d.machineId && d.sessionId
        ? `/s/${d.machineId}/${d.sessionId}`
        : d.machineId
          ? `/m/${d.machineId}`
          : '/';
    return {
      show: true,
      category,
      title,
      body,
      tag: d.tag || 'trine',
      data: {
        ...(d.machineId === undefined ? {} : { machineId: d.machineId }),
        ...(d.sessionId === undefined ? {} : { sessionId: d.sessionId }),
        category,
        url,
      },
    };
  }

  const api = { planPush };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.TrinePushPolicy = api;
})(typeof self !== 'undefined' ? self : globalThis);
