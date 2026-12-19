(function () {
  'use strict';
  if (document.currentScript?.dataset.fnosBundledPlugin !== 'fnos-folders') return;
  const key = 'hermes.desktop.pluginDecisions.v2';
  try {
    const raw = localStorage.getItem(key);
    let decisions;
    if (raw !== null) {
      decisions = JSON.parse(raw);
      if (!decisions || Array.isArray(decisions) || typeof decisions !== 'object' ||
          Object.values(decisions).some(value => typeof value !== 'boolean')) return;
    } else {
      const legacy = JSON.parse(localStorage.getItem('hermes.desktop.disabledPlugins.v1') ?? '[]');
      if (!Array.isArray(legacy) || legacy.some(id => typeof id !== 'string')) return;
      decisions = Object.fromEntries(legacy.map(id => [id, false]));
    }
    if (Object.hasOwn(decisions, 'fnos-folders')) return;
    localStorage.setItem(key, JSON.stringify({ ...decisions, 'fnos-folders': true }));
  } catch {
    // 选择记录不可读时保持原状，仍可在官方插件页手动开启。
  }
})();
