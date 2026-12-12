"use strict";
/* ==========================================================================
   検索
   ========================================================================== */
import { qs, ce, escapeHtml, fetchJson, toast, formatLastTs, formatTime, sanitizeSnippet, isImeComposing, makeKeyboardClickable } from "./utils.js";
import { applyNicknamePlaceholderHtml } from "./display-prefs.js";
import { Sidebar } from "./sidebar.js";
import { MainTabs } from "./main-tabs.js";

// "YYYY-MM-DD" → {y, m, d}
function parseYmd(s) {
  const [y, m, d] = s.split("-").map(Number);
  return { y, m, d };
}
const fmtDay = ({ y, m, d }) => `${y}年${m}月${d}日`;
const lastDayOfMonth = (y, m) => new Date(y, m, 0).getDate();

// 検索の期間 from/to ("YYYY-MM-DD"、未指定は空文字) を読みやすい文に直す。
// ちょうど1か月・1年なら「2026年11月」「2026年」とまとめる
export function formatPeriod(from, to) {
  if (!from && !to) return "全期間";
  if (from && !to) return `${fmtDay(parseYmd(from))}以降`;
  if (!from && to) return `${fmtDay(parseYmd(to))}まで`;
  const a = parseYmd(from), b = parseYmd(to);
  if (from === to) return fmtDay(a);
  if (a.y === b.y && a.d === 1) {
    if (a.m === b.m && b.d === lastDayOfMonth(b.y, b.m)) return `${a.y}年${a.m}月`;
    if (a.m === 1 && b.m === 12 && b.d === 31) return `${a.y}年`;
  }
  return `${fmtDay(a)}〜${fmtDay(b)}`;
}

