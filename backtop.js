/* 通用「回到顶端」按钮：注入样式 + 按钮，滚动 320px 后出现 */
(function () {
  if (window.__backTopInstalled) return;
  window.__backTopInstalled = true;
  var css = '.to-top{position:fixed;right:22px;bottom:26px;width:40px;height:40px;border-radius:12px;' +
    'border:1px solid #e3e8f3;background:rgba(255,255,255,.9);backdrop-filter:blur(10px);color:#6373a8;' +
    'display:flex;align-items:center;justify-content:center;cursor:pointer;' +
    'box-shadow:0 4px 16px -6px rgba(31,42,68,.18);opacity:0;transform:translateY(8px);' +
    'pointer-events:none;padding:0;z-index:9999;' +
    'transition:opacity .2s,transform .2s,color .15s,background .15s,border-color .15s,box-shadow .15s}' +
    '.to-top.show{opacity:1;transform:none;pointer-events:auto}' +
    '.to-top:hover{color:#3f51e8;background:#fff;border-color:#c9d2ea;box-shadow:0 6px 20px -6px rgba(63,81,232,.28)}' +
    '.to-top:active{transform:translateY(1px)}' +
    '@media(max-width:560px){.to-top{right:14px;bottom:18px;width:38px;height:38px;border-radius:11px}}';
  var st = document.createElement('style');
  st.textContent = css;
  (document.head || document.documentElement).appendChild(st);
  function mount() {
    if (document.getElementById('__backTopBtn')) return;
    var btn = document.createElement('button');
    btn.id = '__backTopBtn';
    btn.className = 'to-top';
    btn.type = 'button';
    btn.title = '回到顶端';
    btn.setAttribute('aria-label', '回到顶端');
    btn.innerHTML = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 19V5"/><path d="M5 12l7-7 7 7"/></svg>';
    document.body.appendChild(btn);
    function sync() {
      btn.classList.toggle('show', (window.scrollY || document.documentElement.scrollTop || 0) > 320);
    }
    window.addEventListener('scroll', sync, { passive: true });
    btn.addEventListener('click', function () {
      try { window.scrollTo({ top: 0, behavior: 'smooth' }); }
      catch (e) { window.scrollTo(0, 0); }
    });
    sync();
  }
  if (document.body) mount();
  else document.addEventListener('DOMContentLoaded', mount);
})();