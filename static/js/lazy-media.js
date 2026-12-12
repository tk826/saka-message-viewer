"use strict";
/* ==========================================================================
   メディア遅延ロード (IntersectionObserver)
   ========================================================================== */
import { qs, ce } from "./utils.js";
import { Timeline } from "./timeline.js";

export const LazyMedia = {
  observer: null,
  init() {
    this.observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          this.load(entry.target);
          this.observer.unobserve(entry.target);
        }
      }
    }, { root: qs("#timeline"), rootMargin: "300px 0px" });

    // 読み込む前にタイムラインから外れた要素(間引き・メンバー切り替え)の監視をやめる。
    // IntersectionObserver は監視中の要素を強く参照するので、外さないと画面から消えた画像・動画が GC されない
    new MutationObserver((records) => {
      for (const r of records) {
        for (const node of r.removedNodes) {
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.hasAttribute("data-src")) this.observer.unobserve(node);
          for (const el of node.querySelectorAll("[data-src]")) this.observer.unobserve(el);
        }
      }
    }).observe(qs("#timeline"), { childList: true });
  },
  observe(el) {
    this.observer.observe(el);
  },
  load(el) {
    const src = el.getAttribute("data-src");
    if (!src) return;
    if (el.tagName === "IMG") {
      el.addEventListener("load", () => Timeline.stickToBottomIfNeeded(), { once: true });
      el.src = src;
    } else if (el.tagName === "VIDEO") {
      const source = ce("source");
      source.src = src;
      source.type = el.getAttribute("data-type") || "video/mp4";
      el.appendChild(source);
      // メタデータが読めると動画の大きさが poster から実寸に変わるので、末尾表示中は追従させる
      el.addEventListener("loadedmetadata", () => Timeline.stickToBottomIfNeeded(), { once: true });
      // preload="none"のままsourceを追加しただけでは、ブラウザが自動的に
      // メタデータ取得を始めないことがある(再生ボタンを押すまで
      // loadedmetadataが発火せず、それまでposterのサイズのまま表示され
      // 続けてしまう)。load()を明示的に呼び、メタデータだけは
      // 先読みさせる(実データの本格ダウンロードはネットワーク帯域と
      // ブラウザの実装次第だが、メタデータ取得自体は軽量)。
      el.load();
    }
    el.removeAttribute("data-src");
  },
};
