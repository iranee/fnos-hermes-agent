/* fnOS 面板注入内置 Hermes WebApp 的界面补丁（由 webapp-proxy 注入，不改动 hermes-src）。
   处理界面，并在 browser 宿主停用后端更新检查与升级。不拦其他 API，不改变鉴权。
   每条修补标注上游版本与依赖的 DOM 结构，上游更新后逐条核对。
   对应样式在 patch.css。window.__fnosWebappPatch.diag() 可在控制台查看布局诊断。 */
(function () {
  'use strict';
  if (window.__fnosWebappPatch) return;

  const VERSION = '38';
  const TAG = '[fnos-webapp-patch]';
  const touchQuery = window.matchMedia ? window.matchMedia('(hover: none), (pointer: coarse)') : null;
  const narrowQuery = window.matchMedia ? window.matchMedia('(max-width: 639.98px)') : null;
  const browserHost = () => document.documentElement.getAttribute('data-hermes-desktop-host') === 'browser';
  const touchLayout = () => browserHost() && Boolean(touchQuery && touchQuery.matches);
  // 上游 main（2026-12）有两套外观：新外观在 <html> 上写 data-shell="portal"，经典外观没有这个属性。
  // 新外观的图标换成了 svg[data-pixel-icon]，菜单本身已按触屏排版，所以只接行为，标记另起一套名字，不套经典外观的样式。
  const portalShell = () => document.documentElement.getAttribute('data-shell') === 'portal';

  function syncVoiceEntries() {
    const available = window.parent === window && touchQuery && narrowQuery && !touchQuery.matches && !narrowQuery.matches;
    document.documentElement.setAttribute('data-fnos-voice-entries', available ? 'available' : 'hidden');
  }
  touchQuery?.addEventListener?.('change', syncVoiceEntries);
  narrowQuery?.addEventListener?.('change', syncVoiceEntries);
  syncVoiceEntries();

  function readStorage(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  /* ---- 修补 14：嵌在面板「对话」页时，明暗跟随面板（上游 v1.0.0 themes/context.tsx、hooks/use-media-query.ts）----
     上游「跟随系统」档用 matchMedia('(prefers-color-scheme: dark)') 定明暗，只认系统设置，面板切到深色或浅色时不跟着变。
     嵌在面板里时，这条查询改读面板 <body theme-mode> 的当前值，面板切换时派发 change。
     WebApp 外观里选了浅色或深色的仍按所选；不读写已保存的偏好。单独打开 WebApp 时不生效。 */
  const SCHEME_QUERY = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/;
  function panelBody() {
    if (window.parent === window) return null;
    try {
      const body = window.parent.document.body;
      return body && body.hasAttribute('theme-mode') ? body : null;
    } catch { return null; }
  }
  function followPanelScheme() {
    const body = panelBody();
    if (!body || !window.matchMedia) return;
    const nativeMatchMedia = window.matchMedia.bind(window);
    const panelDark = () => body.getAttribute('theme-mode') === 'dark';
    const lists = {};
    const schemeList = scheme => {
      if (!lists[scheme]) {
        const list = new EventTarget();
        Object.defineProperties(list, {
          matches: { get: () => panelDark() === (scheme === 'dark') },
          media: { value: '(prefers-color-scheme: ' + scheme + ')' },
        });
        list.onchange = null;
        list.addListener = listener => list.addEventListener('change', listener);
        list.removeListener = listener => list.removeEventListener('change', listener);
        lists[scheme] = list;
      }
      return lists[scheme];
    };
    window.matchMedia = query => {
      const hit = SCHEME_QUERY.exec(String(query).trim());
      return hit ? schemeList(hit[1]) : nativeMatchMedia(query);
    };
    let dark = panelDark();
    new MutationObserver(() => {
      if (panelDark() === dark) return;
      dark = panelDark();
      for (const list of Object.values(lists)) {
        const event = new MediaQueryListEvent('change', { matches: list.matches, media: list.media });
        list.dispatchEvent(event);
        if (typeof list.onchange === 'function') list.onchange(event);
      }
    }).observe(body, { attributes: true, attributeFilter: ['theme-mode'] });
  }
  followPanelScheme();

  // 上游先读取已保存的 display.language。只有未选语言时才使用这个界面默认值，不写配置。
  function patchBrowserLocale(bridge) {
    if (!browserHost() || !bridge || !['object', 'function'].includes(typeof bridge) ||
        typeof bridge.api !== 'function' || 'getMachineProfile' in bridge || !Object.isExtensible(bridge)) return;
    bridge.getMachineProfile = async () => ({ locale: browserHost() ? 'zh' : null });
  }
  /* ---- 修补 4：v0.23.1 browser 宿主停用后端更新检查与升级 ----
     WebApp 右下角后端面板与设置「关于」里的 backend UpdateStatusCard 会请求
     GET /api/hermes/update/check（每次都会访问 GitHub），更新按钮会 POST /api/hermes/update。
     browser 宿主下这两个精确路径一律直接拒绝，不发网络请求；升级只走管理面板「更新」页。
     状态、回执和其他 API 原样放行；服务端 monitor 也会拒绝 /webapp 下这两个路由。 */
  const UPDATE_CHECK_PATH = '/api/hermes/update/check';
  const UPDATE_APPLY_PATH = '/api/hermes/update';
  const DISABLED_MESSAGE = '后端更新已停用，请在 Hermes 管理面板的「更新」页面检查和升级 Hermes。';
  const DISABLED_CODE = 'FNOS_UPDATE_DISABLED';
  const updateBridges = new WeakMap();
  // 命令中心「系统」页的「更新 Hermes」按钮（command-center/index.tsx）直接发升级请求，被拒后上游在同一轮里
  // 刷新状态把报错清掉，点了像没反应。升级请求被拒时自己显示一条说明，几秒后收起，点一下也收起。
  let updateNotice = null;
  let updateNoticeTimer = 0;
  function showUpdateDisabledNotice() {
    if (!updateNotice) {
      updateNotice = document.createElement('div');
      updateNotice.setAttribute('data-fnos-update-notice', '');
      updateNotice.setAttribute('role', 'status');
      updateNotice.textContent = DISABLED_MESSAGE;
      updateNotice.addEventListener('click', () => updateNotice.remove());
    }
    if (!updateNotice.isConnected) document.body.appendChild(updateNotice);
    clearTimeout(updateNoticeTimer);
    updateNoticeTimer = setTimeout(() => updateNotice.remove(), 6000);
  }

  function blockedUpdateRequest(request) {
    if (!request || typeof request.path !== 'string') return false;
    const path = request.path.split('?')[0];
    const method = request.method === undefined ? 'GET' : String(request.method).toUpperCase();
    return (path === UPDATE_CHECK_PATH && method === 'GET') || (path === UPDATE_APPLY_PATH && method === 'POST');
  }
  function patchBrowserUpdateChecks(bridge) {
    if (!browserHost() || !bridge || !['object', 'function'].includes(typeof bridge) ||
        typeof bridge.api !== 'function' || updateBridges.get(bridge) === bridge.api) return;
    const original = bridge.api;
    const wrapped = function (...args) {
      if (!browserHost() || !blockedUpdateRequest(args[0])) return original.apply(this, args);
      // 新外观「关于与更新」的“机器”一栏没有卡片可盖：按上游“后端不支持自更新”的应答返回，
      // 上游自己就不显示检查按钮和“无法连接更新服务器”。升级请求仍然拒绝。
      if (portalShell() && args[0].path.split('?')[0] === UPDATE_CHECK_PATH) {
        const disabled = version => ({
          install_method: 'fnos', current_version: version, behind: null, update_available: false,
          can_apply: false, update_command: null, message: DISABLED_MESSAGE,
        });
        // 版本取自健康接口，命令面板的“更新 Hermes”一行靠它显示后端版本。
        return Promise.resolve().then(() => bridge.getVersion()).then(
          info => disabled(String((info && (info.backendVersion || info.appVersion)) || '')), () => disabled(''));
      }
      const error = new Error(DISABLED_MESSAGE);
      error.code = DISABLED_CODE;
      if (args[0].path.split('?')[0] === UPDATE_APPLY_PATH) showUpdateDisabledNotice();
      return Promise.reject(error);
    };
    try {
      bridge.api = wrapped;
      if (bridge.api === wrapped) updateBridges.set(bridge, wrapped);
    } catch { /* 不可写的 native bridge 不改动。 */ }
  }
  const clientUpdateBridges = new WeakMap();
  function patchBrowserClientUpdates(bridge) {
    const updates = bridge?.updates;
    if (!browserHost() || !updates || !['object', 'function'].includes(typeof updates) ||
        typeof updates.check !== 'function' || clientUpdateBridges.get(updates) === updates.check) return;
    const original = updates.check;
    const wrapped = function (...args) {
      const result = original.apply(this, args);
      if (!browserHost()) return result;
      return Promise.resolve(result).then(status => browserHost() && status?.reason === 'browser-hosted'
        ? { ...status, message: '请在 Hermes 管理面板的「更新」页面升级 Hermes。' } : status);
    };
    try {
      updates.check = wrapped;
      if (updates.check === wrapped) clientUpdateBridges.set(updates, wrapped);
    } catch { /* 不可写的 bridge 保持原样。 */ }
  }
  function patchBrowserBridge(bridge) {
    patchBrowserLocale(bridge);
    patchBrowserUpdateChecks(bridge);
    patchBrowserClientUpdates(bridge);
  }
  const desktopProperty = Object.getOwnPropertyDescriptor(window, 'hermesDesktop');
  if ((!desktopProperty && !('hermesDesktop' in window)) ||
      (desktopProperty && desktopProperty.configurable && 'value' in desktopProperty && desktopProperty.writable)) {
    let bridge = desktopProperty?.value;
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      enumerable: desktopProperty ? desktopProperty.enumerable : true,
      get() {
        patchBrowserBridge(bridge);
        return bridge;
      },
      set(value) {
        bridge = value;
        patchBrowserBridge(bridge);
      },
    });
  }
  patchBrowserBridge(window.hermesDesktop);
  // bridge 与宿主标记的到达顺序不固定。只在确认 browser 后补方法。
  new MutationObserver(() => patchBrowserBridge(window.hermesDesktop)).observe(document.documentElement, {
    attributes: true, attributeFilter: ['data-hermes-desktop-host'],
  });

  // backend 卡片结构：首行 + 含「立即检查」(textStrong + refresh 图标) 的操作区。client 卡片没有操作区，不受影响。
  // 原内容与按钮由 CSS 隐藏（不删除 React 节点），只追加一行当前后端版本。
  function backendUpdateCard(card) {
    const row = card.firstElementChild;
    const actions = card.querySelector(':scope > div.mt-3.flex.flex-wrap.items-center.gap-4');
    return Boolean(row?.matches('div.flex.items-start.gap-2') && row !== actions &&
      row.querySelector(':scope > div.min-w-0 > p.font-medium') &&
      actions?.querySelector(':scope > button[data-slot="button"][data-variant="textStrong"] > :is(svg.tabler-icon-refresh, svg[data-pixel-icon="refresh"])'));
  }
  // browser 宿主的 getVersion 读健康接口的 displayVersion，与设置「关于」里的后端版本同源；不经过被拒绝的更新检查。
  let backendVersion = null, backendVersionRequest = null, backendVersionAt = 0;
  function backendVersionText() {
    if (backendVersion) return '当前版本 v' + backendVersion.replace(/^v/i, '');
    return backendVersion === null ? '当前版本' : '当前版本未知';
  }
  function requestBackendVersion() {
    const bridge = window.hermesDesktop;
    if (backendVersion || backendVersionRequest || !bridge || typeof bridge.getVersion !== 'function' ||
        Date.now() - backendVersionAt < 10000) return;
    backendVersionAt = Date.now();
    backendVersionRequest = Promise.resolve().then(() => bridge.getVersion()).then(info => {
      const value = info && typeof info === 'object' ? (info.backendVersion || info.appVersion) : '';
      backendVersion = typeof value === 'string' ? value.trim() : '';
    }, () => { backendVersion = ''; }).then(() => {
      backendVersionRequest = null;
      syncUpdateCards();
    });
  }
  function syncUpdateCards() {
    for (const card of document.querySelectorAll('div.rounded-xl.border.px-4.py-3.text-sm, [data-fnos-update-disabled]')) {
      const existing = card.querySelector(':scope > [data-fnos-update-view]');
      if (!browserHost() || !backendUpdateCard(card)) {
        existing?.remove();
        card.removeAttribute('data-fnos-update-disabled');
        continue;
      }
      if (!card.hasAttribute('data-fnos-update-disabled')) card.setAttribute('data-fnos-update-disabled', '');
      if (!backendVersion) requestBackendVersion();
      const text = backendVersionText();
      if (existing) {
        if (existing.firstElementChild && existing.firstElementChild.textContent !== text) existing.firstElementChild.textContent = text;
        continue;
      }
      const view = document.createElement('div');
      view.setAttribute('data-fnos-update-view', '');
      view.setAttribute('role', 'status');
      const line = document.createElement('p');
      line.className = 'font-medium';
      line.textContent = text;
      view.appendChild(line);
      card.appendChild(view);
    }
  }
  new MutationObserver(syncUpdateCards).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['data-hermes-desktop-host', 'class'],
  });
  syncUpdateCards();

  /* ---- 修补 5：v0.23.1 compact ModelPill + 关联菜单的手机搜索 ----
     tile 没有 data-tour，故在 composer-root 内核对 aria-label 模板、trigger 和 ChevronDown。
     当前名字只来自每个 pill 自己的 aria-label；不读取 session globals 或 React 内部。 */
  // 宽屏 pill 外层包了 Tip，asChild 合并后 data-slot 变成 tooltip-trigger。
  const MODEL_TRIGGER = '[data-slot="composer-root"] button:is([data-slot="dropdown-menu-trigger"], [data-slot="tooltip-trigger"])[aria-haspopup="menu"][aria-label]';
  const PIN_SUFFIX = / — (?:已由你固定；新对话将使用此模型而非“设置”中的默认模型|pinned by you; new chats use this instead of the Settings default)$/;
  function modelName(pill) {
    if (!pill?.matches(MODEL_TRIGGER) || !pill.querySelector(':scope > svg.tabler-icon-chevron-down, :scope > svg[data-pixel-icon="chevron-down"]')) return null;
    const title = (pill.getAttribute('aria-label') || '').replace(PIN_SUFFIX, '');
    return /^(?:模型|Model) · [\s\S]+: ([\s\S]+)$/.exec(title)?.[1]?.trim() || null;
  }
  // v1.0.0 / main（2026-12）model-pill.tsx：没有提供方时按钮标题只是「切换模型」，上面的标题模板对不上；
  // 按钮固定带 data-testid="model-pill"，认按钮以它为准，标题模板只留给没有这个属性的旧版。
  const modelPill = pill => Boolean(pill?.matches(MODEL_TRIGGER) && (pill.getAttribute('data-testid') === 'model-pill' || modelName(pill)));
  function linkedModelMenu(input) {
    if (!(input instanceof HTMLInputElement) || !input.matches('[data-slot="dropdown-menu-search"] > input[type="text"]')) return null;
    const menu = input.closest('[data-slot="dropdown-menu-content"][role="menu"]');
    if (!menu) return null;
    const labels = (menu.getAttribute('aria-labelledby') || '').split(/\s+/);
    for (const pill of document.querySelectorAll(MODEL_TRIGGER)) {
      if (!modelPill(pill)) continue;
      const controls = pill.getAttribute('aria-controls');
      if (controls && menu.id !== controls) continue;
      if ((controls && menu.id === controls) || (pill.id && labels.includes(pill.id))) return menu;
    }
    return null;
  }
  /* ---- 修补 7：v0.23.1 模型菜单「编辑模型…」打开的 ModelVisibilityDialog（model-visibility-dialog.tsx）----
     dialog-content 的内容区依次是 dialog-header、「搜索图标 + 文本输入」行、模型列表。按这个结构关联，
     不按标题文字匹配；样式在 patch.css 里按模型菜单的样子放大并改为不透明。
     搜索行是不带 data-slot 的普通 div；「新建群聊」等对话框用的 SearchField（data-slot="search-field"）结构相同，要排除。 */
  const MODEL_DIALOG_SEARCH = '[data-slot="dialog-content"] > div > [data-slot="dialog-header"] + div:not([data-slot]) > svg + input[type="text"]';
  function linkedModelDialog(input) {
    if (!(input instanceof HTMLInputElement) || !input.matches(MODEL_DIALOG_SEARCH)) return null;
    const list = input.parentElement.nextElementSibling;
    return list instanceof HTMLDivElement ? input.closest('[data-slot="dialog-content"]') : null;
  }
  // 浏览器宿主下打开模型菜单不自动聚焦搜索框（桌面与手机一致）。只拦挂载那一次 autoFocus：
  // 「添加自定义模型」复用同一 input 并在 setTimeout 里 focus()，挂载之后的 focus 必须放行。
  // 编辑模型弹窗只在触屏或窄屏上拦，免得一打开键盘就盖住半个列表；桌面保持上游的自动聚焦。
  const handheld = () => Boolean((touchQuery && touchQuery.matches) || (narrowQuery && narrowQuery.matches));
  const mobileModelInput = input => browserHost() && (linkedModelMenu(input) || (handheld() && linkedModelDialog(input)));
  // 触屏上其余选择类弹层的搜索框同样只拦打开那一次自动聚焦，免得键盘一弹就把选项盖住：
  // 所有菜单顶部的搜索行（dropdown-menu.tsx / model-picker/filter-controls.tsx）、对话框里的列表搜索框
  // （components/model-picker.tsx 的完整模型选择等，CommandInput autoFocus）、连接页筛选里的分类搜索。
  // 手指点搜索框、挂载之后的程序聚焦（如「添加自定义模型」）照常。
  const PICKER_SEARCH = '[data-slot="dialog-content"] input[data-slot="command-input"]';
  const MOUNT_SEARCH = '[data-slot="dropdown-menu-search"] > input, .conn-filter-area-search > input, ' + PICKER_SEARCH;
  const mountSearchInput = input => touchLayout() && input.matches(MOUNT_SEARCH);
  const mountGuarded = input => mobileModelInput(input) || mountSearchInput(input);
  const taggedSearch = input => input.hasAttribute('data-fnos-model-search') || input.hasAttribute('data-fnos-portal-model-search') ||
    input.hasAttribute('data-fnos-dialog-search') || input.hasAttribute('data-fnos-search-mounted');
  // 资源库页（library-page.tsx）切换标签时无条件走 closePreview()，找不到「打开预览的那一行」就把焦点
  // 落到搜索框，手机上每点一次标签都弹键盘。这个搜索框只有这一处程序聚焦，触屏上整个拦掉；
  // 手指点搜索框走浏览器自身的聚焦，不经过 focus()，不受影响。
  const LIBRARY_SEARCH = '[data-slot="search-field"].library-search > input[type="text"]';
  const librarySearchInput = input => touchLayout() && input.matches(LIBRARY_SEARCH);
  // 弹层里带搜索行的选择列表（外观页「切换语言」等，上游 CommandInput autoFocus + Radix 挂载聚焦）：
  // 触屏上一打开键盘就盖住列表。这类搜索框没有别的程序聚焦，触屏上整个拦掉，焦点由 Radix 落到弹层本身；
  // 手指点搜索框照常聚焦。命令面板是对话框，不在弹层里，不受影响。
  const POPOVER_SEARCH = '[data-slot="popover-content"] input[data-slot="command-input"]';
  const popoverSearchInput = input => touchLayout() && input.matches(POPOVER_SEARCH);
  // 设置里的自由输入下拉（settings/combobox-input.tsx：对话字体、终端字体等）：点右侧箭头只是想看选项，
  // 上游在同一个点击里顺手 focus() 输入框，触屏上键盘跟着弹出来盖住列表。触屏上只拦这一下，列表照常展开；
  // 手指点输入框照常聚焦打字。React 的点击处理在本次派发内同步执行，派发结束即清掉标记。
  const COMBO_CHEVRON = 'input[role="combobox"][aria-autocomplete="list"] + button';
  let comboChevronInput = null;
  document.addEventListener('click', event => {
    const button = touchLayout() && event.target instanceof Element && event.target.closest(COMBO_CHEVRON);
    comboChevronInput = button ? button.previousElementSibling : null;
    if (comboChevronInput) setTimeout(() => { comboChevronInput = null; }, 0);
  }, true);
  const skipFocus = function () {};
  // React commitMount 的 autoFocus 早于 MutationObserver 给 input 打标记，未打标记即挂载期。
  // 仅为精确关联 input 返回实例 guard，其他 input 的 focus 仍是原函数。
  const inputFocusDescriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'focus');
  const originalInputFocus = HTMLInputElement.prototype.focus;
  const inputFocusGuards = new WeakMap();
  if (!inputFocusDescriptor || inputFocusDescriptor.configurable) {
    Object.defineProperty(HTMLInputElement.prototype, 'focus', {
      configurable: true,
      enumerable: inputFocusDescriptor?.enumerable || false,
      get() {
        if (this === comboChevronInput || librarySearchInput(this) || popoverSearchInput(this)) return skipFocus;
        if (!mountGuarded(this)) return originalInputFocus;
        let guard = inputFocusGuards.get(this);
        if (!guard) {
          const input = this;
          guard = function (...args) {
            if (this === input && !taggedSearch(input) && mountGuarded(input)) {
              // 对话框：焦点交给对话框本身。不交的话 Radix 会顺着找下一个可聚焦的按钮，给它画一圈焦点框。
              const dialog = linkedModelDialog(input) || (input.matches(PICKER_SEARCH) && input.closest('[data-slot="dialog-content"]'));
              if (dialog) HTMLElement.prototype.focus.call(dialog, { preventScroll: true });
              return;
            }
            return originalInputFocus.apply(this, args);
          };
          inputFocusGuards.set(input, guard);
        }
        return guard;
      },
      set(value) { Object.defineProperty(this, 'focus', { configurable: true, writable: true, value }); },
    });
  }
  // 对话框的焦点管理（Radix FocusScope）挂载时对第一个输入框先 focus() 再 select()；
  // select() 在 Chromium 里同样会把输入框聚焦，只拦 focus() 拦不住。挂载期（未打标记）一并拦掉。
  const originalInputSelect = HTMLInputElement.prototype.select;
  HTMLInputElement.prototype.select = function (...args) {
    if (popoverSearchInput(this) || (!taggedSearch(this) && mountGuarded(this))) return;
    return originalInputSelect.apply(this, args);
  };
  // 带搜索行的选择类对话框（如「新建群聊」）：Radix 挂载时把焦点给第一个可聚焦元素，也就是搜索框，
  // 手机上一打开键盘就盖住下面的列表。触屏上改为把焦点交给对话框本身；手指点搜索框照常聚焦。
  // 这个挂载聚焦事件不冒泡，但 document 的捕获阶段收得到。第一个可聚焦元素是名称等输入框的对话框不受影响。
  const FIRST_FOCUSABLE = 'input:not([type="hidden"]):not([disabled]), textarea:not([disabled]), select:not([disabled]), button:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';
  document.addEventListener('focusScope.autoFocusOnMount', event => {
    const dialog = event.target;
    if (!touchLayout() || !(dialog instanceof HTMLElement) || !dialog.matches('[data-slot="dialog-content"]')) return;
    if (!dialog.querySelector(FIRST_FOCUSABLE)?.matches('[data-slot="search-field"] > input, input[data-slot="command-input"]')) return;
    event.preventDefault();
    dialog.focus({ preventScroll: true });
  }, true);
  const MODEL_OWNERS = '[data-fnos-model-menu], [data-fnos-model-submenu], [data-fnos-portal-model-menu], [data-fnos-portal-model-submenu]';
  function syncModelPills() {
    for (const pill of document.querySelectorAll(MODEL_TRIGGER + ', [data-fnos-model-pill]')) {
      const name = browserHost() && modelName(pill);
      let label = pill.querySelector(':scope > [data-fnos-model-name]');
      // 非 compact 已有原生 span。只扩展原 compact square，不重复原标签。
      const compact = ![...pill.children].some(child => child !== label && child.tagName !== 'svg');
      if (!name || !compact) {
        label?.remove();
        pill.removeAttribute('data-fnos-model-pill');
        continue;
      }
      if (!pill.hasAttribute('data-fnos-model-pill')) pill.setAttribute('data-fnos-model-pill', '');
      if (!label) {
        label = document.createElement('span');
        label.setAttribute('data-fnos-model-name', '');
        label.setAttribute('aria-hidden', 'true');
        pill.prepend(label);
      }
      if (label.textContent !== name) label.textContent = name;
    }
    const portal = portalShell();
    const menus = new Set();
    for (const input of document.querySelectorAll('[data-slot="dropdown-menu-search"] > input, [data-fnos-model-search], [data-fnos-portal-model-search]')) {
      const matched = browserHost() && linkedModelMenu(input);
      input.toggleAttribute('data-fnos-model-search', Boolean(matched) && !portal);
      input.toggleAttribute('data-fnos-portal-model-search', Boolean(matched) && portal);
      if (matched) menus.add(matched);
    }
    for (const input of document.querySelectorAll(MOUNT_SEARCH)) {
      if (!input.hasAttribute('data-fnos-search-mounted')) input.setAttribute('data-fnos-search-mounted', '');
    }
    for (const menu of document.querySelectorAll('[data-fnos-model-menu], [data-fnos-portal-model-menu]')) {
      if (menus.has(menu)) continue;
      menu.removeAttribute('data-fnos-model-menu');
      menu.removeAttribute('data-fnos-portal-model-menu');
    }
    for (const menu of menus) {
      menu.toggleAttribute('data-fnos-model-menu', !portal);
      menu.toggleAttribute('data-fnos-portal-model-menu', portal);
    }
    // 长按模型行弹出的二级菜单是独立 portal，按 aria-labelledby 找回所属模型菜单一起放大。
    for (const sub of document.querySelectorAll('[data-slot="dropdown-menu-sub-content"][role="menu"]')) {
      const trigger = document.getElementById(sub.getAttribute('aria-labelledby') || '');
      const owned = browserHost() && !!trigger?.closest(MODEL_OWNERS);
      sub.toggleAttribute('data-fnos-model-submenu', owned && !portal);
      sub.toggleAttribute('data-fnos-portal-model-submenu', owned && portal);
    }
    for (const button of document.querySelectorAll('[data-fnos-model-close]')) {
      if (!button.parentElement?.querySelector(':scope > input[data-fnos-model-search]')) button.remove();
    }
    for (const input of document.querySelectorAll('input[data-fnos-model-search]')) {
      const box = input.parentElement;
      if (box.querySelector(':scope > [data-fnos-model-close]')) continue;
      const zh = /^搜索|^输入/.test(input.placeholder || '') || document.documentElement.lang?.startsWith('zh');
      const close = document.createElement('button');
      close.type = 'button';
      close.tabIndex = -1;
      close.setAttribute('data-fnos-model-close', '');
      close.setAttribute('aria-label', zh ? '关闭' : 'Close');
      close.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';
      // Radix 在 document 上监听 Escape 关闭菜单并把焦点还给模型按钮，与键盘关闭同路径。
      close.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
      });
      box.appendChild(close);
    }
    syncModelDialogs();
    syncAttachMenus();
  }
  function syncModelDialogs() {
    const dialogs = new Set();
    for (const input of document.querySelectorAll(MODEL_DIALOG_SEARCH + ', [data-fnos-dialog-search]')) {
      const dialog = browserHost() && linkedModelDialog(input);
      if (dialog && !input.hasAttribute('data-fnos-dialog-search')) input.setAttribute('data-fnos-dialog-search', '');
      else if (!dialog) input.removeAttribute('data-fnos-dialog-search');
      if (dialog) dialogs.add(dialog);
    }
    for (const dialog of document.querySelectorAll('[data-fnos-model-dialog]')) {
      if (!dialogs.has(dialog)) dialog.removeAttribute('data-fnos-model-dialog');
    }
    for (const dialog of dialogs) if (!dialog.hasAttribute('data-fnos-model-dialog')) dialog.setAttribute('data-fnos-model-dialog', '');
  }
  /* ---- 修补 6：v0.23.1 composer「+」附件菜单（context-menu.tsx）----
     trigger 是 composer-root 内带 codicon-add 的 ghost 按钮，Radix 给它写 aria-controls 指向菜单 id。
     关联后手机上放大约两成，并与模型菜单共用 touchend 单次点按。 */
  // 新外观的「+」是 svg.codicon-add；它的菜单上游已按触屏排版，只接单次点按，不套放大样式。
  const ATTACH_TRIGGER = '[data-slot="composer-root"] button[aria-haspopup="menu"][aria-controls]:has(> :is(i, svg).codicon-add)';
  function syncAttachMenus() {
    const portal = portalShell();
    const menus = new Set();
    if (browserHost()) {
      for (const trigger of document.querySelectorAll(ATTACH_TRIGGER)) {
        const menu = document.getElementById(trigger.getAttribute('aria-controls'));
        if (menu?.matches('[data-slot="dropdown-menu-content"][role="menu"]')) menus.add(menu);
      }
    }
    for (const menu of document.querySelectorAll('[data-fnos-attach-menu], [data-fnos-portal-attach-menu]')) {
      if (menus.has(menu)) continue;
      menu.removeAttribute('data-fnos-attach-menu');
      menu.removeAttribute('data-fnos-portal-attach-menu');
    }
    for (const menu of menus) {
      menu.toggleAttribute('data-fnos-attach-menu', !portal);
      menu.toggleAttribute('data-fnos-portal-attach-menu', portal);
    }
  }
  narrowQuery?.addEventListener?.('change', syncModelPills);
  new MutationObserver(syncModelPills).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['data-hermes-desktop-host', 'data-shell', 'data-slot', 'data-tour', 'aria-label', 'aria-controls', 'aria-labelledby', 'id'],
  });
  syncModelPills();
  // iPhone Safari 会丢掉菜单里单次点按的合成 click（长按仍可用），上游只给对话输入框补了 touchend 聚焦。
  // 菜单内的短点按改在 touchend 里直接激活，并取消浏览器随后的合成鼠标事件，安卓上不会重复触发。
  const MODEL_MENUS = MODEL_OWNERS + ', [data-fnos-attach-menu], [data-fnos-portal-attach-menu]';
  // 其余下拉菜单、右键菜单和它们的子菜单走同一套 Radix 菜单项，同样会丢单次点按
  // （v1.0.0 输入框的「更多选项」、对话与项目的操作菜单等）。这些菜单只接管按钮和菜单项，其余元素不拦。
  const TAP_MENUS = MODEL_MENUS + ', [data-slot="dropdown-menu-content"], [data-slot="dropdown-menu-sub-content"], ' +
    '[data-slot="context-menu-content"], [data-slot="context-menu-sub-content"]';
  // 编辑模型弹窗的行是原生 label + Radix Switch，点按本身正常，只需要同样挡住长按弹出的外层菜单。
  const MODEL_SURFACES = MODEL_MENUS + ', [data-fnos-model-dialog]';
  // v0.23.1 SubTrigger 末尾是 i；不能 click 行（会选模型并关闭），复用 Radix 的方向键打开路径。
  // 新外观行尾是 svg[data-pixel-icon="chevron-right"]，上游给菜单里的 svg 设了 pointer-events: none，由 patch.css 放开并留出热区。
  const MODEL_ARROW = ':is([data-fnos-model-menu], [data-fnos-model-submenu]) [data-slot="dropdown-menu-sub-trigger"][role="menuitem"] > i.codicon-chevron-right:last-child, ' +
    ':is([data-fnos-portal-model-menu], [data-fnos-portal-model-submenu]) [data-slot="dropdown-menu-sub-trigger"][role="menuitem"] > svg[data-pixel-icon="chevron-right"]:last-child';
  const modelMenuArrow = target => touchLayout() && narrowQuery?.matches ? target?.closest(MODEL_ARROW) : null;
  function openModelSubmenu(arrow) {
    const trigger = arrow.parentElement;
    if (!trigger?.isConnected || trigger.matches(':disabled, [aria-disabled="true"], [data-disabled]') ||
        trigger.getAttribute('aria-expanded') === 'true') return;
    trigger.focus({ preventScroll: true });
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true, cancelable: true }));
  }
  let arrowTouch = null;
  // 仅吞掉本次触摸的兼容 click（含滚动/多指/长按取消）；下一次主指针按下即重置，无延时窗口。
  document.addEventListener('pointerdown', event => { if (event.isPrimary) arrowTouch = null; }, true);
  document.addEventListener('click', event => {
    const arrow = modelMenuArrow(event.target instanceof Element ? event.target : null);
    if (!arrow) return;
    const blocked = event.defaultPrevented || (event.detail > 0 && arrowTouch === arrow);
    arrowTouch = null;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (!blocked) openModelSubmenu(arrow);
  }, true);
  const TAP_MOVE_PX = 10;
  let menuTap = null;
  const tapMoved = (from, touch) => Math.hypot(touch.clientX - from.x, touch.clientY - from.y) > TAP_MOVE_PX;
  document.addEventListener('touchstart', event => {
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    const target = event.target instanceof Element ? event.target : null;
    if (touch) arrowTouch = modelMenuArrow(target);
    menuTap = touch && target?.closest(TAP_MENUS) && touchLayout()
      ? { at: event.timeStamp, x: touch.clientX, y: touch.clientY, target } : null;
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', event => {
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    if (menuTap && (!touch || tapMoved(menuTap, touch))) menuTap = null;
  }, { capture: true, passive: true });
  document.addEventListener('touchcancel', () => { menuTap = null; }, true);
  document.addEventListener('touchend', event => {
    const began = menuTap;
    menuTap = null;
    const touch = event.changedTouches[0];
    if (!began || !touch || event.touches.length || event.defaultPrevented) return;
    if (tapMoved(began, touch) || event.timeStamp - began.at > 500) return;
    const owned = began.target.closest(MODEL_MENUS);
    const menu = owned || began.target.closest(TAP_MENUS);
    if (!menu?.isConnected) return;
    if (!owned && began.target.closest('input, textarea, select, [contenteditable], [role="slider"]')) return;
    // 搜索行的空白处也算点中输入框，点按不再落到菜单后面的对话输入框。
    const searchRow = owned && began.target.closest('[data-slot="dropdown-menu-search"]');
    const input = owned && (began.target.closest('input') || (searchRow && !began.target.closest('button') ? searchRow.querySelector(':scope > input') : null));
    const control = input || began.target.closest('button, [role^="menuitem"]');
    if (!control || !menu.contains(control)) { if (owned) event.preventDefault(); return; }
    if (control.matches(':disabled, [aria-disabled="true"], [data-disabled]')) { event.preventDefault(); return; }
    // 已聚焦的输入框交给浏览器移动光标。
    if (input && document.activeElement === input) return;
    const hit = document.elementFromPoint(touch.clientX, touch.clientY);
    const arrow = modelMenuArrow(began.target);
    if (arrow) {
      event.preventDefault();
      if (hit && arrow.contains(hit)) openModelSubmenu(arrow);
      return;
    }
    if (!hit || !(control.contains(hit) || (input && searchRow?.contains(hit)))) return;
    event.preventDefault();
    if (input) { input.focus(); return; }
    control.click();
    // 「添加自定义模型」把搜索框换成模型 ID 输入。iOS 只在手势内 focus() 才弹键盘，上游 setTimeout 里的聚焦不算。
    if (control.matches('[role="menuitem"]') && control.querySelector('.codicon-add, :scope > svg[data-pixel-icon="plus"]')) {
      menu.querySelector('input[data-fnos-model-search], input[data-fnos-portal-model-search]')?.focus();
    }
  }, { capture: true, passive: false });
  // 安卓长按菜单行会触发 contextmenu，上游在 window 捕获阶段据此弹出桌面尺寸的应用菜单。
  // 补丁脚本先于上游模块执行，同阶段先注册先触发，在这里截住；输入框保留浏览器自己的粘贴菜单。
  window.addEventListener('contextmenu', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!touchLayout() || !target?.closest(MODEL_SURFACES) || target.closest('input')) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  // 外层面板的 Radix 右键菜单给触摸按下起 700ms 长按计时，React 事件穿过 portal 冒泡，模型菜单里长按也会弹出它。
  // React 处理完按下后补发 pointercancel 清掉计时器；菜单项本身不监听 pointercancel。
  window.addEventListener('pointerdown', event => {
    const target = event.target instanceof Element ? event.target : null;
    if (!event.isTrusted || event.pointerType === 'mouse' || !touchLayout() || !target?.closest(MODEL_SURFACES)) return;
    target.dispatchEvent(new PointerEvent('pointercancel', {
      bubbles: true, pointerId: event.pointerId, pointerType: event.pointerType, isPrimary: event.isPrimary,
    }));
  });

  /* ---- 轻量提示条：标题栏下方居中，不遮输入框，自动消失，点一下关闭 ---- */
  let toastEl = null;
  let toastTimer = 0;
  function toast(text, ms) {
    if (!document.body) return;
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.setAttribute('data-fnos-patch-toast', '');
      toastEl.setAttribute('role', 'status');
      toastEl.style.cssText =
        'position:fixed;left:50%;top:calc(64px + env(safe-area-inset-top,0px));transform:translateX(-50%);' +
        'z-index:2147483000;max-width:min(92vw,520px);padding:10px 14px;border-radius:10px;' +
        'background:rgba(20,22,28,.94);color:#f2f2f2;font:12px/1.5 system-ui,sans-serif;white-space:pre-wrap;' +
        'overflow-wrap:anywhere;box-shadow:0 8px 28px rgba(0,0,0,.45);cursor:pointer';
      toastEl.addEventListener('click', hideToast);
    }
    toastEl.textContent = text;
    if (!toastEl.isConnected) document.body.appendChild(toastEl);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(hideToast, ms || 9000);
  }
  function hideToast() {
    clearTimeout(toastTimer);
    if (toastEl && toastEl.isConnected) toastEl.remove();
  }

  /* ---- 修补 1：触屏布局下用户消息的编辑 / 展开 / 恢复按钮，点气泡后才显示 ----
     上游 v0.23.0 user-message.tsx：触屏时按钮常驻。隐藏规则在 patch.css，
     这里只负责在消息根（data-slot="aui_user-message-root"）上切换 data-fnos-reveal。 */
  const MESSAGE_ROOT = '[data-slot="aui_user-message-root"]';
  const REVEAL_ATTR = 'data-fnos-reveal';
  const INTERACTIVE = 'button, a[href], input, textarea, select, [role="button"], [role="menuitem"], [contenteditable]';

  function hasTextSelection() {
    const selection = window.getSelection();
    return Boolean(selection && selection.type === 'Range' && String(selection).length > 0);
  }
  function clearReveal(except) {
    for (const el of document.querySelectorAll(MESSAGE_ROOT + '[' + REVEAL_ATTR + ']')) {
      if (el !== except) el.removeAttribute(REVEAL_ATTR);
    }
  }
  document.addEventListener('click', event => {
    if (!touchLayout() || event.defaultPrevented) return;
    const target = event.target instanceof Element ? event.target : null;
    const message = target && target.closest(MESSAGE_ROOT);
    if (!message) {
      if (!(target && target.closest('[data-fnos-patch-toast]'))) clearReveal(null);
      return;
    }
    if (target.closest(INTERACTIVE) || hasTextSelection()) return;
    const open = message.hasAttribute(REVEAL_ATTR);
    clearReveal(message);
    if (open) message.removeAttribute(REVEAL_ATTR);
    else message.setAttribute(REVEAL_ATTR, '');
  }, true);

  /* ---- 修补 2：窄屏下标题栏「显示右侧栏」按钮打不开文件栏 ----
     上游 v0.23.0：titlebar-controls.tsx 在窄视口 + browser 宿主时只派发 hermes:pane-toggle-reveal，
     narrow-overlays.tsx 会丢弃被隐藏面板的事件。而 contrib/controller.tsx 把 files 面板的可见性
     绑在「会话有工作目录 且 文件栏开关（file-browser.open）为真」上，开关默认 false，窄屏上的
     任何路径（按钮、⌘J）都只派发 reveal、从不写这个开关，所以在窄屏上文件栏永远打不开。
     处理：本脚本先于上游 module 脚本执行（由 webapp-proxy 插在它前面），窄屏加载时把
     localStorage 里 hermes.desktop.paneStates.v1 的 file-browser.open 记为 true（上游
     lib/layout-persistence.ts 只在模块初始化时读取一次）。宽屏加载不改动。 */
  const PANE_STATES_KEY = 'hermes.desktop.paneStates.v1';
  const FILE_BROWSER_PANE = 'file-browser';

  function seedFileBrowserOpen() {
    if (!(narrowQuery && narrowQuery.matches)) return;
    let states;
    try { states = JSON.parse(readStorage(PANE_STATES_KEY) || '{}'); } catch { states = null; }
    if (!states || typeof states !== 'object' || Array.isArray(states)) states = {};
    const record = states[FILE_BROWSER_PANE];
    if (record && typeof record === 'object' && record.open === true) return;
    states[FILE_BROWSER_PANE] = Object.assign({}, record && typeof record === 'object' ? record : {}, { open: true });
    try { localStorage.setItem(PANE_STATES_KEY, JSON.stringify(states)); } catch { return; }
    console.info(TAG + ' narrow viewport: file-browser pane marked open');
  }
  seedFileBrowserOpen();

  /* 按钮点击后若 450ms 内布局（各 data-tree-group 的位置尺寸、窄屏浮层）毫无变化，
     就提示原因（如会话没有工作目录），并把诊断打印到控制台。 */
  const RIGHT_TOGGLE = '[data-tour="right-pane-toggle"]';

  function zoneSnapshot() {
    const zones = [];
    for (const el of document.querySelectorAll('[data-tree-group]')) {
      const rect = el.getBoundingClientRect();
      zones.push(el.getAttribute('data-tree-group') + ':' +
        Math.round(rect.left) + ',' + Math.round(rect.width) + 'x' + Math.round(rect.height));
    }
    const overlays = [];
    for (const el of document.querySelectorAll('[data-narrow-overlay]')) overlays.push(el.getAttribute('data-narrow-overlay'));
    return { zones, overlays, key: zones.join('|') + '#' + overlays.join('|') };
  }

  function treePaneIds() {
    const raw = readStorage('hermes.desktop.layoutTree.v2');
    if (!raw) return null;
    const ids = new Set();
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node.panes)) for (const id of node.panes) if (typeof id === 'string') ids.add(id);
      if (Array.isArray(node.children)) for (const child of node.children) walk(child);
      for (const key of Object.keys(node)) {
        const value = node[key];
        if (value && typeof value === 'object' && key !== 'panes' && key !== 'children') walk(value);
      }
    };
    try { walk(JSON.parse(raw)); } catch { return null; }
    return [...ids];
  }

  function diag() {
    const snapshot = zoneSnapshot();
    const button = document.querySelector(RIGHT_TOGGLE);
    return {
      patch: VERSION,
      viewport: window.innerWidth + 'x' + window.innerHeight,
      narrow: Boolean(narrowQuery && narrowQuery.matches),
      touch: touchLayout(),
      host: document.documentElement.getAttribute('data-hermes-desktop-host'),
      preset: readStorage('hermes.desktop.layoutPreset.active'),
      treePanes: treePaneIds(),
      zones: snapshot.zones,
      overlays: snapshot.overlays,
      paneHosts: [...document.querySelectorAll('[data-pane-host]')].map(el =>
        el.getAttribute('data-pane-host') + (el.hasAttribute('inert') ? '(hidden)' : '')),
      rightToggle: button ? { label: button.getAttribute('aria-label'), expanded: button.getAttribute('aria-expanded') } : null,
    };
  }

  document.addEventListener('click', event => {
    const target = event.target instanceof Element ? event.target : null;
    const button = target && target.closest(RIGHT_TOGGLE);
    if (!button) return;
    const before = zoneSnapshot().key;
    setTimeout(() => {
      if (zoneSnapshot().key !== before) return;
      const info = diag();
      console.warn(TAG + ' right pane toggle had no visible effect', info);
      toast('右侧栏暂未展开，请检查工作目录或布局设置。');
    }, 450);
  }, true);

  /* ---- 修补 8：手机窄屏下点「新建会话」后收起会话侧栏浮层 ----
     上游 v0.23.5：sidebar/index.tsx 的「新建会话」行只开新草稿并聚焦输入框。窄屏侧栏是
     narrow-overlays.tsx 的浮层（[data-narrow-overlay="<pane id>"]，宽 min(侧栏宽, 85vw)），只在
     Escape、点浮层外、收到 hermes:pane-toggle-reveal 的 close 时收起，所以它继续盖住输入框。
     处理：这一行的点击走完上游处理后，用浮层自己的 pane id 派发上游的 close 事件，由上游收起。
     按行内标签的 data-tour="sidebar-nav-new-session" 识别，不按文字。监听挂在冒泡阶段：
     拖动结束时上游在 window 捕获阶段吞掉的那次点击到不了这里。 */
  const PANE_REVEAL_EVENT = 'hermes:pane-toggle-reveal';
  const SIDEBAR_ROW = '[data-tour="sessions-sidebar"] [data-sidebar="menu-button"]';
  const NEW_SESSION_LABEL = '[data-tour="sidebar-nav-new-session"]';
  const NARROW_OVERLAY = '[data-narrow-overlay]';
  // 新外观（portal shell）：会话抽屉顶部的「新建对话」在 [data-slot="new-session-split"] 里，
  // 同组带 aria-haspopup 的是下拉触发器，不算新建。抽屉仍是 narrow-overlays 的浮层，收起方式不变。
  const PORTAL_NEW_SESSION = NARROW_OVERLAY + ' [data-slot="new-session-split"] button:not([aria-haspopup])';

  document.addEventListener('click', event => {
    if (event.defaultPrevented || !browserHost() || !(narrowQuery && narrowQuery.matches)) return;
    const target = event.target instanceof Element ? event.target : null;
    const row = target && target.closest(SIDEBAR_ROW);
    if (row && row.querySelector(NEW_SESSION_LABEL)) {
      if (!row.closest(NARROW_OVERLAY + ', [data-pane-overlay]')) return;
    } else if (!(portalShell() && target && target.closest(PORTAL_NEW_SESSION))) return;
    const overlay = document.querySelector(NARROW_OVERLAY);
    const id = overlay && overlay.getAttribute('data-narrow-overlay');
    if (!id) return;
    window.dispatchEvent(new CustomEvent(PANE_REVEAL_EVENT, { detail: { id, mode: 'close' } }));
  });

  /* ---- 修补 9：新外观窄屏下，工作区菜单的「新建项目 / 重命名 / 添加文件夹」点了没反应 ----
     上游 main a789234：composer/workspace-controls.tsx 这三项只写 $projectDialog 状态，而 <ProjectDialog />
     挂在会话侧栏里（sidebar/portal/portal-sidebar.tsx）。窄屏侧栏收起时整个卸载，对话框要等下次打开侧栏才弹出。
     处理：点这三项时侧栏不在，就用上游事件打开会话抽屉让对话框挂载；对话框关掉后再把抽屉收回去。
     按结构识别：菜单归输入框的工作区按钮所有（aria-labelledby），三项都带图标且位于 plus 图标那一项及其后。
     前面的项目切换项、「更改工作目录」和后面不带图标的「复制路径」等不受影响。 */
  const PROJECT_PILL = '[data-slot="composer-root"] button[data-testid="composer-project-pill"]';
  const SESSIONS_SIDEBAR = '[data-slot="sidebar"][data-tour="sessions-sidebar"]';
  const DIALOG_CONTENT = '[data-slot="dialog-content"]';
  let projectDialogPending = false;

  function revealProjectDialog() {
    if (projectDialogPending) return;
    projectDialogPending = true;
    const reveal = mode => window.dispatchEvent(new CustomEvent(PANE_REVEAL_EVENT, { detail: { id: 'sessions', mode } }));
    let shown = false;
    let settle = 0;
    let giveUp = 0;
    const finish = () => {
      watcher.disconnect();
      clearTimeout(giveUp);
      projectDialogPending = false;
      reveal('close');
    };
    // 「添加文件夹」会从项目对话框换到文件夹选择框，中间有一瞬没有对话框，所以等 300ms 仍然没有才算关掉。
    const watcher = new MutationObserver(() => {
      if (document.querySelector(DIALOG_CONTENT)) {
        shown = true;
        clearTimeout(settle);
        settle = 0;
        return;
      }
      if (!shown || settle) return;
      settle = setTimeout(() => {
        settle = 0;
        if (!document.querySelector(DIALOG_CONTENT)) finish();
      }, 300);
    });
    watcher.observe(document.body, { subtree: true, childList: true });
    giveUp = setTimeout(() => { if (!shown) finish(); }, 3000);
    reveal('open');
  }

  document.addEventListener('click', event => {
    if (!browserHost() || !portalShell() || !(narrowQuery && narrowQuery.matches)) return;
    const target = event.target instanceof Element ? event.target : null;
    const item = target && target.closest('[data-slot="dropdown-menu-item"][role="menuitem"]');
    const menu = item && item.closest('[data-slot="dropdown-menu-content"][role="menu"]');
    if (!menu || item.hasAttribute('data-disabled')) return;
    const owner = document.getElementById(menu.getAttribute('aria-labelledby') || '');
    if (!owner || !owner.matches(PROJECT_PILL)) return;
    if (!item.querySelector(':scope > svg')) return;
    const plus = menu.querySelector('[role="menuitem"] > svg[data-pixel-icon="plus"]');
    const create = plus && plus.parentElement;
    if (!create) return;
    if (item !== create && !(create.compareDocumentPosition(item) & Node.DOCUMENT_POSITION_FOLLOWING)) return;
    if (document.querySelector(SESSIONS_SIDEBAR)) return;
    // 捕获阶段先于上游处理；等上游的 onSelect 写完状态再打开抽屉。
    setTimeout(revealProjectDialog, 0);
  }, true);

  /* ---- 修补 10：新外观触屏下，文件栏里点文件打不开预览 ----
     上游 main a789234：right-sidebar/files/tree.tsx 的文件行单击只选中，双击（onDoubleClick）才调 onPreviewFile，
     触屏上没有可靠的双击。处理：单击文件行，等上游选中完，给这一行补一次 dblclick，由上游自己打开预览。
     文件夹行带 aria-expanded，单击本来就是展开或收起，不动；正在改名的行里有输入框，也不动。
     审阅栏的文件树（review/file-tree.tsx）单击就能打开差异，不在 files-pane 里，不受影响。 */
  const FILE_TREE_ROW = '[data-slot="files-pane"] [data-slot="tree-row"]:not([aria-expanded])';

  document.addEventListener('click', event => {
    if (!portalShell() || !touchLayout() || event.shiftKey || event.detail > 1) return;
    const target = event.target instanceof Element ? event.target : null;
    const row = target && target.closest(FILE_TREE_ROW);
    if (!row || row.querySelector('input')) return;
    setTimeout(() => {
      if (row.isConnected) row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true, view: window }));
    }, 0);
  }, true);

  /* ---- 修补 3：WebApp 不提供应用本体卸载导航（上游 v0.23.1） ----
     settings/index.tsx 的 about:uninstall 侧栏行由 CSS 精确隐藏。
     OverlayNav 的窄屏栏紧邻 aside，首个子容器里是 TabDropdown 触发器，菜单 portal
     用 Radix aria-controls / aria-labelledby 关联。TabDropdown 不输出条目 id，所以只
     匹配该菜单末尾 About / Updates / Uninstall 三行与侧栏的本地化标签，避免误伤
     插件同名行、技能卸载及其他菜单。结构不符时不猜测，留待升级核对。
     命令面板 paletteValue = label + U+0001 + id，id 不依赖翻译或高亮文字。
     卸载修补本身不改桥/网络，只有修补 4 拒绝后端更新检查与升级，官方 browser uninstall stub 不变。 */
  const SETTINGS_NAV = 'aside[data-tour="overlay-nav"]';
  const UNINSTALL_NAV = 'button[data-tour="nav-about:uninstall"]';
  const PALETTE_ROWS = '[role="dialog"] [data-slot="command"] [data-slot="command-list"] ' +
    '[data-slot="command-item"][cmdk-item][data-value]';
  const PALETTE_UNINSTALL = 'sp-settings-page:about:uninstall';
  const HIDDEN_NAV_ATTR = 'data-fnos-uninstall-nav';
  const disabledRows = new Map();
  const disabledAttrs = { 'aria-disabled': 'true', 'data-disabled': 'true', tabindex: '-1', inert: '' };
  const rowLabel = el => el && el.querySelector(':scope > span')?.textContent.trim();

  function isUninstallCommand(el) {
    if (!el || !el.matches(PALETTE_ROWS)) return false;
    const value = el.getAttribute('data-value') || '';
    return value.slice(value.lastIndexOf('\u0001')) === '\u0001' + PALETTE_UNINSTALL;
  }

  /* ---- v0.23.1 手机设置布局：只标记 OverlayView + OverlayNav 的已核实结构 ----
     config:model 是设置特异标记，不读取本地化标题。TabDropdown portal 只凭 aria-controls 关联。
     不插入/搬动 React 节点、不接管事件；尺寸仅由 browser + phone CSS 调整。 */
  const SETTINGS_TAGS = ['data-fnos-settings', 'data-fnos-settings-card', 'data-fnos-settings-header',
    'data-fnos-settings-close', 'data-fnos-settings-bar', 'data-fnos-settings-badge', 'data-fnos-settings-menu'];
  function syncSettings() {
    const tags = new Map(SETTINGS_TAGS.map(name => [name, new Set()]));
    if (browserHost()) {
      for (const surface of document.querySelectorAll('[data-overlay-surface]')) {
        const nav = surface.querySelector(SETTINGS_NAV + ':has([data-tour="nav-config:model"])');
        if (!nav || nav.closest('[data-overlay-surface]') !== surface) continue;
        const card = nav.closest('[data-glass-raised]');
        const wrapper = card?.parentElement;
        const header = card?.firstElementChild;
        const content = header?.nextElementSibling;
        const bar = nav.nextElementSibling;
        const trigger = bar?.firstElementChild?.querySelector(':scope > button[data-slot="dropdown-menu-trigger"][aria-haspopup="menu"]');
        const close = header?.querySelector(':scope > div > button:has(i.codicon-close)');
        if (wrapper?.parentElement !== surface || wrapper?.firstElementChild !== card ||
            !header?.matches('div') || !content?.matches('div') || !content.contains(nav) ||
            !bar?.matches('div') || !bar.nextElementSibling?.matches('main') || !trigger || !close) continue;
        for (const [name, node] of [['data-fnos-settings', surface], ['data-fnos-settings-card', card],
          ['data-fnos-settings-header', header], ['data-fnos-settings-close', close], ['data-fnos-settings-bar', bar]]) {
          tags.get(name).add(node);
        }
        const badge = card.nextElementSibling;
        if (badge?.matches('div') && badge.querySelector(':scope > button[data-glass-opaque]')) {
          tags.get('data-fnos-settings-badge').add(badge);
        }
        const menu = document.getElementById(trigger.getAttribute('aria-controls') || '');
        if (menu?.matches('[data-slot="dropdown-menu-content"][role="menu"]')) tags.get('data-fnos-settings-menu').add(menu);
      }
    }
    // 复用/改名/切换宿主时撤销旧标记；不反复写属性，不产生 observer 循环。
    for (const [name, nodes] of tags) {
      for (const node of document.querySelectorAll('[' + name + ']')) if (!nodes.has(node)) node.removeAttribute(name);
      for (const node of nodes) if (!node.hasAttribute(name)) node.setAttribute(name, '');
    }
  }

  /* v0.23.1 ProfileRail 的 condensed 下拉：槽位可能被 Radix asChild/Tip 合并，
     按侧栏 + rail 的直接子结构和 aria-controls 关联；不读翻译文字、不接管 profile 事件。 */
  const PROFILE_TRIGGER = '[data-tour="sessions-sidebar"] [data-slot="profile-rail"] > div > button[aria-haspopup="menu"][aria-controls]';
  function syncProfileMenus() {
    const menus = new Set();
    if (browserHost()) {
      for (const trigger of document.querySelectorAll(PROFILE_TRIGGER)) {
        const menu = document.getElementById(trigger.getAttribute('aria-controls'));
        if (menu?.matches('[data-slot="dropdown-menu-content"][role="menu"]')) menus.add(menu);
      }
    }
    for (const menu of document.querySelectorAll('[data-fnos-profile-menu]')) {
      if (!menus.has(menu)) menu.removeAttribute('data-fnos-profile-menu');
    }
    for (const menu of menus) if (!menu.hasAttribute('data-fnos-profile-menu')) menu.setAttribute('data-fnos-profile-menu', '');
  }
  new MutationObserver(syncProfileMenus).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['data-hermes-desktop-host', 'data-tour', 'data-slot', 'aria-haspopup', 'aria-controls', 'id', 'role'],
  });
  syncProfileMenus();

  function syncUninstallNavigation() {
    const targets = new Set();
    if (browserHost()) {
      for (const nav of document.querySelectorAll(SETTINGS_NAV)) {
        const uninstall = nav.querySelector(UNINSTALL_NAV);
        const updates = nav.querySelector('button[data-tour="nav-about:updates"]');
        const about = nav.querySelector('button[data-tour="nav-about"]');
        if (!uninstall || !updates || !about || !nav.querySelector('button[data-tour="nav-config:model"]')) continue;
        targets.add(uninstall);
        const trigger = nav.nextElementSibling?.firstElementChild?.querySelector(
          'button[data-slot="dropdown-menu-trigger"][aria-haspopup="menu"]');
        if (!trigger) continue;
        const controls = trigger.getAttribute('aria-controls');
        for (const menu of document.querySelectorAll('[data-slot="dropdown-menu-content"][role="menu"]')) {
          const labelledBy = (menu.getAttribute('aria-labelledby') || '').split(/\s+/);
          const linked = (controls && menu.id === controls) || (trigger.id && labelledBy.includes(trigger.id));
          if (!linked || (controls && menu.id !== controls)) continue;
          const rows = [...menu.querySelectorAll(':scope > [data-slot="dropdown-menu-item"][role="menuitem"]')];
          const last = rows.slice(-3);
          if (last.length === 3 && [about, updates, uninstall].every((row, i) =>
            rowLabel(row) && rowLabel(row) === rowLabel(last[i]))) targets.add(last[2]);
        }
      }
      for (const row of document.querySelectorAll(PALETTE_ROWS)) {
        if (isUninstallCommand(row)) targets.add(row);
      }
    }
    // 不删除 React 拥有的节点。恢复复用/改名的行，且不反复写属性触发 observer。
    for (const [row, saved] of disabledRows) {
      if (targets.has(row)) continue;
      row.removeAttribute(HIDDEN_NAV_ATTR);
      for (const [name, value] of Object.entries(saved)) {
        if (row.getAttribute(name) !== disabledAttrs[name]) continue;
        if (value === null) row.removeAttribute(name);
        else row.setAttribute(name, value);
      }
      disabledRows.delete(row);
    }
    for (const row of targets) {
      if (!disabledRows.has(row)) disabledRows.set(row, Object.fromEntries(
        Object.keys(disabledAttrs).map(name => [name, row.getAttribute(name)])));
      if (!row.hasAttribute(HIDDEN_NAV_ATTR)) row.setAttribute(HIDDEN_NAV_ATTR, '');
      for (const [name, value] of Object.entries(disabledAttrs)) {
        if (row.getAttribute(name) !== value) row.setAttribute(name, value);
      }
    }
    redirectUninstallRoute();
    syncSettings();
  }

  // main.tsx 使用 HashRouter。只替换 hash 内的目标 page。代理 base、外层 query、
  // hash 内其他 query（包括重复项/原编码）、history.state/idx/key 与栈长度均保留。
  // replaceState 本身不通知 React Router，故显式派发 popstate，不能仅改 URL。
  const originalReplaceState = history.replaceState;
  function redirectUninstallRoute() {
    if (!browserHost()) return;
    const match = /^(#\/?settings\/?\?)([^#]*)(#.*)?$/.exec(location.hash);
    if (!match) return;
    const params = new URLSearchParams(match[2]);
    if (params.get('tab') !== 'about' || params.get('page') !== 'uninstall') return;
    const query = match[2].split('&').map(part =>
      new URLSearchParams(part).has('page') ? 'page=updates' : part).join('&');
    const next = location.pathname + location.search + match[1] + query + (match[3] || '');
    originalReplaceState.call(history, history.state, '', next);
    window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
  }
  // React Router 的 push/replace 不会产生原生 popstate。等调用者完成本轮导航后纠正，
  // 避免在其同步状态更新中插入嵌套导航。原方法的返回值、参数和异常原样保留。
  let routeCheckQueued = false;
  function queueRouteCheck() {
    if (routeCheckQueued) return;
    routeCheckQueued = true;
    queueMicrotask(() => { routeCheckQueued = false; redirectUninstallRoute(); });
  }
  for (const method of ['pushState', 'replaceState']) {
    const original = history[method];
    history[method] = function (...args) {
      const result = original.apply(this, args);
      queueRouteCheck();
      return result;
    };
  }
  window.addEventListener('popstate', queueRouteCheck);
  window.addEventListener('hashchange', queueRouteCheck);

  // CSS 隐藏 + aria-disabled 让 cmdk 跳过该行。若它已经选中，拦下其 Enter，
  // 不拦其他命令/菜单。程序性点击同样不能执行被隐藏的入口。
  function blockUninstallSelection(event) {
    if (!browserHost()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    let row = target.closest('[' + HIDDEN_NAV_ATTR + ']') || target.closest(SETTINGS_NAV + ' ' + UNINSTALL_NAV);
    if (!row && event.type === 'keydown' && event.key === 'Enter') {
      row = target.closest('[data-slot="command"]')?.querySelector(
        '[data-slot="command-item"][aria-selected="true"]');
    }
    if (!row) row = target.closest('[data-slot="command-item"]');
    if (!(row && (row.hasAttribute(HIDDEN_NAV_ATTR) || row.matches(SETTINGS_NAV + ' ' + UNINSTALL_NAV) || isUninstallCommand(row)))) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  document.addEventListener('click', blockUninstallSelection, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') blockUninstallSelection(event);
  }, true);
  new MutationObserver(syncUninstallNavigation).observe(document.documentElement, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ['data-hermes-desktop-host', 'data-tour', 'data-slot', 'data-value',
      'aria-controls', 'aria-labelledby', 'aria-disabled', 'id', 'data-overlay-surface', 'data-glass-raised'],
  });
  syncUninstallNavigation();

  /* ---- 修补 12：智能体「屏幕」页的「安装到主机」（上游 main 2026-12 screen-install.tsx）----
     按钮会让网关在主机上用 sudo 装系统软件包。patch.css 已把它收起，这里再拦程序性点击和键盘触发。
     按结构定位（安装命令 <code> 后紧跟的按钮），不按显示文字匹配。 */
  const SCREEN_INSTALL_BUTTON = '.min-h-48.place-items-center > .max-w-lg > code.select-text.break-all + button';
  function blockScreenInstall(event) {
    if (!browserHost()) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || !target.closest(SCREEN_INSTALL_BUTTON)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  document.addEventListener('click', blockScreenInstall, true);
  document.addEventListener('keydown', event => {
    if (event.key === 'Enter' || event.key === ' ') blockScreenInstall(event);
  }, true);

  /* ---- 修补 13：触屏下对话输入框「有焦点但没弹键盘」时，单击点不进去 ----
     上游 v0.23.6 / main 2026-12：模型、推理强度等菜单关闭后派发 hermes:release-typing-focus，
     use-keybinds.ts 在下一帧把焦点还给对话输入框。这次聚焦不在手势内，iOS 不弹键盘，
     但 document.activeElement 已经是输入框；之后 touch-text-entry.ts 的 onTouchEnd 见「已聚焦」直接返回，
     iOS 又会丢掉这次单击的合成 click，于是要双击或先点别处才进得去。
     处理：记下输入框的焦点是不是在手势内拿到的。不是的话，短点按落在它上面时先让它失焦，
     上游随后在同一次 touchend 里重新聚焦并按落点放光标。键盘本来就开着的正常打字不受影响。 */
  const RICH_INPUT = '[data-slot="composer-rich-input"]';
  let gestureEvent = null;
  let typingEditor = null;
  let editorTap = null;
  let revivedEditor = null;
  // 事件派发结束后 eventPhase 回到 0，据此判断聚焦是否发生在这次手势的处理过程中。
  for (const type of ['touchend', 'mousedown', 'mouseup', 'click', 'keydown']) {
    window.addEventListener(type, event => { if (event.isTrusted) gestureEvent = event; }, true);
  }
  document.addEventListener('focusin', event => {
    if (!(event.target instanceof Element) || !event.target.matches(RICH_INPUT)) return;
    typingEditor = gestureEvent && gestureEvent.eventPhase !== 0 ? event.target : null;
  }, true);
  document.addEventListener('focusout', event => { if (event.target === typingEditor) typingEditor = null; }, true);
  document.addEventListener('touchstart', event => {
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    const editor = touch && touchLayout() && event.target instanceof Element ? event.target.closest(RICH_INPUT) : null;
    editorTap = editor ? { at: event.timeStamp, x: touch.clientX, y: touch.clientY, editor } : null;
  }, { capture: true, passive: true });
  document.addEventListener('touchmove', event => {
    const touch = event.touches.length === 1 ? event.touches[0] : null;
    if (editorTap && (!touch || tapMoved(editorTap, touch))) editorTap = null;
  }, { capture: true, passive: true });
  document.addEventListener('touchcancel', () => { editorTap = null; }, true);
  document.addEventListener('touchend', event => {
    const began = editorTap;
    editorTap = null;
    const touch = event.changedTouches[0];
    if (!began || !touch || event.touches.length || tapMoved(began, touch) || event.timeStamp - began.at > 500) return;
    const editor = began.editor;
    if (document.activeElement !== editor || typingEditor === editor || editor.getAttribute('contenteditable') === 'false') return;
    revivedEditor = editor;
    editor.blur();
  }, true);
  // 上游这次没有接手重新聚焦时，仍在手势内把焦点放回去，不让输入框停在失焦状态。
  window.addEventListener('touchend', () => {
    const editor = revivedEditor;
    revivedEditor = null;
    if (editor && editor.isConnected && document.activeElement !== editor) editor.focus();
  });

  /* ---- 修补 15：新外观触屏下，回复中输入了内容，主按钮仍是停止 ----
     上游 main 2026-12 composer/portal/portal-actions.tsx：busy 时主圆钮固定为停止，只有「有内容且不在等卡片回答」
     时旁边才出现排队按钮（.portal-composer-queue）。手机上没有 Enter 键，这时只能排队或先停止。
     仅浏览器宿主 + 新外观 + 触屏，同组出现排队按钮时把停止按钮画成发送；点按交给所在表单的提交，
     忙时打断还是排队仍由上游 submitDraft 决定。按下时保留输入框焦点，与上游发送按钮的 keepEditorFocus 相同。
     读屏名称仍是上游的「停止」；鼠标设备不接管。 */
  const COMPOSER_STOP = '[data-portal-composer] .portal-composer-trail .portal-composer-stop';
  const COMPOSER_SEND = 'data-fnos-composer-send';
  const stopAsSend = stop => touchLayout() && portalShell() && stop.matches(COMPOSER_STOP) &&
    Boolean(stop.closest('.portal-composer-trail').querySelector('.portal-composer-queue'));
  function syncComposerSend() {
    for (const stop of document.querySelectorAll(COMPOSER_STOP + ', [' + COMPOSER_SEND + ']')) {
      const send = stopAsSend(stop);
      if (stop.hasAttribute(COMPOSER_SEND) !== send) stop.toggleAttribute(COMPOSER_SEND, send);
    }
  }
  const composerSend = target => {
    const stop = target instanceof Element ? target.closest('[' + COMPOSER_SEND + ']') : null;
    return stop && stopAsSend(stop) ? stop : null;
  };
  document.addEventListener('mousedown', event => {
    if (composerSend(event.target)) event.preventDefault();
  }, true);
  document.addEventListener('click', event => {
    const stop = composerSend(event.target);
    if (!stop) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    stop.closest('form')?.requestSubmit();
  }, true);
  new MutationObserver(syncComposerSend).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, attributeFilter: ['data-hermes-desktop-host', 'data-shell'],
  });
  touchQuery?.addEventListener?.('change', syncComposerSend);
  syncComposerSend();

  // v0.23.0 根错误页由 React 管理。恢复出口仅挂在 body，不按翻译文本匹配。
  const RECOVERY_ATTR = 'data-fnos-crash-recovery';
  let recoveryEl = null;
  function rootCrashFallback() {
    if (!browserHost()) return null;
    return [...document.querySelectorAll('div[data-glass-opaque].fixed.inset-0')].find(el =>
      el.classList.contains('z-(--z-crash)')) || null;
  }
  function panelBaseUrl() {
    // 只接受已核实的代理入口末尾。绝不使用 referrer、<base>、外部 query 或猜测端口。
    if (!/^https?:$/.test(location.protocol) || location.origin === 'null' ||
        !/\/webapp\/$/.test(location.pathname)) return null;
    const url = new URL(location.href);
    url.pathname = location.pathname.replace(/\/webapp\/$/, '/');
    // 面板已支持 view 深链，覆盖可能记住的 webapp 视图，但不写 hermes_view 存储。
    url.search = '?view=overview';
    url.hash = '';
    return url.origin === location.origin ? url.href : null;
  }
  function createCrashRecovery() {
    const region = document.createElement('section');
    region.setAttribute(RECOVERY_ATTR, '');
    region.setAttribute('aria-label', 'WebApp 界面恢复');
    const text = document.createElement('p');
    text.textContent = '已保存的会话和设置会保留；重载可能丢失未发送的内容。';
    const actions = document.createElement('div');
    const embedded = window.parent !== window;
    const panelUrl = embedded ? null : panelBaseUrl();
    const back = document.createElement(panelUrl ? 'a' : 'button');
    back.textContent = '返回管理面板';
    if (panelUrl) back.href = panelUrl;
    else back.type = 'button';
    back.addEventListener('click', event => {
      if (!rootCrashFallback()) { event.preventDefault(); return; }
      if (panelUrl) return; // 同源绝对链接，在当前标签页返回面板。
      event.preventDefault();
      if (!embedded || location.origin === 'null') {
        toast('无法确认管理面板地址，请从 fnOS 应用入口返回。');
        return;
      }
      try {
        window.parent.postMessage({ type: 'fnos-webapp-recovery', action: 'return-to-panel' }, location.origin);
      } catch {
        toast('无法通知管理面板，请退出全屏后从面板导航返回。');
      }
    });
    const home = document.createElement('button');
    home.type = 'button';
    home.textContent = '返回对话首页并重载';
    home.addEventListener('click', () => {
      if (!rootCrashFallback()) return;
      try {
        // main.tsx: HashRouter。绕过本补丁的路由 hook，不派发路由事件，直接重载本页。
        originalReplaceState.call(history, history.state, '', location.pathname + location.search + '#/');
        location.reload();
      } catch {
        toast('无法重载对话首页，请使用浏览器刷新后重试。');
      }
    });
    actions.append(back, home);
    region.append(text, actions);
    return region;
  }
  function syncCrashRecovery() {
    if (!document.body || !rootCrashFallback()) {
      if (recoveryEl) recoveryEl.remove();
      recoveryEl = null;
      return;
    }
    if (!recoveryEl) recoveryEl = createCrashRecovery();
    // React 根反复挂载不产生副本。宿主节点被移除时重新挂回同一个补丁节点。
    if (recoveryEl.parentNode !== document.body) document.body.appendChild(recoveryEl);
  }
  new MutationObserver(syncCrashRecovery).observe(document.documentElement, {
    subtree: true, childList: true, attributes: true,
    attributeFilter: ['data-hermes-desktop-host', 'data-glass-opaque', 'class'],
  });
  syncCrashRecovery();

  window.__fnosWebappPatch = Object.freeze({ version: VERSION, diag, toast });
  console.info(TAG + ' v' + VERSION + ' loaded');
}());
