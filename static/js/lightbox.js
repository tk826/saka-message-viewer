"use strict";
/* ==========================================================================
   ライトボックス
   ========================================================================== */
import { qs, ce, formatLastTs, formatTime } from "./utils.js";
import { VolumeBoost } from "./volume-boost.js";

// 拡大表示中の動画がタイムライン側のどの<video>から開かれたかを覚えておき、
// 閉じるときに再生位置・再生状態を書き戻す(closeLightbox参照)。
let _lightboxSourceVideo = null;
// 表示中のメッセージ
let _current = null;
// 前後へ移動するための一覧(ギャラリーから開いたときだけ。タイムラインからは null)。
//   list():     表示順のメッセージの配列(呼ぶたびに今の一覧を返す)
//   hasMore():  一覧の続きがまだあるか
//   loadMore(): 続きを読み込む(Promise)
//   onJump(msg):  「メッセージへ」を押したとき(拡大表示は閉じてから呼ぶ)
//   onShow(msg):  表示するメッセージが変わったとき
//   onClose(msg): 閉じたとき(最後に表示していたメッセージを渡す)
let _nav = null;
let _navigating = false;
// 開く前にフォーカスがあった要素(閉じたら戻す。onClose が別の要素へ移す場合はそちらが優先)
let _returnFocus = null;

function lockAspectRatioOnLoad(video, maxHeightPx) {
  video.addEventListener("loadedmetadata", () => {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw > 0 && vh > 0) {
      const h = maxHeightPx ? Math.min(vh, maxHeightPx) : vh;
      const w = Math.round((h / vh) * vw);
      video.style.width = `${w}px`;
      video.style.height = `${h}px`;
    }
  }, { once: true });
}

// 拡大表示で見られる(前後の移動で止まる)メディアか
function isViewable(msg) {
  return !!msg && !!msg.media_url && !msg.missing && (msg.kind === "image" || msg.kind === "video");
}

const sameMsg = (a, b) => !!a && !!b && a.member === b.member && a.msg_id === b.msg_id;

// 表示中の動画を止めて外す。タイムライン側の動画から開いていれば、再生位置・再生状態を書き戻す
// (lightbox内のvideo要素自体は破棄するため、音声を途切れさせないには先に元の動画へ引き継ぐ必要がある)
function releaseVideo() {
  const video = qs("#lightboxContent").querySelector("video");
  if (video) {
    if (_lightboxSourceVideo) {
      const src = _lightboxSourceVideo;
      src.currentTime = video.currentTime;
      if (!video.paused) src.play().catch(() => {});
    } else {
      // タイムライン外(ギャラリー等)から開いた場合は引き継ぎ先が無いため、音声が流れ続けないよう停止する
      video.pause();
    }
    video.removeAttribute("src");
    video.load();
  }
  _lightboxSourceVideo = null;
}

function renderMedia(msg, sourceVideo) {
  const content = qs("#lightboxContent");
  content.innerHTML = "";
  if (msg.kind === "image" && msg.media_url) {
    const img = ce("img");
    img.src = msg.media_url;
    img.alt = "";
    content.appendChild(img);
  } else if (msg.kind === "video" && msg.media_url) {
    const video = ce("video");
    video.controls = true;
    if (msg.thumb_url) video.poster = msg.thumb_url;
    // lightboxはビューポート依存(CSS の max-height: 80vh)のため、その時点の実際の高さ上限をpxで計算して渡す
    lockAspectRatioOnLoad(video, window.innerHeight * 0.8);

    let seekTo = 0;
    if (sourceVideo) {
      // 裏で二重に再生・音声が鳴り続けないよう一時停止し、再生位置を引き継ぐ
      video.autoplay = !sourceVideo.paused;
      sourceVideo.pause();
      seekTo = sourceVideo.currentTime;
    } else {
      video.autoplay = true;
    }
    video.addEventListener("loadedmetadata", () => { video.currentTime = seekTo; }, { once: true });

    video.src = msg.media_url;
    content.appendChild(video);
    // タイムライン側と同じ音量ブースト設定(ON/OFF)をここにも適用する。
    VolumeBoost.applyToNew(video);
  }
}

// 一覧の中で、表示中のメッセージの位置と、前後に見られるメディアがあるかを調べる
function navState() {
  if (!_nav) return null;
  const list = _nav.list() || [];
  const idx = list.findIndex((m) => sameMsg(m, _current));
  const viewable = list.filter(isViewable);
  const pos = viewable.findIndex((m) => sameMsg(m, _current));
  const hasPrev = idx > 0 && list.slice(0, idx).some(isViewable);
  const hasNextLoaded = idx >= 0 && list.slice(idx + 1).some(isViewable);
  const more = !!_nav.hasMore();
  return { list, idx, pos, total: viewable.length, more, hasPrev, hasNext: idx >= 0 && (hasNextLoaded || more) };
}

