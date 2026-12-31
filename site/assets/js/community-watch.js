/* 缠学社区左侧观察池（全员共享，存云端 qaWatchPool）：
 * 任何已登录成员都能添加股票与备注、编辑备注、删除；所有成员看到同一份列表。
 * 双击股票 → 弹出与「中线临界点」相同的走势图（1小时 / 日线 / 周线 + MA5/10/250 + MACD）；
 * 右键 → 查看走势 / 查看讨论 / 编辑备注 / 删除。 */
(function () {
  "use strict";

  var C = window.AccountCommon;
  var Q = window.QaCommon;
  var $ = function (id) { return document.getElementById(id); };
  if (!C || !Q) return;

  var S = {
    items: [],
    quotes: {},
    chartSym: "",
    quoteSeq: 0,
    loadSeq: 0,
    lastPoolLoadAt: 0,
    catalog: null,
    catalogPromise: null,
    addResults: [],
    addPick: null,
    menuSym: "",
    editSym: "",
    deleteSym: ""
  };
  var POOL_CACHE_KEY = "huideng.qa.watchPool.v1";
  var POOL_TTL_MS = 60000;
  function readPoolCache() {
    try {
      var v = JSON.parse(sessionStorage.getItem(POOL_CACHE_KEY) || "null");
      if (!v || !Array.isArray(v.items) || !v.at || Date.now() - v.at > POOL_TTL_MS) return null;
      return v;
    } catch (e) { return null; }
  }
  function writePoolCache() {
    try {
      sessionStorage.setItem(POOL_CACHE_KEY, JSON.stringify({ at: Date.now(), items: S.items }));
    } catch (e) {}
  }

  function isStockSym(sym) {
    return /^(SH|SZ|BJ)\d{6}$/.test(sym) || /^HK\d{5}$/.test(sym) ||
      /^US\.[A-Z0-9]+\.[A-Z0-9]+$/.test(sym);
  }

  function codeText(sym) {
    return /^US\./.test(sym) ? String(sym).slice(3) : String(sym).slice(2);
  }

  function quoteCode(sym) {
    if (/^US\./.test(sym)) return "us" + String(sym).split(".")[1].toUpperCase();
    return String(sym).toLowerCase();
  }

  function klineCode(sym) {
    if (/^US\./.test(sym)) return "us" + String(sym).slice(3);
    return String(sym).toLowerCase();
  }

  function findItem(sym) {
    for (var i = 0; i < S.items.length; i += 1) {
      if (S.items[i].sym === sym) return S.items[i];
    }
    return null;
  }

  function displayName(sym) {
    var item = findItem(sym);
    return item && item.name ? String(item.name) : codeText(sym);
  }

  function poolHasSym(sym) {
    return !!findItem(sym);
  }

  function fmtPrice(p) {
    if (!Number.isFinite(p)) return "--";
    return p.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function fmtPct(p) {
    if (!Number.isFinite(p)) return "--";
    return (p > 0 ? "+" : "") + p.toFixed(2) + "%";
  }

  function renderList() {
    var listEl = $("communityWatchList");
    if (!listEl) return;
    listEl.innerHTML = "";
    var countEl = $("communityWatchCount");
    var emptyEl = $("communityWatchEmpty");
    var hintEl = $("communityWatchHint");
    if (countEl) countEl.textContent = S.items.length ? S.items.length + " 只" : "";
    if (!S.items.length) {
      if (emptyEl) emptyEl.hidden = false;
      if (hintEl) hintEl.hidden = true;
      return;
    }
    if (emptyEl) emptyEl.hidden = true;
    if (hintEl) hintEl.hidden = false;
    S.items.forEach(function (item) {
      var sym = item.sym;
      var name = item.name || codeText(sym);
      var note = String(item.note || "").trim();
      var code = codeText(sym);
      var q = S.quotes[sym] || {};
      var row = document.createElement("button");
      row.type = "button";
      row.className = "community-watch__row" + (sym === S.chartSym ? " is-on" : "");
      row.setAttribute("data-sym", sym);
      if (note) row.title = note;
      else row.removeAttribute("title");
      row.setAttribute("aria-label", name + " " + code + (note ? "，备注 " + note : "") + "，双击查看走势，右键更多操作");

      var top = document.createElement("span");
      top.className = "community-watch__rowtop";
      var titleWrap = document.createElement("span");
      titleWrap.className = "community-watch__titlewrap";
      var nameEl = document.createElement("b");
      nameEl.className = "community-watch__name";
      nameEl.textContent = name;
      titleWrap.appendChild(nameEl);
      if (note) {
        var noteEl = document.createElement("span");
        noteEl.className = "community-watch__note";
        noteEl.textContent = note;
        titleWrap.appendChild(noteEl);
      }
      var pctEl = document.createElement("span");
      pctEl.className = "community-watch__pct" +
        (Number.isFinite(q.pct) && q.pct > 0 ? " is-up" : Number.isFinite(q.pct) && q.pct < 0 ? " is-down" : "");
      pctEl.textContent = fmtPct(q.pct);
      top.appendChild(titleWrap);
      top.appendChild(pctEl);

      var bottom = document.createElement("span");
      bottom.className = "community-watch__rowbottom";
      var codeEl = document.createElement("span");
      codeEl.className = "community-watch__code";
      codeEl.textContent = code;
      var priceEl = document.createElement("span");
      priceEl.className = "community-watch__price";
      priceEl.textContent = fmtPrice(q.price);
      bottom.appendChild(codeEl);
      bottom.appendChild(priceEl);

      row.appendChild(top);
      row.appendChild(bottom);
      listEl.appendChild(row);
    });
  }

  function loadQuotes() {
    var syms = S.items.map(function (item) { return item.sym; }).filter(isStockSym);
    if (!syms.length) return;
    var map = {};
    var codes = [];
    syms.forEach(function (sym) {
      var q = quoteCode(sym);
      map[q] = sym;
      codes.push(q);
    });
    var seq = ++S.quoteSeq;
    fetch("https://qt.gtimg.cn/q=" + codes.join(","), { cache: "no-store" })
      .then(function (r) { return r.arrayBuffer(); })
      .then(function (buf) {
        if (seq !== S.quoteSeq) return;
        var text = "";
        try { text = new TextDecoder("gbk").decode(buf); } catch (e) { text = ""; }
        String(text || "").split(";").forEach(function (seg) {
          var m = /v_([a-z]{2})([A-Za-z0-9.]+)="([^"]*)"/.exec(seg);
          if (!m) return;
          var sym = map[m[1] + m[2]];
          if (!sym) return;
          var f = String(m[3] || "").split("~");
          if (f.length < 33) return;
          var price = parseFloat(f[3]);
          var pct = parseFloat(f[32]);
          S.quotes[sym] = {
            price: Number.isFinite(price) ? price : null,
            pct: Number.isFinite(pct) ? pct : null
          };
        });
        renderList();
        }).catch(function () {});
  }

  /** 从云端读取所有学员共享的观察池（含备注）。 */
  function loadWatchPool(showError) {
    if (!C.readLS(C.TOKEN_KEY)) {
      S.items = [];
      S.quotes = {};
      renderList();
      return Promise.resolve();
    }
    var seq = ++S.loadSeq;
    return C.api("qaWatchList").then(function (j) {
      if (seq !== S.loadSeq) return;
      S.lastPoolLoadAt = Date.now();
      var out = [];
      var seen = {};
      ((j && Array.isArray(j.items)) ? j.items : []).forEach(function (raw) {
        if (!raw) return;
        var sym = String(raw.sym || raw.id || "").trim().toUpperCase();
        if (!isStockSym(sym) || seen[sym]) return;
        seen[sym] = true;
        out.push({
          id: String(raw.id || sym),
          sym: sym,
          name: String(raw.name || "").replace(/\s+/g, " ").trim() || codeText(sym),
          note: String(raw.note || "").trim(),
          createdBy: String(raw.createdBy || ""),
          createdByName: String(raw.createdByName || ""),
          createdAt: Number(raw.createdAt) || 0,
          updatedAt: Number(raw.updatedAt) || 0
        });
      });
      S.items = out;
      writePoolCache();
      if (S.chartSym && !findItem(S.chartSym)) closeChart();
      renderList();
      loadQuotes();
    }).catch(function (e) {
      if (showError) C.toast("观察池加载失败：" + C.msgOf(e && e.code));
    });
  }

  function stockSymFromCode(code) {
    code = String(code || "");
    if (!/^\d{6}$/.test(code)) return "";
    var first = code.charAt(0);
    var pre = first === "6" || first === "9" ? "SH" : first === "4" || first === "8" ? "BJ" : "SZ";
    return pre + code;
  }

  function normSearchText(text) {
    return String(text || "")
      .replace(/[\uFF01-\uFF5E]/g, function (ch) {
        return String.fromCharCode(ch.charCodeAt(0) - 0xFEE0);
      })
      .replace(/[\s$＄]+/g, "")
      .toUpperCase();
  }

  function loadStockCatalog() {
    if (S.catalog) return Promise.resolve(S.catalog);
    if (S.catalogPromise) return S.catalogPromise;
    S.catalogPromise = fetch((C.CFG.rel || "") + "assets/data/stock-initials.json", { cache: "force-cache" })
      .then(function (r) {
        if (!r || r.ok === false) throw new Error("stock_catalog_failed");
        return r.json();
      }).then(function (j) {
        var out = [];
        ((j && Array.isArray(j.stocks) ? j.stocks : [])).forEach(function (row) {
          if (!Array.isArray(row) || row.length < 2) return;
          var code = String(row[0] || "").trim();
          var name = String(row[1] || "").replace(/\s+/g, "").trim();
          if (!/^\d{6}$/.test(code) || !name) return;
          out.push({ code: code, name: name, py: String(row[2] || "").toUpperCase() });
        });
        S.catalog = out;
        S.catalogPromise = null;
        return out;
      }).catch(function (e) {
        S.catalogPromise = null;
        throw e;
      });
    return S.catalogPromise;
  }

  /** 本地 A 股目录检索：6 位代码（可带 SH/SZ/BJ）、汉字名称、拼音首字母都能查。 */
  function searchStockCatalog(raw) {
    var q = normSearchText(raw);
    if (!q || !S.catalog) return [];
    var codeMatch = /^(SH|SZ|BJ)?(\d{1,6})$/.exec(q);
    var codeQuery = codeMatch ? codeMatch[2] : "";
    var pyQuery = /^[A-Z]+$/.test(q) ? q : "";
    var scored = [];
    S.catalog.forEach(function (row) {
      var name = normSearchText(row.name);
      var score = 0;
      if (codeQuery) {
        if (row.code === codeQuery) score = Math.max(score, 2000);
        else if (row.code.indexOf(codeQuery) === 0) score = Math.max(score, 1000);
        else if (row.code.indexOf(codeQuery) > 0) score = Math.max(score, 400);
      }
      if (name === q) score = Math.max(score, 1800);
      else if (q.length >= 1 && name.indexOf(q) === 0) score = Math.max(score, 1200);
      else if (q.length >= 2 && name.indexOf(q) > 0) score = Math.max(score, 700);
      if (pyQuery && pyQuery.length >= 2) {
        if (row.py === pyQuery) score = Math.max(score, 1500);
        else if (row.py.indexOf(pyQuery) === 0) score = Math.max(score, 900);
        else if (row.py.indexOf(pyQuery) > 0) score = Math.max(score, 350);
      }
      if (score > 0) scored.push({ row: row, score: score });
    });
    scored.sort(function (a, b) {
      return b.score - a.score || a.row.code.localeCompare(b.row.code);
    });
    return scored.slice(0, 20).map(function (x) { return x.row; });
  }

  function setAddMsg(text) {
    var el = $("communityWatchAddMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function syncAddPickUi() {
    var pick = S.addPick;
    var box = $("communityWatchAddPick");
    var pickName = $("communityWatchAddPickName");
    var pickCode = $("communityWatchAddPickCode");
    var okBtn = $("communityWatchAddOk");
    if (box) box.hidden = !pick;
    if (pickName) pickName.textContent = pick ? pick.name : "";
    if (pickCode) pickCode.textContent = pick ? pick.code : "";
    if (okBtn) okBtn.disabled = !pick;
  }

  function selectAddPick(row, focusNote) {
    if (!row) {
      S.addPick = null;
      syncAddPickUi();
      renderAddResults();
      return;
    }
    var sym = stockSymFromCode(row.code);
    if (poolHasSym(sym)) {
      S.addPick = null;
      setAddMsg(row.name + " 已在观察池里");
      syncAddPickUi();
      renderAddResults();
      return;
    }
    S.addPick = row;
    setAddMsg("");
    syncAddPickUi();
    renderAddResults();
    if (focusNote) {
      window.setTimeout(function () {
        var noteInput = $("communityWatchAddNote");
        if (noteInput) { try { noteInput.focus(); } catch (e) {} }
      }, 20);
    }
  }

  function exactCatalogResult(list, q) {
    var normalized = normSearchText(q);
    for (var i = 0; i < list.length; i += 1) {
      var row = list[i];
      if (
        normalized === row.code ||
        normalized === normSearchText(row.name) ||
        normalized.replace(/^(SH|SZ|BJ)/, "") === row.code
      ) {
        return row;
      }
    }
    return null;
  }

  function renderAddResults() {
    var box = $("communityWatchAddResults");
    if (!box) return;
    box.innerHTML = "";
    if (!S.addResults.length) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    S.addResults.forEach(function (row) {
      var sym = stockSymFromCode(row.code);
      var added = poolHasSym(sym);
      var selected = !!(S.addPick && S.addPick.code === row.code);
      var btn = document.createElement("button");
      btn.type = "button";
      btn.className = "community-watch-add__item" + (added ? " is-added" : selected ? " is-selected" : "");
      btn.setAttribute("data-code", row.code);
      btn.setAttribute("role", "option");
      btn.setAttribute("aria-selected", selected ? "true" : "false");
      if (added) {
        btn.disabled = true;
        btn.setAttribute("aria-disabled", "true");
      }
      var name = document.createElement("span");
      name.className = "community-watch-add__name";
      name.textContent = row.name;
      var code = document.createElement("span");
      code.className = "community-watch-add__code";
      code.textContent = added ? row.code + " · 已添加" : row.code;
      btn.appendChild(name);
      btn.appendChild(code);
      box.appendChild(btn);
    });
  }

  function runAddSearch() {
    var input = $("communityWatchAddInput");
    if (!input) return;
    var q = input.value.trim();
    if (!q) {
      S.addResults = [];
      S.addPick = null;
      syncAddPickUi();
      renderAddResults();
      setAddMsg("");
      return;
    }
    loadStockCatalog().then(function () {
      if (!input || input.value.trim() !== q) return;
      S.addResults = searchStockCatalog(q);
      renderAddResults();
      if (!S.addResults.length) {
        S.addPick = null;
        syncAddPickUi();
        setAddMsg("没有找到匹配的 A 股，请检查名称或代码");
        return;
      }
      var candidate = exactCatalogResult(S.addResults, q) || (S.addResults.length === 1 ? S.addResults[0] : null);
      if (candidate) {
        selectAddPick(candidate, false);
        return;
      }
      if (S.addPick && !S.addResults.some(function (r) { return r.code === S.addPick.code; })) {
        selectAddPick(null);
      } else {
        syncAddPickUi();
      }
      setAddMsg("请点击列表中的股票，填写备注后再添加");
    }).catch(function () {
      if (!input || input.value.trim() !== q) return;
      S.addResults = [];
      S.addPick = null;
      syncAddPickUi();
      renderAddResults();
      setAddMsg("A 股列表加载失败，请稍后再试");
    });
  }

  function closeAddDialog() {
    var dialog = $("communityWatchAddDialog");
    if (!dialog) return;
    if (dialog.open && dialog.close) dialog.close();
    else dialog.removeAttribute("open");
  }

  function addCatalogStock(row) {
    if (!row) return;
    var sym = stockSymFromCode(row.code);
    if (!sym) return;
    if (poolHasSym(sym)) {
      setAddMsg(row.name + " 已在观察池里");
      return;
    }
    var noteInput = $("communityWatchAddNote");
    var note = noteInput ? String(noteInput.value || "").trim().slice(0, 40) : "";
    var okBtn = $("communityWatchAddOk");
    if (okBtn) okBtn.disabled = true;
    C.api("qaWatchAdd", { sym: sym, name: row.name, note: note }).then(function (j) {
      if (!j || !j.created) {
        setAddMsg(row.name + " 已在观察池里");
        S.addPick = null;
        syncAddPickUi();
        renderAddResults();
        loadWatchPool(false);
        return;
      }
      closeAddDialog();
      C.toast("已添加到共享观察池：" + row.name);
      return loadWatchPool(false);
    }).catch(function (e) {
      setAddMsg("添加失败：" + C.msgOf(e && e.code));
      if (okBtn) okBtn.disabled = !S.addPick;
    });
  }

  function submitAddDialog() {
    var input = $("communityWatchAddInput");
    if (!input) return;
    var q = input.value.trim();
    if (S.addPick) {
      addCatalogStock(S.addPick);
      return;
    }
    if (!q) {
      setAddMsg("请输入股票名称或代码");
      input.focus();
      return;
    }
    loadStockCatalog().then(function () {
      if (!input || input.value.trim() !== q) return;
      var list = searchStockCatalog(q);
      S.addResults = list;
      renderAddResults();
      if (!list.length) {
        S.addPick = null;
        syncAddPickUi();
        setAddMsg("没有找到匹配的 A 股，请检查名称或代码");
        return;
      }
      var candidate = exactCatalogResult(list, q) || (list.length === 1 ? list[0] : null);
      if (candidate) {
        selectAddPick(candidate, true);
      } else {
        setAddMsg("请点击列表中的股票，填写备注后再添加");
      }
    }).catch(function () {
      setAddMsg("A 股列表加载失败，请稍后再试");
    });
  }

  function openAddDialog() {
    var dialog = $("communityWatchAddDialog");
    var input = $("communityWatchAddInput");
    if (!dialog || !input) return;
    if (dialog.open) return;
    try { dialog.showModal(); } catch (e) { dialog.setAttribute("open", ""); }
    input.value = "";
    S.addResults = [];
    S.addPick = null;
    var noteInput = $("communityWatchAddNote");
    if (noteInput) noteInput.value = "";
    syncAddPickUi();
    renderAddResults();
    setAddMsg("");
    window.setTimeout(function () { try { input.focus(); } catch (e) {} }, 30);
    loadStockCatalog().catch(function () {
      setAddMsg("A 股列表加载失败，请稍后再试");
    });
  }

  function closeWatchMenu() {
    var menu = $("communityWatchMenu");
    if (menu) menu.hidden = true;
    S.menuSym = "";
  }

  function openWatchMenu(sym, x, y) {
    var item = findItem(sym);
    var menu = $("communityWatchMenu");
    if (!item || !menu) return;
    S.menuSym = sym;
    var head = $("communityWatchMenuHead");
    if (head) head.textContent = item.name + " · " + codeText(sym);
    menu.hidden = false;
    var mw = menu.offsetWidth || 170;
    var mh = menu.offsetHeight || 180;
    var left = Math.max(8, Math.min(x, window.innerWidth - mw - 8));
    var top = Math.max(8, Math.min(y, window.innerHeight - mh - 8));
    menu.style.left = left + "px";
    menu.style.top = top + "px";
    try {
      var first = menu.querySelector(".community-watch-menu__item");
      if (first) first.focus();
    } catch (e) {}
  }

  function setEditMsg(text) {
    var el = $("communityWatchEditMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function closeEditDialog() {
    var dialog = $("communityWatchEditDialog");
    if (dialog && dialog.open && dialog.close) dialog.close();
    else if (dialog) dialog.removeAttribute("open");
    S.editSym = "";
  }

  function openEditNote(sym) {
    var item = findItem(sym);
    var dialog = $("communityWatchEditDialog");
    var note = $("communityWatchEditNote");
    if (!item || !dialog || !note) return;
    S.editSym = sym;
    var nameEl = $("communityWatchEditName");
    var codeEl = $("communityWatchEditCode");
    if (nameEl) nameEl.textContent = item.name;
    if (codeEl) codeEl.textContent = codeText(sym);
    note.value = item.note || "";
    setEditMsg("");
    try { dialog.showModal(); } catch (e) { dialog.setAttribute("open", ""); }
    window.setTimeout(function () {
      try { note.focus(); } catch (e) {}
    }, 30);
  }

  function submitEditNote() {
    var sym = S.editSym;
    var noteInput = $("communityWatchEditNote");
    if (!sym || !noteInput) return;
    var note = String(noteInput.value || "").trim().slice(0, 40);
    var btn = $("communityWatchEditOk");
    if (btn) btn.disabled = true;
    C.api("qaWatchUpdate", { sym: sym, note: note }).then(function (j) {
      var item = findItem(sym);
      if (item && j && j.item) {
        item.note = String(j.item.note || "");
        item.updatedAt = Number(j.item.updatedAt) || Date.now();
      }
      closeEditDialog();
      renderList();
      C.toast("备注已保存");
    }).catch(function (e) {
      setEditMsg("保存失败：" + C.msgOf(e && e.code));
    }).then(function () {
      if (btn) btn.disabled = false;
    });
  }

  function setDeleteMsg(text) {
    var el = $("communityWatchDeleteMsg");
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  function closeDeleteDialog() {
    var dialog = $("communityWatchDeleteDialog");
    if (dialog && dialog.open && dialog.close) dialog.close();
    else if (dialog) dialog.removeAttribute("open");
    S.deleteSym = "";
  }

  function openDeleteConfirm(sym) {
    var item = findItem(sym);
    var dialog = $("communityWatchDeleteDialog");
    var nameEl = $("communityWatchDeleteName");
    if (!item || !dialog) return;
    S.deleteSym = sym;
    if (nameEl) nameEl.textContent = item.name;
    setDeleteMsg("");
    try { dialog.showModal(); } catch (e) { dialog.setAttribute("open", ""); }
  }

  function submitDeleteStock() {
    var sym = S.deleteSym;
    var item = findItem(sym);
    if (!sym) return;
    var name = item ? item.name : displayName(sym);
    var btn = $("communityWatchDeleteOk");
    if (btn) btn.disabled = true;
    C.api("qaWatchRemove", { sym: sym }).then(function () {
      closeDeleteDialog();
      if (S.chartSym === sym) closeChart();
      S.items = S.items.filter(function (x) { return x.sym !== sym; });
      renderList();
      C.toast("已从共享观察池删除 " + name);
    }).catch(function (e) {
      setDeleteMsg("删除失败：" + C.msgOf(e && e.code));
    }).then(function () {
      if (btn) btn.disabled = false;
    });
  }

  function openChart(sym) {
    var item = findItem(sym);
    if (!item) return;
    if (!window.CommunityStockChart) {
      C.toast("走势图组件加载失败，请刷新页面重试");
      return;
    }
    window.CommunityStockChart.open(sym, item.name, function (activeSym) {
      S.chartSym = activeSym || "";
      renderList();
    });
  }

  function closeChart() {
    if (window.CommunityStockChart && window.CommunityStockChart.isOpen()) {
      window.CommunityStockChart.close();
      return;
    }
    if (S.chartSym) {
      S.chartSym = "";
      renderList();
    }
  }

  function openDiscussion(sym) {
    var item = findItem(sym);
    var name = item ? String(item.name || "").trim() : "";
    if (!name) {
      C.toast("股票信息还没加载出来，请稍后再试");
      return;
    }
    if (typeof window.CommunityOpenStockDiscussion === "function") {
      window.CommunityOpenStockDiscussion(name);
      return;
    }
    window.location.href = Q.tagHref("stock", name);
  }

  function init() {
    var listEl = $("communityWatchList");
    if (!listEl) return;
    var cachedPool = C.readLS(C.TOKEN_KEY) ? readPoolCache() : null;
    if (cachedPool) {
      S.items = cachedPool.items;
      S.lastPoolLoadAt = cachedPool.at;
      renderList();
      loadQuotes();
    } else {
      loadWatchPool(true);
    }

    listEl.addEventListener("dblclick", function (e) {
      var row = e.target && e.target.closest ? e.target.closest(".community-watch__row") : null;
      if (!row) return;
      e.preventDefault();
      openChart(row.getAttribute("data-sym") || "");
    });
    listEl.addEventListener("contextmenu", function (e) {
      var row = e.target && e.target.closest ? e.target.closest(".community-watch__row") : null;
      if (!row) return;
      e.preventDefault();
      openWatchMenu(row.getAttribute("data-sym") || "", e.clientX, e.clientY);
    });
    listEl.addEventListener("keydown", function (e) {
      var row = e.target && e.target.closest ? e.target.closest(".community-watch__row") : null;
      if (!row) return;
      if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
        e.preventDefault();
        var rect = row.getBoundingClientRect();
        openWatchMenu(row.getAttribute("data-sym") || "", rect.right, rect.bottom);
      } else if (e.key === "Enter") {
        e.preventDefault();
        openChart(row.getAttribute("data-sym") || "");
      }
    });

    var addBtn = $("communityWatchAdd");
    if (addBtn) addBtn.addEventListener("click", openAddDialog);
    var addForm = $("communityWatchAddForm");
    if (addForm) {
      addForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitAddDialog();
      });
    }
    var addCancel = $("communityWatchAddCancel");
    if (addCancel) addCancel.addEventListener("click", closeAddDialog);
    var addInput = $("communityWatchAddInput");
    var addInputTimer = 0;
    if (addInput) {
      addInput.addEventListener("input", function () {
        if (addInputTimer) window.clearTimeout(addInputTimer);
        addInputTimer = window.setTimeout(function () {
          addInputTimer = 0;
          runAddSearch();
        }, 140);
      });
    }
    var addResults = $("communityWatchAddResults");
    if (addResults) {
      addResults.addEventListener("click", function (e) {
        var btn = e.target && e.target.closest ? e.target.closest(".community-watch-add__item") : null;
        if (!btn || btn.disabled) return;
        var code = btn.getAttribute("data-code") || "";
        var row = null;
        for (var i = 0; i < S.addResults.length; i += 1) {
          if (S.addResults[i].code === code) { row = S.addResults[i]; break; }
        }
        if (!row) return;
        selectAddPick(row, true);
      });
    }
    var addDialog = $("communityWatchAddDialog");
    if (addDialog) {
      addDialog.addEventListener("click", function (e) {
        if (e.target === addDialog) closeAddDialog();
      });
    }

    var editForm = $("communityWatchEditForm");
    if (editForm) {
      editForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitEditNote();
      });
    }
    var editCancel = $("communityWatchEditCancel");
    if (editCancel) editCancel.addEventListener("click", closeEditDialog);
    var editDialog = $("communityWatchEditDialog");
    if (editDialog) {
      editDialog.addEventListener("click", function (e) {
        if (e.target === editDialog) closeEditDialog();
      });
    }
    var deleteForm = $("communityWatchDeleteForm");
    if (deleteForm) {
      deleteForm.addEventListener("submit", function (e) {
        e.preventDefault();
        submitDeleteStock();
      });
    }
    var deleteCancel = $("communityWatchDeleteCancel");
    if (deleteCancel) deleteCancel.addEventListener("click", closeDeleteDialog);
    var deleteDialog = $("communityWatchDeleteDialog");
    if (deleteDialog) {
      deleteDialog.addEventListener("click", function (e) {
        if (e.target === deleteDialog) closeDeleteDialog();
      });
    }

    var menu = $("communityWatchMenu");
    if (menu) {
      menu.addEventListener("click", function (e) {
        var btn = e.target && e.target.closest ? e.target.closest("button[data-watch-act]") : null;
        if (!btn) return;
        var sym = S.menuSym;
        var act = btn.getAttribute("data-watch-act") || "";
        closeWatchMenu();
        if (!sym) return;
        if (act === "chart") openChart(sym);
        else if (act === "discuss") openDiscussion(sym);
        else if (act === "edit") openEditNote(sym);
        else if (act === "delete") openDeleteConfirm(sym);
      });
    }
    document.addEventListener("pointerdown", function (e) {
      var m = $("communityWatchMenu");
      if (m && !m.hidden && !m.contains(e.target)) closeWatchMenu();
    });
    window.addEventListener("scroll", function () {
      var m = $("communityWatchMenu");
      if (m && !m.hidden) closeWatchMenu();
    }, true);
    window.addEventListener("resize", function () {
      var m = $("communityWatchMenu");
      if (m && !m.hidden) closeWatchMenu();
    });

    document.addEventListener("keydown", function (e) {
      if (e.key !== "Escape") return;
      var m = $("communityWatchMenu");
      if (m && !m.hidden) { closeWatchMenu(); return; }
      if (document.querySelector("dialog[open]")) return;
      closeChart();
    });

    function maybeReloadPool() {
      if (document.hidden) return;
      if (Date.now() - S.lastPoolLoadAt < 60000) return;
      loadWatchPool(false);
    }
    window.addEventListener("focus", maybeReloadPool);
    window.addEventListener("pageshow", maybeReloadPool);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) maybeReloadPool();
    });
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init);
  else init();
})();
