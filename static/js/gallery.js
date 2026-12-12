"use strict";
/* ==========================================================================
   メディアギャラリーパネル
   ========================================================================== */
import { qs, ce, escapeHtml, fetchJson, formatLastTs, formatTime, isDevMode, makeKeyboardClickable } from "./utils.js";
import { applyNicknamePlaceholder } from "./display-prefs.js";
import { Sidebar } from "./sidebar.js";
import { openLightbox } from "./lightbox.js";
import { MainTabs } from "./main-tabs.js";

export const GalleryPanel = {
  loading: false,
  hasMore: true,
  oldestTs: null,
  oldestId: null,  // oldestTs と組で続きの目印にする(同じ秒のメディアの取りこぼし防止)
  kind: "",   // "" = すべて
  from: "",   // "" = 下限なし (YYYY-MM-DD)
  to: "",     // "" = 上限なし (YYYY-MM-DD)
  PAGE_SIZE: 60,
  // 一覧の世代。reload のたびに進め、応答が届いた時点で変わっていればその応答は捨てる
  // (種別・期間を素早く切り替えたとき、後から届いた古い応答で一覧やカーソルを上書きしない)
  _gen: 0,
  // 今の一覧がどのメンバーのものか。タブに戻ったとき同じなら読み直さずにスクロール位置ごと残す
  _loadedMember: null,
  // 一覧に出しているメディア(表示順)。拡大表示で前後へ移動するときに使う
  items: [],
  _loadMoreP: null, // 読み込み中の続きの Promise(拡大表示から続きを待つため)

  init() {
    MainTabs.onActivate("gallery", () => this.activate());
    qs("#galleryBody").addEventListener("scroll", () => this.onScroll());
    for (const btn of document.querySelectorAll(".gallery-filter-btn")) {
      btn.addEventListener("click", () => this.setKind(btn.dataset.kind, btn));
    }
    qs("#galleryFrom").addEventListener("change", () => this.setDateRange());
    qs("#galleryTo").addEventListener("change", () => this.setDateRange());
    qs("#galleryDateClearBtn").addEventListener("click", () => this.clearDateRange());
  },

  activate() {
    if (this._loadedMember && this._loadedMember === Sidebar.selectedMember) return;
    this.reload();
  },

  // 取り込みでメディアが増えたときに呼ぶ。表示中ならすぐ、そうでなければ次にタブを開いたときに読み直す
  invalidate() {
    this._loadedMember = null;
    if (MainTabs.current === "gallery") this.reload();
  },

  setKind(kind, btnEl) {
    if (this.kind === kind) return;
    this.kind = kind;
    document.querySelectorAll(".gallery-filter-btn").forEach((b) => b.classList.toggle("active", b === btnEl));
    this.reload();
  },

  setDateRange() {
    const from = qs("#galleryFrom").value;
    const to = qs("#galleryTo").value;
    if (from === this.from && to === this.to) return;
    this.from = from;
    this.to = to;
    qs("#galleryDateClearBtn").classList.toggle("hidden", !from && !to);
    this.reload();
  },

  clearDateRange() {
    if (!this.from && !this.to) return;
    qs("#galleryFrom").value = "";
    qs("#galleryTo").value = "";
    this.from = "";
    this.to = "";
    qs("#galleryDateClearBtn").classList.add("hidden");
    this.reload();
  },

  async reload() {
    const gen = ++this._gen;
    this.loading = false; // 前の世代の追加読み込みは、届いても捨てる
    // 最初のページが届くまでは続きを読まない(fetchPage が応答の has_more で設定する)。
    // true のままだと、下の scrollTop = 0 のスクロールで loadMore が走り、カーソル無しで
    // 先頭のページをもう一度取って同じメディアが二重に並ぶ
    this.hasMore = false;
    this.oldestTs = null;
    this.oldestId = null;
    this.items = [];
    this._loadedMember = Sidebar.selectedMember;
    const grid = qs("#galleryGrid");
    qs("#galleryLoadSentinel").classList.add("hidden");
    qs("#galleryBody").scrollTop = 0;
    if (!Sidebar.selectedMember) {
      // 種別・期間の絞り込みはメンバー未選択でも操作できるため、ここで止める
      this.hasMore = false;
      grid.innerHTML = `<div class="hint">先にメンバーを選択してください</div>`;
      return;
    }
    grid.innerHTML = `<div class="hint">読み込み中...</div>`;
    try {
      const items = await this.fetchPage(gen);
      if (items == null) return; // 後から読み込み直した
      grid.innerHTML = "";
      if (items.length === 0) {
        grid.innerHTML = `<div class="hint">メディアがありません</div>`;
      } else {
        for (const item of items) grid.appendChild(this.buildItem(item));
      }
    } catch (e) {
      if (gen !== this._gen) return;
      console.error(e);
      grid.innerHTML = `<div class="hint">読み込みに失敗しました: ${escapeHtml(e.message)}</div>`;
      this._loadedMember = null; // 次にタブを開いたときに読み直す
    }
  },

  // 1ページ読む。読んでいる間に読み込み直した(世代が変わった)なら、状態を変えずに null を返す。
  async fetchPage(gen) {
    const params = new URLSearchParams();
    params.set("member", Sidebar.selectedMember);
    if (this.kind) params.set("kind", this.kind);
    if (this.from) params.set("from", this.from);
    if (this.to) params.set("to", this.to);
    params.set("limit", String(this.PAGE_SIZE));
    if (this.oldestTs != null) {
      params.set("before", String(this.oldestTs));
      params.set("before_id", String(this.oldestId));
    }
    const data = await fetchJson(`/api/media-list?${params.toString()}`);
    if (gen !== this._gen) return null;
    const items = data.items || [];
    this.hasMore = !!data.has_more;
    this.items.push(...items);
    if (items.length > 0) {
      this.oldestTs = items[items.length - 1].ts;
      this.oldestId = items[items.length - 1].msg_id;
    }
    return items;
  },

  // 読み込み中に呼ばれたら、その読み込みが終わるのを待つ
  loadMore() {
    if (this.loading) return this._loadMoreP || Promise.resolve();
    if (!this.hasMore) return Promise.resolve();
    this._loadMoreP = this._loadMore();
    return this._loadMoreP;
  },

  async _loadMore() {
    const gen = this._gen;
    this.loading = true;
    const sentinel = qs("#galleryLoadSentinel");
    sentinel.textContent = "読み込み中...";
    sentinel.classList.remove("hidden");
    try {
      const items = await this.fetchPage(gen);
      if (items == null) return; // 読み込み直した(前の条件の続きを混ぜない)
      const grid = qs("#galleryGrid");
      for (const item of items) grid.appendChild(this.buildItem(item));
    } catch (e) {
      if (gen !== this._gen) return;
      console.error(e);
    } finally {
      if (gen === this._gen) {
        this.loading = false;
        sentinel.classList.add("hidden");
      }
    }
  },

  onScroll() {
    const body = qs("#galleryBody");
    if (body.scrollHeight - body.scrollTop - body.clientHeight < 200) {
      this.loadMore();
    }
  },

  buildItem(msg) {
    const cell = ce("div", "gallery-item");
    cell.dataset.member = msg.member;
    cell.dataset.msgId = String(msg.msg_id);
    const media = ce("div", "gallery-item-media");

    // サムネイルが無い(動画/音声はindexerがサムネを作らない)場合、<img>にmedia_urlをそのまま
    // 突っ込むと何も表示されない空タイルになってしまうため、種別に応じたプレースホルダを出す。
    const thumbSrc = msg.thumb_url || (msg.kind === "image" ? msg.media_url : null);
    const hasThumb = !!thumbSrc;
    if (thumbSrc) {
      const img = ce("img");
      img.loading = "lazy";
      img.src = thumbSrc;
      img.alt = "";
      // サムネが読めなければ(取り込みの途中で止まったなど)、画像は元のファイルを出す
      if (msg.thumb_url && msg.kind === "image" && msg.media_url) {
        img.addEventListener("error", () => { img.src = msg.media_url; }, { once: true });
      }
      media.appendChild(img);
    } else if (msg.kind === "video" || msg.kind === "audio") {
      const placeholder = ce("div", "gallery-item-placeholder");
      const icon = ce("div", "gallery-placeholder-icon");
      icon.textContent = msg.kind === "video" ? "▶" : "🎵";
      const label = ce("div", "gallery-placeholder-label");
      label.textContent = msg.kind === "video" ? "動画" : "音声";
      placeholder.appendChild(icon);
      placeholder.appendChild(label);
      media.appendChild(placeholder);
    }

    // プレースホルダに既に種別ラベルがあるため、バッジは重複させない
    // (サムネイルがある場合のみ、サムネ上に種別を示すバッジを重ねる)
    if (hasThumb && (msg.kind === "video" || msg.kind === "audio")) {
      const badge = ce("div", "gallery-kind-badge");
      badge.textContent = msg.kind === "video" ? "動画" : "音声";
      media.appendChild(badge);
    }

    const jumpBtn = ce("button", "gallery-jump-btn");
    jumpBtn.type = "button";
    jumpBtn.title = "このメッセージへジャンプ";
    jumpBtn.textContent = "→";
    jumpBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const { App } = await import("./app.js");
      App.jumpToMessage(msg.member, msg.ts, msg.msg_id);
    });
    media.appendChild(jumpBtn);

    cell.appendChild(media);

    const meta = ce("div", "gallery-item-meta");
    const timeEl = ce("div", "gallery-item-time");
    timeEl.textContent = `${formatLastTs(msg.ts)} ${formatTime(msg.ts)}`;
    meta.appendChild(timeEl);
    if (msg.body) {
      const snippet = ce("div", "gallery-item-snippet");
      snippet.textContent = applyNicknamePlaceholder(msg.body);
      meta.appendChild(snippet);
    }
    cell.appendChild(meta);

    // クリック挙動: 画像・動画は拡大表示で開き、一覧の並び(絞り込みもそのまま)で前後へ移動できる。
    // 音声は拡大表示しないのでタイムラインへジャンプする。どの場合も右下の小さな「→」ボタンから
    // 必ずタイムラインへジャンプできるようにしておく。
    const viewable = (msg.kind === "image" || msg.kind === "video") && !!msg.media_url;
    cell.addEventListener("click", async () => {
      if (viewable) {
        openLightbox(msg, null, this._lightboxNav());
      } else {
        if (isDevMode()) {
          console.info("[GalleryPanel] clicked item", { msg_id: msg.msg_id, ts: msg.ts, kind: msg.kind, member: msg.member });
        }
        const { App } = await import("./app.js");
        App.jumpToMessage(msg.member, msg.ts, msg.msg_id);
      }
    });
    makeKeyboardClickable(cell, `${formatLastTs(msg.ts)} ${formatTime(msg.ts)} の${viewable ? (msg.kind === "image" ? "画像" : "動画") + "を拡大表示" : "メッセージへ移動"}`);

    return cell;
  },

  _cellOf(msg) {
    if (!msg) return null;
    return qs("#galleryGrid").querySelector(`.gallery-item[data-msg-id="${CSS.escape(String(msg.msg_id))}"][data-member="${CSS.escape(msg.member)}"]`);
  },

  // 拡大表示から一覧の前後へ移動するための窓口(lightbox.js の openLightbox の nav)
  _lightboxNav() {
    const gen = this._gen;
    return {
      // 開いたあとに一覧を読み直したら(取り込みの完了など)、前後の移動はやめる
      list: () => (gen === this._gen ? this.items : []),
      hasMore: () => gen === this._gen && this.hasMore,
      loadMore: () => (gen === this._gen ? this.loadMore() : Promise.resolve()),
      onJump: async (msg) => {
        const { App } = await import("./app.js");
        App.jumpToMessage(msg.member, msg.ts, msg.msg_id);
      },
      // 表示中のメディアを一覧でも見える位置へ(閉じたときにその場所から続けられるように)
      onShow: (msg) => this._cellOf(msg)?.scrollIntoView({ block: "nearest" }),
      onClose: (msg) => this._cellOf(msg)?.focus({ preventScroll: true }),
    };
  },
};
