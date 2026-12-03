"use strict";
/* ==========================================================================
   メイン領域のタブ (メッセージ / 検索結果 / メディア / お気に入り)
   ========================================================================== */
import { qs } from "./utils.js";

const VIEW_IDS = {
  timeline: "timelineWrap",
  search: "searchView",
  gallery: "galleryView",
  favorites: "favoritesView",
};

export const MainTabs = {
  current: "timeline",
  _handlers: {},

  init() {
    const tabs = this._tabs();
    for (const tab of tabs) {
      tab.addEventListener("click", () => this.show(tab.dataset.view));
      // タブ間は左右キーで移動する(WAI-ARIA の tablist の作法)
      tab.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        e.preventDefault();
        const i = tabs.indexOf(tab);
        const next = tabs[(i + (e.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
        next.focus();
        this.show(next.dataset.view);
      });
    }
  },

  _tabs() {
    return [...document.querySelectorAll("#mainTabs .main-tab")];
  },

  // そのタブに切り替わったときに呼ぶ処理を登録する(一覧の読み込み・読み直しなど)
  onActivate(name, fn) {
    this._handlers[name] = fn;
  },

  show(name) {
    if (!VIEW_IDS[name]) return;
    const changed = name !== this.current;
    this.current = name;
    for (const tab of this._tabs()) {
      const active = tab.dataset.view === name;
      tab.classList.toggle("active", active);
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
    }
    for (const [key, id] of Object.entries(VIEW_IDS)) {
      const view = qs(`#${id}`);
      const active = key === name;
      view.classList.toggle("active", active);
      // 見えていないタブの中身にキーボードのフォーカスが入らないようにする
      view.inert = !active;
    }
    if (changed) this._handlers[name]?.();
  },

  setLabel(name, text) {
    const tab = qs(`#mainTab-${name}`);
    if (tab) tab.textContent = text;
  },
};
