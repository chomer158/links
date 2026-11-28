/* 点击计数（每日首次点击 + 累计首次）
 * 用 abacus.jasoncameron.dev 的免费计数（无需注册、按 key 自增），
 * 每个浏览器每天对同一个短码只计一次，所以「今日」= 当天首次点击的人数。
 */
(function () {
  var NS = 'whale-links';
  var API = 'https://abacus.jasoncameron.dev';

  function dayStr(d) {
    d = d || new Date();
    var p = function (n) { return String(n).padStart(2, '0'); };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function beacon(url) {
    // keepalive：页面马上要跳走了，请求照样发得出去
    try {
      fetch(url, { keepalive: true, mode: 'no-cors', cache: 'no-store' }).catch(function () {});
    } catch (e) {
      try { var img = new Image(); img.src = url; } catch (e2) {}
    }
  }

  // 记一次首次点击；返回 true 表示这次是今天第一次（调用方可稍微等一会儿再跳）
  function firstClick(code) {
    try {
      var k = 'wl-seen:' + code + ':' + dayStr();
      if (localStorage.getItem(k)) return false;
      localStorage.setItem(k, '1');
    } catch (e) {
      return false; // 没有 localStorage 就不计，免得刷新一下就刷一次数
    }
    beacon(API + '/hit/' + NS + '/' + code + '-' + dayStr());
    try {
      var ever = 'wl-ever:' + code;
      if (!localStorage.getItem(ever)) {
        localStorage.setItem(ever, '1');
        beacon(API + '/hit/' + NS + '/' + code + '-uv');
      }
    } catch (e) {}
    return true;
  }

  var cache = {};
  async function get(code, key) {
    var ck = code + '|' + key;
    var now = Date.now();
    if (cache[ck] && now - cache[ck].t < 60000) return cache[ck].v;
    try {
      var r = await fetch(API + '/get/' + NS + '/' + code + '-' + key);
      if (!r.ok) return 0;
      var j = await r.json();
      var v = Number(j.value) || 0;
      cache[ck] = { v: v, t: now };
      return v;
    } catch (e) {
      return 0;
    }
  }

  function today(code) { return get(code, dayStr()); }
  function ever(code) { return get(code, 'uv'); }
  function onDay(code, d) { return get(code, dayStr(d)); }

  window.WhaleCount = { firstClick: firstClick, today: today, ever: ever, onDay: onDay, dayStr: dayStr, NS: NS };
})();
