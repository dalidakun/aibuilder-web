/* 缠学社区观察池的「中线临界点」同款个股走势弹窗。
 * 复用 stocks.css 的弹窗样式与 stocks.js 的蜡烛图 / MA5·10·250 / MACD 画法：
 * 周期 1 小时 / 日线 / 周线，默认日线；可拖动平移、十字线、上一只 / 下一只。 */
(function () {
  "use strict";

  var C = window.AccountCommon;
  var $ = function (id) { return document.getElementById(id); };
  if (!C) return;

  var MA5_COLOR = "#D6336C";
  var state = { market: { detail: null } };
  var D = {
    sym: "",
    name: "",
    code: "",
    period: "d",
    bars: [],
    hover: -1,
    geom: null,
    panEnd: 0,
    token: 0,
    indicator: "macd"
  };
  var onChange = null;
  var drag = null;

  function isNum(v) {
    return typeof v === "number" && isFinite(v);
  }

  function chartPrice(v) {
    return isNum(v) ? v.toFixed(2) : "—";
  }

  function codeText(sym) {
    return /^US\./.test(sym) ? String(sym).slice(3) : String(sym).slice(2);
  }

  function klineCode(sym) {
    if (/^US\./.test(sym)) return "us" + String(sym).slice(3);
    return String(sym).toLowerCase();
  }

  function isMinutes(period) {
    return period !== "d" && period !== "w";
  }

  function fmtBarTime(t, period) {
    var d = new Date(t);
    var p2 = function (v) { return String(v).padStart(2, "0"); };
    if (isMinutes(period)) {
      return p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
    }
    return d.getFullYear() + "-" + p2(d.getMonth() + 1) + "-" + p2(d.getDate());
  }

  function detailMaxBars(period) {
    return isMinutes(period) ? 240 : 200;
  }

  function maSeries(closes, n) {
    var out = new Array(closes.length);
    var sum = 0;
    for (var i = 0; i < closes.length; i++) {
      sum += closes[i];
      if (i >= n) sum -= closes[i - n];
      if (i >= n - 1) out[i] = sum / n;
    }
    return out;
  }

  function emaSeries(vals, n) {
    var k = 2 / (n + 1);
    var out = new Array(vals.length);
    var prev = null;
    for (var i = 0; i < vals.length; i++) {
      var v = vals[i];
      if (!isNum(v)) { out[i] = prev; continue; }
      prev = prev === null ? v : v * k + prev * (1 - k);
      out[i] = prev;
    }
    return out;
  }

  function macdSeries(closes) {
    var e12 = emaSeries(closes, 12);
    var e26 = emaSeries(closes, 26);
    var dif = new Array(closes.length);
    for (var i = 0; i < closes.length; i++) dif[i] = (e12[i] || 0) - (e26[i] || 0);
    var dea = emaSeries(dif, 9);
    var hist = new Array(closes.length);
    for (var j = 0; j < closes.length; j++) hist[j] = (dif[j] - (dea[j] || 0)) * 2;
    return { dif: dif, dea: dea, hist: hist };
  }

  function detailMa(closes, n) {
    var vals = maSeries(closes, n);
    return vals.length ? vals[vals.length - 1] : null;
  }

  function drawBarsChart(cv, d) {
    if (!cv || !d || !d.bars.length) return;
    cv.dataset.indicator = d.indicator === 'macd' ? 'macd' : 'vol';
    var W = Math.max(cv.clientWidth, 320);
    var H = Math.max(cv.clientHeight, 220);
    var dpr = window.devicePixelRatio || 1;
    cv.width = Math.round(W * dpr);
    cv.height = Math.round(H * dpr);
    var ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    var all = d.bars;
    var maxBars = d.maxBars || detailMaxBars(d.period);
    var total = all.length;
    var end = Math.min(total, d.panEnd || total);
    var start = Math.max(0, end - maxBars);
    end = Math.min(total, start + maxBars);
    d.panEnd = end;
    var view = all.slice(start, end);
    var n = view.length;
    if (n < 2) return;
    var isMacd = d.indicator === 'macd';

    var UP = '#ad3535', DOWN = '#2f7a4f';
    var GRID = 'rgba(36,31,22,0.09)', AXIS = '#8a8270';
    var MA_COLORS = { 5: MA5_COLOR, 10: '#3565d6', 250: '#8a94a6' };
    var maSpecs = [5, 10, 250];
    var closes = all.map(function (b) { return b.c; });
    var maAll = {};
    maSpecs.forEach(function (k) { maAll[k] = maSeries(closes, k).slice(start, end); });
    var macdAll = isMacd ? macdSeries(closes) : null;

    var left = 10, right = W - 56, top = 10, bottom = H - 20;
    // 副图（成交量 / MACD）高度：默认约 22%，可以按住中间的分隔条上下拖
    var defaultSub = Math.max(84, Math.min(150, H * 0.22));
    var subH = isNum(d.subH) && d.subH > 0 ? d.subH : defaultSub;
    subH = Math.max(56, Math.min(H * 0.45, subH));
    var volH = subH;
    var volBottom = bottom;
    var volTop = volBottom - volH;
    var priceBottom = volTop - 12;
    var priceTop = top;

    var lo = Infinity, hi = -Infinity;
    view.forEach(function (b) { lo = Math.min(lo, b.l); hi = Math.max(hi, b.h); });
    maSpecs.forEach(function (k) {
      maAll[k].forEach(function (v) {
        if (isNum(v)) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
      });
    });
    var pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
    var span = hi - lo || 1;
    var plotW = right - left;
    var barW = plotW / n;

    function X(i) { return left + (i + 0.5) * barW; }
    function Y(p) { return priceTop + (hi - p) / span * (priceBottom - priceTop); }

    ctx.font = '11px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    ctx.lineWidth = 1;
    for (var g = 0; g <= 4; g++) {
      var price = lo + span * g / 4;
      var y = Y(price);
      ctx.strokeStyle = GRID;
      ctx.beginPath();
      ctx.moveTo(left, y);
      ctx.lineTo(right, y);
      ctx.stroke();
      ctx.fillStyle = AXIS;
      ctx.textAlign = 'left';
      ctx.fillText(price.toFixed(2), right + 6, y + 3.5);
    }

    // 分隔条：一条细线 + 中间的小把手（右侧面板可上下拖动改副图高度）
    var dividerY = volTop - 6;
    ctx.strokeStyle = 'rgba(36,31,22,0.16)';
    ctx.beginPath();
    ctx.moveTo(left, dividerY);
    ctx.lineTo(right, dividerY);
    ctx.stroke();
    if (d === state.market.detail) {
      var gx = (left + right) / 2;
      var gw = 34, gh = 9;
      ctx.fillStyle = '#F4EDDA';
      ctx.strokeStyle = 'rgba(36,31,22,0.22)';
      ctx.beginPath();
      ctx.moveTo(gx - gw / 2 + 4, dividerY - gh / 2);
      ctx.arcTo(gx + gw / 2, dividerY - gh / 2, gx + gw / 2, dividerY + gh / 2, 4);
      ctx.arcTo(gx + gw / 2, dividerY + gh / 2, gx - gw / 2, dividerY + gh / 2, 4);
      ctx.arcTo(gx - gw / 2, dividerY + gh / 2, gx - gw / 2, dividerY - gh / 2, 4);
      ctx.arcTo(gx - gw / 2, dividerY - gh / 2, gx + gw / 2, dividerY - gh / 2, 4);
      ctx.closePath();
      ctx.fill();
      ctx.stroke();
      ctx.strokeStyle = 'rgba(36,31,22,0.32)';
      ctx.beginPath();
      ctx.moveTo(gx - 7, dividerY - 1.5);
      ctx.lineTo(gx + 7, dividerY - 1.5);
      ctx.moveTo(gx - 7, dividerY + 1.5);
      ctx.lineTo(gx + 7, dividerY + 1.5);
      ctx.stroke();
    }
    ctx.strokeStyle = GRID;
    ctx.beginPath();
    ctx.moveTo(left, volTop - 6);
    ctx.lineTo(right, volTop - 6);
    ctx.stroke();

    var cw = Math.max(1, Math.min(9, barW * 0.62));
    view.forEach(function (b, i) {
      var up = b.c >= b.o;
      var col = up ? UP : DOWN;
      var x = X(i);
      ctx.strokeStyle = col;
      ctx.beginPath();
      ctx.moveTo(x, Y(b.h));
      ctx.lineTo(x, Y(b.l));
      ctx.stroke();
      var y1 = Y(Math.max(b.o, b.c));
      var y2 = Y(Math.min(b.o, b.c));
      if (y2 - y1 < 1) y2 = y1 + 1;
      ctx.fillStyle = col;
      ctx.fillRect(x - cw / 2, y1, cw, y2 - y1);
    });

    if (isMacd && macdAll) {
      // 下方指标区：MACD 柱 + DIF / DEA（配色和「模拟练习」页一致）
      var difV = macdAll.dif.slice(start, end);
      var deaV = macdAll.dea.slice(start, end);
      var histV = macdAll.hist.slice(start, end);
      var mMax = 0;
      for (var mi = 0; mi < n; mi++) {
        if (isNum(difV[mi])) mMax = Math.max(mMax, Math.abs(difV[mi]));
        if (isNum(deaV[mi])) mMax = Math.max(mMax, Math.abs(deaV[mi]));
        if (isNum(histV[mi])) mMax = Math.max(mMax, Math.abs(histV[mi]));
      }
      if (!(mMax > 0)) mMax = 1;
      var mHi = mMax * 1.12;
      var mSpan = volBottom - volTop;
      var YM = function (v) { return volBottom - (v + mHi) / (2 * mHi) * mSpan; };
      var zero = YM(0);
      ctx.strokeStyle = '#C9BFA6';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(left, zero);
      ctx.lineTo(right, zero);
      ctx.stroke();
      ctx.setLineDash([]);

      for (var hi2 = 0; hi2 < n; hi2++) {
        var hv = histV[hi2];
        if (!isNum(hv)) continue;
        var hx = X(hi2);
        var y0 = YM(0);
        var yh = YM(hv);
        ctx.fillStyle = hv >= 0 ? 'rgba(126,19,25,0.55)' : 'rgba(48,92,56,0.55)';
        ctx.fillRect(hx - cw / 2, Math.min(y0, yh), Math.max(1, cw), Math.abs(yh - y0));
      }

      [['#B5651D', difV], ['#2F6F8F', deaV]].forEach(function (pair) {
        var vals = pair[1];
        ctx.strokeStyle = pair[0];
        ctx.lineWidth = 1;
        ctx.beginPath();
        var started = false;
        for (var vi = 0; vi < n; vi++) {
          if (!isNum(vals[vi])) continue;
          var vx = X(vi);
          var vy = YM(vals[vi]);
          if (!started) { ctx.moveTo(vx, vy); started = true; }
          else ctx.lineTo(vx, vy);
        }
        if (started) ctx.stroke();
      });

      ctx.fillStyle = AXIS;
      ctx.font = '10px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('MACD(12,26,9)', left + 2, volTop - 2);
    } else {
      var vmax = 1;
      view.forEach(function (b) { if (isNum(b.v)) vmax = Math.max(vmax, b.v); });
      view.forEach(function (b, i) {
        if (!isNum(b.v)) return;
        var x = X(i);
        var up = b.c >= b.o;
        var vh = (b.v / vmax) * (volBottom - volTop);
        ctx.fillStyle = up ? 'rgba(173,53,53,0.55)' : 'rgba(47,122,79,0.55)';
        ctx.fillRect(x - cw / 2, volBottom - vh, cw, vh);
      });
    }

    maSpecs.forEach(function (k) {
      var vals = maAll[k];
      ctx.strokeStyle = MA_COLORS[k];
      ctx.lineWidth = 1;
      ctx.beginPath();
      var started = false;
      for (var i = 0; i < vals.length; i++) {
        if (!isNum(vals[i])) continue;
        var x = X(i), y = Y(vals[i]);
        if (!started) { ctx.moveTo(x, y); started = true; }
        else ctx.lineTo(x, y);
      }
      if (started) ctx.stroke();
    });

    // 窄屏少画几个日期刻度，避免「10-03 10:30」互相压住
    var steps = Math.min(W < 560 ? 2 : 5, n - 1);
    ctx.fillStyle = AXIS;
    ctx.font = '10.5px -apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei",sans-serif';
    for (var s = 0; s <= steps; s++) {
      var idx = Math.round((n - 1) * s / Math.max(1, steps));
      var label = fmtBarTime(view[idx].t, d.period);
      var tx = X(idx);
      ctx.textAlign = s === 0 ? 'left' : (s === steps ? 'right' : 'center');
      ctx.fillText(label, tx, H - 5);
    }

    d.geom = { left: left, right: right, top: priceTop, bottom: priceBottom, volTop: volTop, volBottom: volBottom, dividerY: volTop - 6, subH: subH, barW: barW, start: start, end: end, view: view };
    cv.dataset.subh = String(Math.round(subH));
    cv.dataset.divider = String(Math.round(volTop - 6));

    if (d.hover >= 0 && d.hover < n) {
      var i = d.hover;
      var hx = X(i);
      ctx.strokeStyle = 'rgba(36,31,22,0.35)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(hx, priceTop);
      ctx.lineTo(hx, volBottom);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }

  function setState(text, isErr) {
    var el = $("stkDetailChartState");
    if (!el) return;
    el.textContent = text || "";
    el.classList.toggle("is-err", !!isErr);
    el.hidden = !text;
  }

  function syncPeriods() {
    Array.prototype.forEach.call(document.querySelectorAll("#stkDetailPeriods button"), function (b) {
      var p = b.getAttribute("data-period");
      b.hidden = !(p === "5" || p === "15" || p === "30" || p === "60" || p === "d" || p === "w");
      b.classList.toggle("is-on", p === D.period);
    });
  }

  function renderLegend() {
    var host = $("stkDetailLegend");
    var quote = $("stkDetailQuote");
    if (!host) return;
    if (!D.bars.length) {
      host.innerHTML = "";
      if (quote) { quote.hidden = true; quote.innerHTML = ""; }
      return;
    }
    var last = D.bars[D.bars.length - 1];
    var prev = D.bars.length > 1 ? D.bars[D.bars.length - 2] : last;
    var chg = prev.c ? (last.c / prev.c - 1) * 100 : 0;
    var closes = D.bars.map(function (b) { return b.c; });
    if (quote) {
      quote.innerHTML = '<span class="' + (chg >= 0 ? "is-up" : "is-down") + '">收 <b>' +
        chartPrice(last.c) + "</b> " + (chg >= 0 ? "+" : "") + chg.toFixed(2) + "%</span>";
      quote.hidden = false;
    }
    var html = "";
    [5, 10, 250].forEach(function (k) {
      var v = detailMa(closes, k);
      html += '<span class="ma" style="color:' + (k === 5 ? MA5_COLOR : (k === 10 ? "#3565d6" : "#8a94a6")) +
        '">MA' + k + " <b>" + (isNum(v) ? v.toFixed(2) : "—") + "</b></span>";
    });
    host.innerHTML = html;
  }

  function drawDetail() {
    var cv = $("stkDetailChart");
    if (!cv) return;
    cv.dataset.indicator = "macd";
    if (!D.bars.length) return;
    drawBarsChart(cv, D);
  }

  function fetchJson(url) {
    return fetch(url, { cache: "no-store" }).then(function (r) {
      if (!r || r.ok === false) throw new Error("行情请求失败");
      return r.json();
    });
  }

  function validBar(b) {
    return b && isNum(b.t) && isNum(b.o) && isNum(b.c) && isNum(b.h) && isNum(b.l);
  }

  function fetchStockBars(sym, period) {
    var code = klineCode(sym);
    if (period === "5" || period === "15" || period === "30" || period === "60") {
      var pkey = "m" + period;
      return fetchJson("https://ifzq.gtimg.cn/appstock/app/kline/mkline?param=" + code + "," + pkey + ",,320")
        .then(function (j) {
          var d = j && j.data ? j.data[code] : null;
          var rows = d && d[pkey] ? d[pkey] : [];
          return rows.map(function (r) {
            var m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(String(r[0] || ""));
            if (!m) return null;
            var t = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
            return { t: t, o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5] || 0 };
          }).filter(validBar).sort(function (a, b) { return a.t - b.t; });
        });
    }
    var p = period === "w" ? "week" : "day";
    return fetchJson("https://web.ifzq.gtimg.cn/appstock/app/kline/kline?param=" + code + "," + p + ",,,640")
      .then(function (j) {
        var d = j && j.data ? j.data[code] : null;
        if (!d) return [];
        var rows = d[p] || d["qfq" + p] || d["hfq" + p] || [];
        return rows.map(function (r) {
          if (!Array.isArray(r) || r.length < 6) return null;
          var t = Date.parse(String(r[0] || "") + "T00:00:00+08:00");
          return { t: t, o: +r[1], c: +r[2], h: +r[3], l: +r[4], v: +r[5] || 0 };
        }).filter(validBar).sort(function (a, b) { return a.t - b.t; });
      });
  }

  function loadChart(period) {
    var modal = $("stkDetailModal");
    var my = ++D.token;
    D.period = period;
    D.hover = -1;
    D.panEnd = 0;
    var legend = $("stkDetailLegend");
    var quote = $("stkDetailQuote");
    if (legend) legend.innerHTML = "";
    if (quote) { quote.hidden = true; quote.innerHTML = ""; }
    setState("加载中…");
    syncPeriods();
    return fetchStockBars(D.sym, period).then(function (bars) {
      if (my !== D.token || !modal || modal.hidden) return;
      if (!bars.length) throw new Error("没有取到 K 线数据");
      D.bars = bars;
      D.geom = null;
      D.panEnd = bars.length;
      setState("");
      renderLegend();
      drawDetail();
    }).catch(function (e) {
      if (my !== D.token) return;
      D.bars = [];
      if (legend) legend.innerHTML = "";
      if (quote) { quote.hidden = true; quote.innerHTML = ""; }
      setState("走势图加载失败：" + ((e && e.message) || "请稍后重试"), true);
    });
  }

  function navRows() {
    return Array.prototype.slice.call(document.querySelectorAll(".community-watch__row"))
      .map(function (row) {
        var nameEl = row.querySelector(".community-watch__name");
        return {
          sym: row.getAttribute("data-sym") || "",
          name: nameEl ? nameEl.textContent : ""
        };
      }).filter(function (r) { return r.sym; });
  }

  function updateNav() {
    var rows = navRows();
    var idx = -1;
    for (var i = 0; i < rows.length; i++) if (rows[i].sym === D.sym) { idx = i; break; }
    var prev = $("stkDetailPrev");
    var next = $("stkDetailNext");
    if (prev) prev.disabled = idx <= 0;
    if (next) next.disabled = idx < 0 || idx >= rows.length - 1;
  }

  function notify() {
    if (onChange) onChange(D.sym || "");
  }

  function showStock(sym, name, period) {
    var modal = $("stkDetailModal");
    if (!sym || !modal) return;
    D.sym = sym;
    D.name = name || sym;
    D.code = codeText(sym);
    D.period = ["5", "15", "30", "60", "w"].indexOf(period) >= 0 ? period : "d";
    D.bars = [];
    D.hover = -1;
    D.geom = null;
    D.panEnd = 0;
    D.token += 1;
    var title = $("stkDetailTitle");
    if (title) title.textContent = D.name + "  " + D.code;
    var cv = $("stkDetailChart");
    if (cv) {
      var ctx = cv.getContext("2d");
      if (ctx) ctx.clearRect(0, 0, cv.width, cv.height);
    }
    modal.hidden = false;
    syncPeriods();
    updateNav();
    notify();
    loadChart(D.period);
  }

  function open(sym, name, cb) {
    onChange = cb || onChange;
    showStock(sym, name, "d");
  }

  function close() {
    var modal = $("stkDetailModal");
    if (!modal || modal.hidden) return;
    modal.hidden = true;
    D.token += 1;
    D.sym = "";
    D.bars = [];
    D.hover = -1;
    D.geom = null;
    D.panEnd = 0;
    notify();
  }

  function navigate(delta) {
    var rows = navRows();
    var idx = -1;
    for (var i = 0; i < rows.length; i++) if (rows[i].sym === D.sym) { idx = i; break; }
    var target = idx >= 0 ? rows[idx + delta] : null;
    if (target) showStock(target.sym, target.name, D.period);
  }

  function bind() {
    var modal = $("stkDetailModal");
    if (!modal) return;
    var closeBtn = $("stkDetailClose");
    if (closeBtn) closeBtn.addEventListener("click", close);
    modal.addEventListener("click", function (e) { if (e.target === modal) close(); });
    Array.prototype.forEach.call(document.querySelectorAll("#stkDetailPeriods button"), function (b) {
      b.addEventListener("click", function () {
        var p = b.getAttribute("data-period");
        if (!p || p === D.period || !D.sym) return;
        loadChart(p);
      });
    });
    var prev = $("stkDetailPrev");
    var next = $("stkDetailNext");
    if (prev) prev.addEventListener("click", function () { navigate(-1); });
    if (next) next.addEventListener("click", function () { navigate(1); });
    var cv = $("stkDetailChart");
    if (!cv) return;
    cv.addEventListener("pointerdown", function (e) {
      if (!D.bars.length || (e.button != null && e.button !== 0)) return;
      drag = { x: e.clientX, end: D.panEnd || D.bars.length };
      cv.classList.add("is-dragging");
      try { cv.setPointerCapture(e.pointerId); } catch (err) {}
      e.preventDefault();
    });
    cv.addEventListener("pointermove", function (e) {
      if (!drag) return;
      var g = D.geom;
      if (!g || !g.barW) return;
      var maxBars = detailMaxBars(D.period);
      var total = D.bars.length;
      var end = drag.end - Math.round((e.clientX - drag.x) / g.barW);
      D.panEnd = Math.max(Math.min(total, maxBars), Math.min(total, end));
      D.hover = -1;
      drawDetail();
      e.preventDefault();
    });
    function endDrag(e) {
      if (!drag) return;
      drag = null;
      cv.classList.remove("is-dragging");
      try { cv.releasePointerCapture(e.pointerId); } catch (err) {}
    }
    cv.addEventListener("pointerup", endDrag);
    cv.addEventListener("pointercancel", endDrag);
    cv.addEventListener("mousemove", function (e) {
      if (drag) return;
      var g = D.geom;
      if (!g) return;
      var rect = cv.getBoundingClientRect();
      var x = e.clientX - rect.left;
      var i = Math.floor((x - g.left) / g.barW);
      if (i < 0 || i >= g.view.length) {
        if (D.hover !== -1) { D.hover = -1; drawDetail(); }
        return;
      }
      if (D.hover !== i) { D.hover = i; drawDetail(); }
    });
    cv.addEventListener("mouseleave", function () {
      if (D.hover !== -1) { D.hover = -1; drawDetail(); }
    });
    window.addEventListener("resize", function () {
      if (!modal.hidden) drawDetail();
    });
    document.addEventListener("keydown", function (e) {
      if (modal.hidden) return;
      if (e.key === "Escape") close();
      else if (e.key === "ArrowLeft") { e.preventDefault(); navigate(-1); }
      else if (e.key === "ArrowRight") { e.preventDefault(); navigate(1); }
    });
  }

  window.CommunityStockChart = {
    open: open,
    close: close,
    isOpen: function () {
      var modal = $("stkDetailModal");
      return !!(modal && !modal.hidden);
    }
  };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", bind);
  else bind();
})();