function updateBar() {
  const msg = _current;
  qs("#lightboxTime").textContent = msg && msg.ts != null ? `${formatLastTs(msg.ts)} ${formatTime(msg.ts)}` : "";
  const st = navState();
  const prev = qs("#lightboxPrev"), next = qs("#lightboxNext"), counter = qs("#lightboxCounter");
  prev.classList.toggle("hidden", !st);
  next.classList.toggle("hidden", !st);
  counter.classList.toggle("hidden", !st || st.pos < 0);
  qs("#lightboxJump").classList.toggle("hidden", !(_nav && _nav.onJump));
  if (st) {
    // 移動中の連打は navigateLightbox が無視するので、ここでは無効にしない
    // (押したボタンを無効にするとフォーカスが外れる)
    const active = document.activeElement;
    prev.disabled = !st.hasPrev;
    next.disabled = !st.hasNext;
    // 一覧の端に着いて、押していたボタンが無効になったら、反対側(それも無効なら閉じる)へフォーカスを移す
    if ((active === prev && prev.disabled) || (active === next && next.disabled)) {
      const other = active === prev ? next : prev;
      (other.disabled ? qs("#lightboxClose") : other).focus();
    }
    // 続きがまだあるときは総数が決まらないので「+」を付ける
    counter.textContent = st.pos >= 0 ? `${st.pos + 1} / ${st.total}${st.more ? "+" : ""}` : "";
  }
}

function show(msg, sourceVideo = null) {
  releaseVideo();
  _current = msg;
  _lightboxSourceVideo = sourceVideo;
  renderMedia(msg, sourceVideo);
  updateBar();
  if (_nav && _nav.onShow) _nav.onShow(msg);
}

// sourceVideo: タイムライン側の<video>から拡大表示を開いた場合、その要素。
// nav: 前後へ移動するための一覧(上の _nav の説明を参照)。ギャラリーから開くときに渡す
export function openLightbox(msg, sourceVideo = null, nav = null) {
  const lb = qs("#lightbox");
  const wasOpen = !lb.classList.contains("hidden");
  if (!wasOpen) _returnFocus = document.activeElement;
  _nav = nav;
  _navigating = false;
  show(msg, sourceVideo);
  lb.classList.remove("hidden");
  // キーボードでもすぐ閉じたり前後へ移動したりできるよう、拡大表示の中へフォーカスを移す
  if (!wasOpen) qs("#lightboxClose").focus();
}

// dir: +1 で次(一覧の下・古い方)、-1 で前。読み込み済みの範囲の末尾まで来たら続きを読み込んで進む
export async function navigateLightbox(dir) {
  if (!_nav || _navigating || qs("#lightbox").classList.contains("hidden")) return false;
  _navigating = true;
  updateBar();
  try {
    for (let attempt = 0; attempt < 20; attempt++) {
      const list = _nav.list() || [];
      const idx = list.findIndex((m) => sameMsg(m, _current));
      if (idx < 0) return false; // 一覧が読み直されて、表示中のメッセージが無くなった
      for (let i = idx + dir; i >= 0 && i < list.length; i += dir) {
        if (isViewable(list[i])) {
          _navigating = false;
          show(list[i]);
          return true;
        }
      }
      if (dir < 0 || !_nav.hasMore()) return false;
      const before = list.length;
      await _nav.loadMore();
      if ((_nav.list() || []).length <= before) return false; // 読み込めなかった
    }
    return false;
  } finally {
    _navigating = false;
    if (!qs("#lightbox").classList.contains("hidden")) updateBar();
  }
}

// restoreFocus: 閉じたあとフォーカスを一覧・開く前の要素へ戻すか(「メッセージへ」では移動先に任せる)
export function closeLightbox({ restoreFocus = true } = {}) {
  const lb = qs("#lightbox");
  const wasOpen = !lb.classList.contains("hidden");
  releaseVideo();
  lb.classList.add("hidden");
  qs("#lightboxContent").innerHTML = "";
  const nav = _nav, last = _current, ret = _returnFocus;
  _nav = null;
  _current = null;
  _returnFocus = null;
  if (!wasOpen || !restoreFocus) return;
  if (nav && nav.onClose) nav.onClose(last);
  // onClose がフォーカスを移さなかった(拡大表示の中に残っている・どこにも無い)ときは、開く前の要素へ戻す
  const active = document.activeElement;
  if ((!active || active === document.body || lb.contains(active)) && ret && ret.isConnected) ret.focus();
}

// 拡大表示の操作(閉じる・前後・メッセージへ・左右キー)をつなぐ。App.init から一度だけ呼ぶ
export function initLightbox() {
  qs("#lightboxClose").addEventListener("click", () => closeLightbox());
  qs("#lightbox").addEventListener("click", (e) => {
    if (e.target.id === "lightbox") closeLightbox();
  });
  qs("#lightboxPrev").addEventListener("click", () => navigateLightbox(-1));
  qs("#lightboxNext").addEventListener("click", () => navigateLightbox(1));
  qs("#lightboxJump").addEventListener("click", () => {
    const nav = _nav, msg = _current;
    if (!nav || !nav.onJump || !msg) return;
    // 一覧へフォーカスを戻さず、移動先(タイムライン)に任せる
    closeLightbox({ restoreFocus: false });
    nav.onJump(msg);
  });
  document.addEventListener("keydown", (e) => {
    if (qs("#lightbox").classList.contains("hidden")) return;
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    // 動画の操作中は、左右キーを動画の早送り・巻き戻しに使う
    if (e.target instanceof HTMLMediaElement) return;
    e.preventDefault();
    navigateLightbox(e.key === "ArrowRight" ? 1 : -1);
  });
}

export { lockAspectRatioOnLoad };
