// ==UserScript==
// @name         Box Mix Selector
// @namespace    https://github.com/trentnucc/rvre
// @version      0.1.0
// @description  Worked example for the rvre userscript suite — replace the body with your real Box Mix logic.
// @author       trentnucc
// @match        *://*/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/boxmix.user.js
// @downloadURL  https://raw.githubusercontent.com/trentnucc/rvre/main/scripts/boxmix.user.js
// ==/UserScript==

/*
 * This is a TEMPLATE / worked example.
 *
 * It proves the whole pipeline end to end: on every page it drops a small badge
 * in the bottom-right corner showing the running @version. Bump the version with
 * `tools/publish.sh boxmix`, and within a Tampermonkey update cycle the badge
 * changes for everyone who installed it — that's the auto-update this repo is for.
 *
 * When you're ready, narrow the @match line above and replace everything below
 * with your actual script.
 */
(function () {
  'use strict';

  const VERSION =
    (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '0.1.0';

  function addBadge() {
    if (document.getElementById('rvre-boxmix-badge')) return;
    const badge = document.createElement('div');
    badge.id = 'rvre-boxmix-badge';
    badge.textContent = 'Box Mix v' + VERSION;
    Object.assign(badge.style, {
      position: 'fixed',
      bottom: '12px',
      right: '12px',
      zIndex: '2147483647',
      font: '12px/1.4 system-ui, sans-serif',
      color: '#fff',
      background: 'rgba(20, 20, 20, 0.85)',
      padding: '4px 8px',
      borderRadius: '6px',
      pointerEvents: 'none',
      userSelect: 'none',
    });
    document.body.appendChild(badge);
  }

  if (document.body) addBadge();
  else document.addEventListener('DOMContentLoaded', addBadge);
})();
