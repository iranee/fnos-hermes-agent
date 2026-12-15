(function () {
  'use strict';
  if (window.__fnosCompletionVolume) return;
  window.__fnosCompletionVolume = { version: 1 };

  const KEY = 'fnos.completion-sound-volume.v1';
  const ANCHOR = 'setting-field-notifications.completion-sound';
  const CONTROL = 'fnos-completion-volume';
  const supported = Boolean(window.AudioNode && window.AudioParam && window.GainNode && window.BiquadFilterNode && window.ConvolverNode);
  const normalize = value => value !== null && /^\d+$/.test(value) && Number(value) <= 400 ? Math.round(Number(value) / 10) * 10 : 100;
  function readVolume() {
    try { return normalize(localStorage.getItem(KEY)); } catch { return 100; }
  }
  let volume = readVolume(), saved = true;

  function render() {
    const control = document.getElementById(CONTROL);
    if (!control) return;
    const slider = control.querySelector('input');
    slider.value = String(volume);
    slider.setAttribute('aria-valuetext', volume === 0 ? '0%，无声' : volume + '%');
    control.querySelector('output').textContent = volume + '%';
    control.querySelector('p').textContent = !supported ? '当前浏览器不支持提示音。'
      : saved ? '100% 为原音量，最高放大至 4 倍。' : '浏览器未能保存，音量仅对当前页面生效。';
  }

  function mount() {
    const anchor = document.getElementById(ANCHOR), existing = document.getElementById(CONTROL);
    if (existing && anchor && existing.previousElementSibling === anchor) return;
    existing?.remove();
    if (!anchor) return;
    const control = document.createElement('div');
    control.id = CONTROL;
    control.setAttribute('data-slot', 'settings-row');
    control.setAttribute('data-setting', '');
    control.innerHTML = '<div class="fnos-volume-grid"><div><label for="fnos-completion-volume-slider">提示音量</label><p id="fnos-completion-volume-hint"></p></div><div class="fnos-volume-controls"><input id="fnos-completion-volume-slider" type="range" min="0" max="400" step="10" aria-describedby="fnos-completion-volume-hint"><output for="fnos-completion-volume-slider"></output></div></div>';
    const slider = control.querySelector('input');
    slider.disabled = !supported;
    slider.addEventListener('input', () => {
      volume = normalize(slider.value);
      try { localStorage.setItem(KEY, String(volume)); saved = true; } catch { saved = false; }
      render();
    });
    anchor.after(control);
    render();
  }

  window.addEventListener('storage', event => {
    if (event.key !== KEY && event.key !== null) return;
    volume = readVolume();
    saved = true;
    render();
  });
  new MutationObserver(mount).observe(document.documentElement, { childList: true, subtree: true });
  mount();

  if (!supported) return;
  const incoming = new WeakMap(), outgoing = new WeakMap(), adjusted = new WeakSet(), scheduled = new WeakMap();
  const setValueAtTime = AudioParam.prototype.setValueAtTime;
  AudioParam.prototype.setValueAtTime = function (value, time) {
    const result = setValueAtTime.call(this, value, time);
    scheduled.set(this, { value: Number(value), time: Number(time) });
    return result;
  };
  function near(node, param, expected) {
    const event = scheduled.get(param);
    // 新音频图尚未渲染时，AudioParam.value 仍可能是默认值。
    const value = event && event.time <= node.context.currentTime ? event.value : param.value;
    return Math.abs(value - expected) < 0.00001;
  }
  const edges = (map, node) => map.get(node) || [];
  function add(map, node, peer) {
    let peers = map.get(node);
    if (!peers) map.set(node, peers = new Set());
    peers.add(peer);
  }
  function adjust(wet) {
    if (!(wet instanceof GainNode) || !near(wet, wet.gain, 0.34)) return;
    for (const reverb of edges(incoming, wet)) {
      if (!(reverb instanceof ConvolverNode)) continue;
      for (const tone of edges(incoming, reverb)) {
        if (!(tone instanceof BiquadFilterNode) || tone.type !== 'lowpass' ||
            !near(tone, tone.frequency, 3800) || !near(tone, tone.Q, 0.32)) continue;
        const dry = [...edges(outgoing, tone)].find(node => node instanceof GainNode && near(node, node.gain, 0.88) &&
          [...edges(outgoing, node)].includes(node.context.destination));
        if (!dry) continue;
        for (const master of edges(incoming, tone)) {
          // Hermes v1.0.3 的完整提示音通路；不按单个增益值放大共享音频。
          if (!(master instanceof GainNode) || adjusted.has(master) || !near(master, master.gain, 0.48)) continue;
          master.gain.setValueAtTime(0.48 * volume / 100, master.context.currentTime);
          adjusted.add(master);
        }
      }
    }
  }
  const connect = AudioNode.prototype.connect;
  AudioNode.prototype.connect = function (destination, ...ports) {
    const result = connect.call(this, destination, ...ports);
    if (destination instanceof AudioNode) {
      add(outgoing, this, destination);
      // destination 跟随整个页面存活，不在它上面累计已播放的音频节点。
      if (destination !== this.context.destination) add(incoming, destination, this);
      else adjust(this);
    }
    return result;
  };
  const disconnect = AudioNode.prototype.disconnect;
  AudioNode.prototype.disconnect = function (...args) {
    const result = disconnect.apply(this, args);
    const targets = typeof args[0] === 'object' && args[0] !== null ? [args[0]] : edges(outgoing, this);
    for (const target of targets) {
      incoming.get(target)?.delete(this);
      outgoing.get(this)?.delete(target);
    }
    if (!outgoing.get(this)?.size) outgoing.delete(this);
    return result;
  };
})();