export const Search = {
  PAGE_SIZE: 100,

  // 直近の検索条件。「さらに読み込む」と、ジャンプ先での語ハイライトに使う。
  lastQuery: null,       // 検索文字列そのもの
  lastTerms: [],         // サーバが解析した「含める語」(ハイライト対象)
  _params: null,         // 追加読み込み用に組み立て済みのクエリ
  _nextBefore: null,
  _nextBeforeRowid: null,  // 同じtsのメッセージを取りこぼさないためのカーソルの第2キー
  _loadingMore: false,
  _shown: 0,
  _total: 0,
  // 検索の通し番号。run のたびに進め、応答が届いた時点で変わっていればその応答は捨てる
  // (続けて検索したとき、後から届いた古い検索の結果で新しい結果を上書き・追記しない)
  _seq: 0,

  init() {
    qs("#searchBtn").addEventListener("click", () => this.run());
    qs("#searchInput").addEventListener("keydown", (e) => {
      // 日本語入力の変換を確定する Enter では検索しない
      if (e.key === "Enter" && !isImeComposing(e)) this.run();
    });
    this._initFilter();
  },

  // --- 絞り込み(期間) -------------------------------------------------------
  // 期間の入力は「絞り込み」ボタンの小窓にまとめる。指定中はボタンに期間を出す。
  // 小窓は、検索する・ボタンを押し直す・外を押す・Esc で閉じる
  _initFilter() {
    qs("#searchFilterBtn").addEventListener("click", () => {
      if (this.isFilterOpen()) this.closeFilter({ restoreFocus: true });
      else this.openFilter();
    });
    qs("#searchFilterClear").addEventListener("click", () => {
      qs("#searchFrom").value = "";
      qs("#searchTo").value = "";
      this._onFilterChange();
      qs("#searchFrom").focus();
    });
    qs("#searchFilterApply").addEventListener("click", () => this._applyFilter());
    for (const id of ["#searchFrom", "#searchTo"]) {
      qs(id).addEventListener("change", () => this._onFilterChange());
      qs(id).addEventListener("input", () => this._onFilterChange());
      qs(id).addEventListener("keydown", (e) => {
        if (e.key === "Enter") { e.preventDefault(); this._applyFilter(); }
      });
    }
    // 小窓の外を押したら閉じる(ボタン自体はボタンの処理に任せる)
    document.addEventListener("mousedown", (e) => {
      if (this.isFilterOpen() && !qs("#searchFilterWrap").contains(e.target)) this.closeFilter();
    });
    this._updateFilterBtn();
  },

  isFilterOpen() {
    return !qs("#searchFilterPanel").classList.contains("hidden");
  },

  openFilter() {
    qs("#searchFilterPanel").classList.remove("hidden");
    qs("#searchFilterBtn").setAttribute("aria-expanded", "true");
    qs("#searchFrom").focus();
  },

  // 閉じたら true を返す(開いていなければ何もしない)
  closeFilter({ restoreFocus = false } = {}) {
    if (!this.isFilterOpen()) return false;
    qs("#searchFilterPanel").classList.add("hidden");
    qs("#searchFilterBtn").setAttribute("aria-expanded", "false");
    if (restoreFocus) qs("#searchFilterBtn").focus();
    return true;
  },

  // 開始日が終了日より後なら、その旨の文を返す(問題なければ null)
  _periodError(from, to) {
    return from && to && from > to ? "開始日が終了日より後になっています" : null;
  },

  _onFilterChange() {
    const err = this._periodError(qs("#searchFrom").value, qs("#searchTo").value);
    const errEl = qs("#searchFilterError");
    // 入力し直して直ったら消す(新たな誤りは「この条件で検索」で知らせる)
    if (!err) errEl.classList.add("hidden");
    this._updateFilterBtn();
  },

  _updateFilterBtn() {
    const from = qs("#searchFrom").value, to = qs("#searchTo").value;
    const btn = qs("#searchFilterBtn");
    const active = !!(from || to);
    btn.classList.toggle("active", active);
    btn.textContent = active ? `絞り込み: ${formatPeriod(from, to)}` : "絞り込み";
    btn.title = active ? `期間: ${formatPeriod(from, to)}` : "期間で絞り込む";
  },

  // 「この条件で検索」。検索語があれば検索し、無ければ小窓を閉じて検索語の入力へ戻る
  _applyFilter() {
    const err = this._periodError(qs("#searchFrom").value, qs("#searchTo").value);
    if (err) {
      const errEl = qs("#searchFilterError");
      errEl.textContent = err;
      errEl.classList.remove("hidden");
      return;
    }
    if (qs("#searchInput").value.trim()) {
      this.run();
    } else {
      this.closeFilter();
      qs("#searchInput").focus();
    }
  },

  // 表示中の結果を出した検索の条件を、結果の上に出す
  _showConditions({ q, member, from, to }) {
    const el = qs("#searchConditions");
    el.innerHTML = "";
    const parts = [
      { text: `「${q}」`, cls: "sc-query" },
      { text: member || "全メンバー" },
      { text: formatPeriod(from, to) },
    ];
    parts.forEach((p, i) => {
      if (i > 0) {
        const sep = ce("span", "sc-sep");
        sep.textContent = "・";
        sep.setAttribute("aria-hidden", "true");
        el.appendChild(sep);
      }
      const s = ce("span", "sc-item" + (p.cls ? " " + p.cls : ""));
      s.textContent = p.text;
      el.appendChild(s);
    });
    el.setAttribute("aria-label", `検索条件: ${q}、${member || "全メンバー"}、${formatPeriod(from, to)}`);
    el.classList.remove("hidden");
  },

  async run() {
    const q = qs("#searchInput").value.trim();
    if (!q) return;
    const scopeAll = qs("#searchScopeAll").checked;
    const member = scopeAll ? null : Sidebar.selectedMember;
    if (!scopeAll && !member) {
      toast("検索対象のメンバーが選択されていません。先にメンバーを選択するか「全メンバー」にチェックしてください。", true);
      return;
    }
    const from = qs("#searchFrom").value;
    const to = qs("#searchTo").value;
    const periodErr = this._periodError(from, to);
    if (periodErr) {
      toast(periodErr, true);
      this.openFilter();
      return;
    }
    // 小窓の中から検索したときは、隠れる小窓にフォーカスを残さずボタンへ戻す
    this.closeFilter({ restoreFocus: qs("#searchFilterPanel").contains(document.activeElement) });
    this._showConditions({ q, member, from, to });

    const params = new URLSearchParams();
    params.set("q", q);
    if (member) params.set("member", member);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    params.set("limit", String(this.PAGE_SIZE));

    const seq = ++this._seq;
    this._loadingMore = false; // 前の検索の追加読み込みは、届いても捨てる
    this.lastQuery = q;
    this._params = params;
    this._nextBefore = null;
    this._nextBeforeRowid = null;
    this._shown = 0;
    this._total = 0;

    const body = qs("#searchResultBody");
    MainTabs.show("search");
    MainTabs.setLabel("search", "検索結果");
    body.innerHTML = `<div class="hint">検索中...</div>`;
    body.scrollTop = 0;

    try {
      const data = await fetchJson(`/api/search?${params.toString()}`);
      if (seq !== this._seq) return; // 後から別の検索をした
      body.innerHTML = "";
      this.lastTerms = (data.terms && data.terms.include) || [];
      this._total = data.total ?? data.results.length;

      if (data.results.length === 0) {
        this.updateTitle();
        body.innerHTML = `<div class="hint">該当する結果がありません</div>`;
        return;
      }
      this.appendResults(data);
    } catch (e) {
      if (seq !== this._seq) return;
      console.error(e);
      body.innerHTML = `<div class="hint">検索に失敗しました: ${escapeHtml(e.message)}</div>`;
    }
  },

  // 1ページ分の結果を末尾に足し、必要なら「さらに読み込む」ボタンを置き直す。
  appendResults(data) {
    const body = qs("#searchResultBody");
    qs("#searchMoreBtn")?.parentElement?.remove();
    for (const r of data.results) {
      body.appendChild(this.buildResultItem(r));
    }
    this._shown += data.results.length;
    this._nextBefore = data.next_before;
    this._nextBeforeRowid = data.next_before_rowid ?? null;
    this.updateTitle();

    if (data.has_more) {
      const wrap = ce("div", "search-more");
      const btn = ce("button", "btn");
      btn.id = "searchMoreBtn";
      btn.textContent = `さらに読み込む (残り${Math.max(this._total - this._shown, 0)}件)`;
      btn.addEventListener("click", () => this.loadMore());
      wrap.appendChild(btn);
      body.appendChild(wrap);
    }
  },

  updateTitle() {
    const shown = this._shown;
    const total = this._total;
    const countText = total > shown ? `${shown}/${total}件` : `${total}件`;
    MainTabs.setLabel("search", `検索結果 (${countText})`);
  },

  async loadMore() {
    if (this._loadingMore || this._nextBefore == null || !this._params) return;
    const seq = this._seq;
    this._loadingMore = true;
    const btn = qs("#searchMoreBtn");
    if (btn) { btn.disabled = true; btn.textContent = "読み込み中..."; }
    try {
      const params = new URLSearchParams(this._params);
      params.set("before", String(this._nextBefore));
      if (this._nextBeforeRowid != null) params.set("before_rowid", String(this._nextBeforeRowid));
      // total は初回のみ返る(続きのページでは null)。初回の値をそのまま使う
      const data = await fetchJson(`/api/search?${params.toString()}`);
      if (seq !== this._seq) return; // 待っている間に検索し直した(前の検索の続きを混ぜない)
      this.appendResults(data);
    } catch (e) {
      if (seq !== this._seq) return;
      console.error(e);
      toast("追加の読み込みに失敗しました: " + e.message, true);
      if (btn) { btn.disabled = false; btn.textContent = "さらに読み込む"; }
    } finally {
      if (seq === this._seq) this._loadingMore = false;
    }
  },

  buildResultItem(r) {
    const item = ce("div", "search-result-item");
    const meta = ce("div", "sr-meta");
    meta.innerHTML = `<b>${escapeHtml(r.member)}</b><span>${escapeHtml(formatLastTs(r.ts))} ${formatTime(r.ts)}</span>`;
    const snippet = ce("div", "sr-snippet");
    // snippet はサーバの make_snippet() で <mark> 以外をエスケープ済み。
    // ニックネームはエスケープしてから差し込み、念のため sanitizeSnippet で検証する。
    snippet.innerHTML = sanitizeSnippet(applyNicknamePlaceholderHtml(r.snippet || ""));
    item.appendChild(meta);
    item.appendChild(snippet);
    item.addEventListener("click", async () => {
      // 結果一覧はタブに残るため、閉じずにそのままメッセージのタブへ移る
      const { App } = await import("./app.js");
      // ジャンプ先のタイムラインでも検索語を強調したまま見せる
      App.jumpToMessage(r.member, r.ts, r.msg_id, this.lastTerms);
    });
    makeKeyboardClickable(item, `${r.member} ${formatLastTs(r.ts)} ${formatTime(r.ts)} のメッセージへ移動`);
    return item;
  },
};
