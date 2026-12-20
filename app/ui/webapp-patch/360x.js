/* 360x：360 极速浏览器X（Chrome 132 内核）把滚动容器的渐隐遮罩（mask-image）画成实心黑块，
   左侧会话列表固定展开时整块变黑。识别到 360 标识或 Chrome 132 内核时去掉这类遮罩，代价是列表首尾少一段渐隐。
   只在面板内嵌的 WebApp 生效，9120 原生入口不注入。
   上游或 360 修好后：删除本文件，并删掉 app/server/webapp-proxy.js 里两处带“360x”的行。 */
(function () {
  'use strict';
  const ua = navigator.userAgent || '';
  const brands = ((navigator.userAgentData && navigator.userAgentData.brands) || []).map(item => item.brand).join(' ');
  const hit = /QIHU|360EE|360SE|QihooBrowser/i.test(ua + ' ' + brands) ? '360' : /\bChrome\/132\./.test(ua) ? 'chrome132' : '';
  if (!hit || document.querySelector('style[data-fnos-360x]')) return;
  document.documentElement.setAttribute('data-fnos-360x', hit);
  const style = document.createElement('style');
  style.setAttribute('data-fnos-360x', '');
  style.textContent = '.scroll-fade-y,.portal-section-scroll{-webkit-mask-image:none!important;mask-image:none!important}';
  document.head.appendChild(style);
})();
