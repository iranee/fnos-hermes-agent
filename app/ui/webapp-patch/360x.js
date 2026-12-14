/* 360x：360 极速浏览器X（Chrome 132 内核）把上游滚动容器的渐隐遮罩画成不透明黑块，
   固定展开的会话列表整块变黑。只在识别到 360 标记或 Chrome 132 内核时去掉这层遮罩，其他浏览器不动。
   遮罩来源：上游 styles.css 的 scroll-fade-y、portal-sidebar.css 的 .portal-section-scroll。
   浏览器或上游修好后，删除本文件、scripts/tests/webapp-360x.test.js 和 webapp-proxy.js 里两处带 360x 注释的行。 */
(function () {
  'use strict';
  const MARK = /QIHU|360EE|360SE|QihooBrowser/i;
  const nav = window.navigator || {};
  const ua = String(nav.userAgent || '');
  const brands = (nav.userAgentData && Array.isArray(nav.userAgentData.brands)) ? nav.userAgentData.brands : [];
  const branded = MARK.test(ua) || brands.some(item => MARK.test(String(item && item.brand || '')));
  const chrome132 = /\bChrome\/132\./.test(ua) ||
    brands.some(item => /^(Chromium|Google Chrome)$/.test(String(item && item.brand || '')) && String(item.version) === '132');
  const hit = branded ? '360' : chrome132 ? 'chrome132' : '';
  if (!hit || document.documentElement.hasAttribute('data-fnos-360x')) return;
  document.documentElement.setAttribute('data-fnos-360x', hit);
  const style = document.createElement('style');
  style.id = 'fnos-360x';
  style.textContent = '.scroll-fade-y,.portal-sidebar .portal-section-scroll{-webkit-mask-image:none!important;mask-image:none!important}';
  (document.head || document.documentElement).appendChild(style);
})();
