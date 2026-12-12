"use strict";
/* ==========================================================================
   タイムライン (仮想スクロール)
   ========================================================================== */
import { qs, ce, escapeHtml, fetchJson, toast, isAbortError, dateKey, formatDateSep, isDevMode, highlightTerms as applyHighlight } from "./utils.js";
import { applyNicknamePlaceholder } from "./display-prefs.js";

// メッセージの位置 a が b より後か。並びは (ts, msg_id) 順(同じ秒の中は msg_id 順)
function isAfterPos(a, b) {
  return a.ts > b.ts || (a.ts === b.ts && a.msg_id > b.msg_id);
}

export const Timeline = {
  member: null,
  loadingOlder: false,
  loadingNewer: false,
  hasMoreOlder: true,
  hasMoreNewer: true,
  PAGE_SIZE: 50,
  MAX_DOM_ROWS: 400,   // これを超えたら反対側を間引く
  TRIM_TO: 250,
  highlightTerms: [],  // 検索結果から飛んできたときに本文中で強調する語
  // 選択中のメンバーについて、保存済みの最新メッセージとして確認した位置 {ts, msg_id}(読み込み済みの範囲に限らない)。
  // 新着の判定の基準にする。メンバーを切り替えたら消し、同じメンバー内のジャンプでは引き継ぐ。未確認なら null
  latestKnown: null,
  // 基準より後のメッセージが追加されたと確認したか(新着あり)。基準と同じく、同じメンバー内のジャンプでは引き継ぐ
  hasNewer: false,
  _checkingNewer: null, // 確認中の {gen, promise}(同じ確認を重ねないため)
  _newerInFlight: null, // 最後に始めた loadNewer の Promise(取り込み完了時に終わるのを待つため)
  _empty: false,        // 選択中のメンバーにメッセージが1件も無いと確認したか

  el: null,
  // 表示の世代。reset のたびに進める。応答が届いた時点で世代が変わっていれば(別のメンバーに切り替えた・
  // ジャンプし直したなど)、その応答は捨てる。捨てないと、後から届いた古い応答が今の表示を上書きしたり、
  // 別のメンバーの行が混ざったりする
  _gen: 0,
  // 今の世代の要求を中断するためのもの(reset で中断する)
  _abort: null,

  // 今の世代の要求に付ける signal。
  _signal() {
    return this._abort ? this._abort.signal : undefined;
  },

  init() {
    this.el = qs("#timeline");
    this.el.addEventListener("scroll", () => this.onScroll(), { passive: true });
    qs("#scrollBottomBtn").addEventListener("click", () => this.scrollToBottomAndResync());
    // 末尾行の高さ確定(画像/動画の読み込み完了)を検知して最下部に追従する。
    // 個別のloadイベント待ちは発火タイミングを取りこぼすことがあるため、
    // サイズ変化そのものを監視する。
    this._bottomRo = new ResizeObserver(() => this.stickToBottomIfNeeded());
  },

  // ResizeObserverの監視対象を現在の末尾行に切り替える(appendBatchから呼ぶ)。
  _updateBottomResizeObserver() {
    this._bottomRo.disconnect();
    const last = this.el.lastElementChild;
    if (last) this._bottomRo.observe(last);
  },

  // フローティング日付見出し(#stickyDateSep)の更新。
  // 全.date-sepを毎回走査すると行数が多い場合に重くなるため、
  // スクロールコンテナ上端直下の要素をelementFromPointで1件だけ拾い、
  // そこから遡って直近の.msg-row(の日付)ないし.date-sepを求める軽量な方法にする。
  updateStickyDateSep() {
    const el = this.el;
    const stickyEl = qs("#stickyDateSep");
    if (!this.member || el.children.length === 0) {
      stickyEl.classList.add("hidden");
      return;
    }
    const rect = el.getBoundingClientRect();
    // コンテナ上端よりわずかに内側の点で判定(境界ちょうどだと取得できないブラウザ対策)
    const probeY = rect.top + 2;
    const probeX = rect.left + rect.width / 2;
    let target = document.elementFromPoint(probeX, probeY);
    // ヒットした要素から.msg-rowまたは.date-sepまで祖先を辿る
    let node = target;
    while (node && node !== el && !node.classList?.contains("msg-row") && !node.classList?.contains("date-sep")) {
      node = node.parentElement;
    }
    if (!node || node === el) {
      // 取得できなかった場合(スクロール最上部など)は先頭要素から求める
      node = el.firstElementChild;
    }
    let dateText = null;
    let sepNode = null;
    while (node) {
      if (node.classList && node.classList.contains("date-sep")) {
        dateText = node.textContent;
        sepNode = node;
        break;
      }
      if (node.classList && node.classList.contains("msg-row") && node.dataset.ts) {
        dateText = formatDateSep(Number(node.dataset.ts));
        // この.msg-row自体は.date-sepではないため、対応する実.date-sepを
        // さらに遡って探す(表示中の日付を示している要素そのもの)。
        let seekNode = node.previousElementSibling;
        while (seekNode) {
          if (seekNode.classList && seekNode.classList.contains("date-sep")) {
            sepNode = seekNode;
            break;
          }
          seekNode = seekNode.previousElementSibling;
        }
        break;
      }
      node = node.previousElementSibling;
    }
    // 対応する.date-sep要素自体が既にビューポート内に見えているなら、
    // 通常のセパレータと重複表示されてしまうためsticky側は非表示にする。
    // 見つからなかった場合は誤って重複表示するより非表示側に倒す。
    if (dateText && sepNode) {
      const sepRect = sepNode.getBoundingClientRect();
      const alreadyVisible = sepRect.bottom > rect.top;
      if (alreadyVisible) {
        stickyEl.classList.add("hidden");
      } else {
        stickyEl.textContent = dateText;
        stickyEl.classList.remove("hidden");
      }
    } else {
      stickyEl.classList.add("hidden");
    }
  },

  // 検索語の強調表示を設定する。空配列を渡すと解除される。
  // loadInitial前に呼ぶことで、描画時から強調された状態で出せる。
  setHighlightTerms(terms) {
    this.highlightTerms = Array.isArray(terms) ? terms.filter(Boolean) : [];
  },

  reapplyNicknamePlaceholder() {
    this.el.querySelectorAll(".msg-body[data-raw-body]").forEach((el) => {
      const text = applyNicknamePlaceholder(el.dataset.rawBody);
      // 強調中はニックネーム置換後の本文に対して貼り直す
      if (this.highlightTerms.length > 0) {
        applyHighlight(el, text, this.highlightTerms);
      } else {
        el.textContent = text;
      }
    });
  },

  reset(member) {
    this._gen++;
    if (this._abort) this._abort.abort();
    this._abort = new AbortController();
    if (member !== this.member) {
      this.latestKnown = null;
      this._setHasNewer(false);
    }
    this._empty = false;
    this.member = member;
    this.loadingOlder = false;
    this.loadingNewer = false;
    this.hasMoreOlder = true;
    this.hasMoreNewer = true;
    this.el.innerHTML = "";
    this._globalLastDateKey = null;
    this._stickToBottom = false;
    this._lastScrollTop = 0;
    this._bottomRo.disconnect();
    qs("#emptyState").classList.add("hidden");
    this.el.classList.remove("hidden");
    qs("#stickyDateSep").classList.add("hidden");
  },

  // 未選択状態に戻す。reset を通して世代を進め、読み込み中の要求も中断するので、
  // 途中だった応答が後から届いても描画されない
  clear() {
    this.reset(null);
    this._updateScrollBottomBtn();
    this.el.classList.add("hidden");
    qs("#emptyState").classList.remove("hidden");
  },

  // 最新の基準を msg まで進める({ts, msg_id} の順で後ろにあるときだけ。戻すことはない)。
  // isLatest: msg が保存済みの最新だと分かっているか。基準が未確認のときに、最新とは限らない
  // 位置(ジャンプ先のページの末尾など)を基準にすると、それより後の既存のメッセージを新着と誤るので、
  // 未確認の間は isLatest のときだけ設定する
  // 最新と分かった位置を基準にしたら、基準より後のメッセージは無いので新着ありの状態も下ろす
  _noteLatest(msg, isLatest = false) {
    if (!msg) return;
    const k = this.latestKnown;
    if (!k) {
      if (isLatest) {
        this.latestKnown = { ts: msg.ts, msg_id: msg.msg_id };
        this._setHasNewer(false);
      }
      return;
    }
    if (isAfterPos(msg, k)) this.latestKnown = { ts: msg.ts, msg_id: msg.msg_id };
    if (isLatest) this._setHasNewer(false);
  },

  // 新着ありの状態を切り替える。表示(「最新へ」ボタンの文言など)はここから更新する
  _setHasNewer(v) {
    if (this.hasNewer === v) return;
    this.hasNewer = v;
    this._updateScrollBottomBtn();
  },

  // 選択中のメンバーに、基準(latestKnown)より後のメッセージが追加されたかを確かめ、
  // あれば新着ありにする。新着の有無を返す(確かめられなかったときは false)。
  // 確認中にもう一度呼ばれたら、同じ確認の結果を返す(同じ取得を重ねない)。
  // 応答が届いたときに表示の世代が変わっていれば(メンバー切り替え・ジャンプ)、その結果は捨てる
  checkForNewer() {
    if (!this.member) return Promise.resolve(false);
    if (this.hasNewer) return Promise.resolve(true);
    if (this._checkingNewer && this._checkingNewer.gen === this._gen) return this._checkingNewer.promise;
    const gen = this._gen;
    const promise = this._checkForNewer(gen).finally(() => {
      if (this._checkingNewer && this._checkingNewer.promise === promise) this._checkingNewer = null;
    });
    this._checkingNewer = { gen, promise };
    return promise;
  },

  async _checkForNewer(gen) {
    const member = this.member;
    const signal = this._signal();
    const base = this.latestKnown;
    let url;
    if (base) {
      url = `/api/messages?member=${encodeURIComponent(member)}&after=${base.ts}&after_id=${base.msg_id}&limit=1`;
    } else if (this._empty) {
      // メッセージが1件も無いメンバー: 1件でも増えていれば新着
      url = `/api/messages?member=${encodeURIComponent(member)}&limit=1`;
    } else {
      // 基準を確認できていない(読み込み中、またはジャンプ時の最新の取得に失敗した)。
      // 判定できないので、基準の取得だけやり直す
      if (this.el.querySelector(".msg-row")) await this._fetchLatestKnown(member, gen, signal);
      return false;
    }
    try {
      const data = await fetchJson(url, { signal });
      if (gen !== this._gen) return false;
      const msgs = data.messages || [];
      const found = msgs[msgs.length - 1];
      // 確認中に読み込みで基準が進んでいたら、その分は新着に数えない
      const now = this.latestKnown;
      const isNew = !!found && (!now || isAfterPos(found, now));
      if (isNew) this._setHasNewer(true);
      return isNew;
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return false;
      console.error(e);
      return false;
    }
  },

  // ジャンプで開いたときなど、最新ページを読み込んでいない場合に最新の1件を取得して基準にする。
  // 失敗しても表示は続ける(基準は未確認のまま)
  async _fetchLatestKnown(member, gen, signal) {
    try {
      const data = await fetchJson(`/api/messages?member=${encodeURIComponent(member)}&limit=1`, { signal });
      if (gen !== this._gen) return;
      const msgs = data.messages || [];
      this._noteLatest(msgs[msgs.length - 1], true);
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return;
      console.error(e);
    }
  },

  // 末尾表示中に遅延読み込み画像が展開されても最下部に追従させる
  stickToBottomIfNeeded() {
    if (!this._stickToBottom) return;
    this.el.scrollTop = this.el.scrollHeight;
  },

  // jumpMsgId: ジャンプ先を一意に特定するmsg_id(あれば優先して使う)。
  // tsは「同じ秒」に複数メッセージが存在すると重複しうるため、ts一致だけで
  // ジャンプ先を探すと別のメッセージにマッチすることがある
  // (呼び出し元がmsg_idを持たない場合=カレンダーからのジャンプ等のみnull)。
  // latestData: 取得済みの最新ページ(/api/messages の応答)。渡すと取得せずにそれを表示する
  // (「最新へ」ボタンで、取得に成功してから表示を入れ替えるため)。jumpTs が null のときだけ使う
  async loadInitial(member, jumpTs, jumpMsgId = null, latestData = null) {
    // 遅延importで循環参照(message-render.js -> timeline.js)を避けつつ利用する
    const { buildDateSep, buildMessageRow } = await import("./message-render.js");
    this.reset(member);
    const gen = this._gen;
    const signal = this._signal();
    this.el.innerHTML = `<div class="load-sentinel">読み込み中...</div>`;
    // ジャンプでは最新ページを読まないので、基準が未確認なら最新の1件を並行して取得する
    // (同じメンバー内のジャンプで基準を確認済みなら引き継ぐ)。エラーは中で処理する
    if (jumpTs != null && !this.latestKnown) this._fetchLatestKnown(member, gen, signal);
    try {
      let data;
      if (jumpTs != null) {
        // ジャンプ先の少し前から読み込む
        data = await fetchJson(`/api/messages?member=${encodeURIComponent(member)}&before=${jumpTs + 1}&limit=${this.PAGE_SIZE}`, { signal });
      } else if (latestData) {
        data = latestData;
      } else {
        data = await fetchJson(`/api/messages?member=${encodeURIComponent(member)}&limit=${this.PAGE_SIZE}`, { signal });
      }
      if (gen !== this._gen) return; // 待っている間に別の表示に切り替わった
      this.el.innerHTML = "";
      const msgs = data.messages || [];
      if (msgs.length === 0) {
        this.el.innerHTML = `<div class="load-sentinel">メッセージがありません</div>`;
        this.hasMoreOlder = false;
        this.hasMoreNewer = false;
        this._empty = true;
        this._setHasNewer(false);
        return;
      }
      if (msgs.length < this.PAGE_SIZE) {
        this.hasMoreOlder = false;
      }
      this.appendBatch(msgs, "bottom", buildDateSep, buildMessageRow);

      if (jumpTs != null) {
        // ジャンプ指定がある場合、以降のメッセージも少し読み込んでおく。
        // 失敗しても描画済みのジャンプ先は消さない(下へスクロールすれば続きの読み込みで取り直せる)
        try {
          const newer = await fetchJson(`/api/messages?member=${encodeURIComponent(member)}&after=${msgs[msgs.length - 1].ts}&after_id=${msgs[msgs.length - 1].msg_id}&limit=${this.PAGE_SIZE}`, { signal });
          if (gen !== this._gen) return;
          if (newer.messages && newer.messages.length > 0) {
            this.appendBatch(newer.messages, "bottom", buildDateSep, buildMessageRow);
            if (newer.messages.length < this.PAGE_SIZE) this.hasMoreNewer = false;
          } else {
            this.hasMoreNewer = false;
          }
          // 続きが無ければ末尾の行が最新
          this._noteLatest(newer.messages?.length ? newer.messages[newer.messages.length - 1] : msgs[msgs.length - 1], !this.hasMoreNewer);
        } catch (e) {
          if (gen !== this._gen || isAbortError(e)) return;
          console.error(e);
          toast("新しい方のメッセージを読み込めませんでした: " + e.message, true);
        }
        // ジャンプ先の行までスクロール。msg_idが分かっていればそれで一意に
        // 特定する(before=jumpTs+1で取得したバッチの末尾がjumpTsのメッセージ
        // だが、同じ秒に複数メッセージがある場合はts一致だけでは別の
        // メッセージにマッチしうるため)。
        const byId = jumpMsgId != null ? msgs.find((m) => m.msg_id === jumpMsgId) : null;
        const byTs = !byId ? msgs.find((m) => m.ts === jumpTs) : null;
        const jumpMsg = byId || byTs || msgs[msgs.length - 1];
        if (isDevMode()) {
          console.info("[Timeline.loadInitial] jump debug", {
            requestedJumpTs: jumpTs,
            requestedJumpMsgId: jumpMsgId,
            matchedBy: byId ? "msg_id" : (byTs ? "ts" : "fallback-last"),
            resolvedMsgId: jumpMsg.msg_id,
            resolvedTs: jumpMsg.ts,
            msgsCount: msgs.length,
            msgsTsRange: [msgs[0]?.ts, msgs[msgs.length - 1]?.ts],
          });
        }
        requestAnimationFrame(() => this.scrollToMsgId(jumpMsg.msg_id));
      } else {
        this.hasMoreNewer = false; // 最新から読んでいるので「新しい方向」はもうない
        this._noteLatest(msgs[msgs.length - 1], true);
        this._stickToBottom = true;
        requestAnimationFrame(() => { this.el.scrollTop = this.el.scrollHeight; });
      }
      requestAnimationFrame(() => this.updateStickyDateSep());
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return; // 古い要求(切り替えで中断したものを含む)
      console.error(e);
      this.el.innerHTML = `<div class="load-sentinel">読み込みに失敗しました: ${escapeHtml(e.message)}</div>`;
    }
  },

  scrollToMsgId(msgId) {
    const row = this.el.querySelector(`.msg-row[data-msg-id="${CSS.escape(String(msgId))}"]`);
    if (!row) return;
    row.scrollIntoView({ block: "center" });
    const bubble = row.querySelector(".msg-bubble");
    if (bubble) {
      bubble.style.transition = "box-shadow 0.6s";
      const orig = bubble.style.boxShadow;
      bubble.style.boxShadow = "0 0 0 2px var(--selected-border)";
      setTimeout(() => { bubble.style.boxShadow = orig; }, 1200);
    }
    // 画像サムネやvideoのposter画像は非同期で読み込まれるため、
    // scrollIntoView実行時点ではまだ高さが確定しておらず、その後の
    // 読み込み完了でレイアウトシフトが起き、対象行が画面外に押し出される
    // ことがある。読み込み完了(またはタイムアウト)を待って再度centerへ
    // スクロールし直すことで、この分の位置ズレを補正する。
    const resync = () => row.scrollIntoView({ block: "center" });
    const img = row.querySelector("img");
    if (img && !img.complete) {
      img.addEventListener("load", resync, { once: true });
    }
    const video = row.querySelector("video");
    if (video) {
      const posterUrl = video.getAttribute("poster");
      if (posterUrl) {
        // video要素自体はposter画像の読み込み完了を通知するイベントを
        // 持たないため、同じURLをImageでプリロードしてloadを検知する。
        const preloadImg = new Image();
        preloadImg.addEventListener("load", resync, { once: true });
        preloadImg.src = posterUrl;
      }
      // preload="none"のためLazyMediaが実データを読み込むまでmetadataも
      // 取得できない。画面内に入って読み込みが進んだ場合の保険。
      video.addEventListener("loadedmetadata", resync, { once: true });
    }
    // 上記いずれのイベントも発火しなかった場合の最終保険。
    setTimeout(resync, 300);
  },

  // batch: 昇順(古い→新しい)の配列を想定
  appendBatch(msgs, where, buildDateSep, buildMessageRow) {
    const frag = document.createDocumentFragment();
    for (const msg of msgs) {
      const dk = dateKey(msg.ts);
      if (dk !== this._globalLastDateKey) {
        frag.appendChild(buildDateSep(msg.ts));
      }
      const row = buildMessageRow(msg);
      // 検索結果から飛んできた場合は、追加読み込み分の行にも同じ強調をかける
      if (this.highlightTerms.length > 0) {
        const bodyEl = row.querySelector(".msg-body[data-raw-body]");
        if (bodyEl) {
          applyHighlight(bodyEl, applyNicknamePlaceholder(bodyEl.dataset.rawBody), this.highlightTerms);
        }
      }
      frag.appendChild(row);
      this._globalLastDateKey = dk;
    }
    if (where === "bottom") {
      this.el.appendChild(frag);
      this._updateBottomResizeObserver();
    } else {
      this.el.insertBefore(frag, this.el.firstChild);
    }
  },

  onScroll() {
    const el = this.el;
    if (el.scrollTop < 400 && this.hasMoreOlder && !this.loadingOlder) {
      this.loadOlder();
    }
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400 && this.hasMoreNewer && !this.loadingNewer) {
      this.loadNewer();
    }
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
    this._updateScrollBottomBtn();
    // 末尾追従は、上へスクロールしたときだけ外す。画像・動画の読み込みで行が伸びると、
    // ブラウザの位置補正でもスクロールイベントが来て一時的に末尾から離れることがあり、
    // 距離だけで判定すると操作していないのに追従が切れて、開いたときに最下部まで行かない
    const prevTop = this._lastScrollTop;
    this._lastScrollTop = el.scrollTop;
    if (nearBottom) this._stickToBottom = true;
    else if (el.scrollTop < prevTop) this._stickToBottom = false;

    // スクロールが止まっている間は更新不要なので、rAFで1フレームあたり1回に間引く
    if (!this._stickyRafPending) {
      this._stickyRafPending = true;
      requestAnimationFrame(() => {
        this._stickyRafPending = false;
        this.updateStickyDateSep();
      });
    }
  },

  async loadOlder() {
    // 呼び出し時点の世代。import を待つ間に切り替わることもあるので、await より前に取る
    const gen = this._gen;
    const signal = this._signal();
    if (this.loadingOlder) return;
    this.loadingOlder = true;
    const sentinel = ce("div", "load-sentinel");
    try {
      const { buildDateSep, buildMessageRow } = await import("./message-render.js");
      if (gen !== this._gen) return;
      const firstRow = this.el.querySelector(".msg-row");
      if (!firstRow) return;
      const oldestTs = Number(firstRow.dataset.ts);
      // (ts, msg_id) を目印にして、同じ秒のメッセージがページ境界で抜け落ちないようにする
      const oldestId = Number(firstRow.dataset.msgId);
      sentinel.textContent = "過去のメッセージを読み込み中...";
      this.el.insertBefore(sentinel, this.el.firstChild);
      const data = await fetchJson(`/api/messages?member=${encodeURIComponent(this.member)}&before=${oldestTs}&before_id=${oldestId}&limit=${this.PAGE_SIZE}`, { signal });
      if (gen !== this._gen) return; // 別の表示に切り替わった(古い行を混ぜない)
      const msgs = data.messages || [];
      sentinel.remove();
      if (msgs.length === 0) {
        this.hasMoreOlder = false;
        return;
      }
      if (msgs.length < this.PAGE_SIZE) this.hasMoreOlder = false;

      // スクロール位置補正: 挿入前の scrollHeight を記録
      const prevScrollHeight = this.el.scrollHeight;
      const prevScrollTop = this.el.scrollTop;

      // 新しいバッチの最後の日と、今の先頭の日付区切りが同じ日なら、今の先頭の区切りを外す
      // (外さないと、ページの境目が日の途中に来るたびに同じ日付の区切りがその日の途中にもう一度出る)
      const firstEl = this.el.firstElementChild;
      if (firstEl && firstEl.classList.contains("date-sep")
          && firstEl.textContent === formatDateSep(msgs[msgs.length - 1].ts)) {
        firstEl.remove();
      }
      // 日付セパレータ再計算のため、先頭要素の日付を一旦リセットして挿入
      this._globalLastDateKey = null;
      this.appendBatch(msgs, "top", buildDateSep, buildMessageRow);
      // 直後に続く要素との重複日付セパレータを除去
      this._dedupeDateSeps();

      const newScrollHeight = this.el.scrollHeight;
      this.el.scrollTop = prevScrollTop + (newScrollHeight - prevScrollHeight);

      this.trimIfNeeded("bottom", buildDateSep);
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return;
      console.error(e);
      sentinel.textContent = "読み込みに失敗しました";
      setTimeout(() => sentinel.remove(), 2000);
    } finally {
      // 切り替え後の世代の読み込み状態は触らない(reset で下ろし済み。新しい世代の読み込み中かもしれない)
      if (gen === this._gen) this.loadingOlder = false;
    }
  },

  // 追加した件数を返す(何も追加しなかったときは0)。
  // followBottom: 末尾に留まっているなら追加後に末尾へ寄せる。留まっているかは通信開始時ではなく、
  // 行を追加する直前の状態で決める(通信中に上へスクロールした人の位置を動かさないため)
  // 読み込み中に呼ばれたら何もせず0を返す(終わるのを待ちたいときは _newerInFlight を待つ)
  loadNewer(opts = {}) {
    if (this.loadingNewer) return Promise.resolve(0);
    const p = this._loadNewer(opts);
    this._newerInFlight = p;
    return p;
  },

  async _loadNewer({ followBottom = false } = {}) {
    const gen = this._gen;
    const signal = this._signal();
    this.loadingNewer = true;
    try {
      const { buildDateSep, buildMessageRow } = await import("./message-render.js");
      if (gen !== this._gen) return 0;
      const rows = this.el.querySelectorAll(".msg-row");
      if (rows.length === 0) return 0;
      const lastRow = rows[rows.length - 1];
      const newestTs = Number(lastRow.dataset.ts);
      const newestId = Number(lastRow.dataset.msgId);
      const data = await fetchJson(`/api/messages?member=${encodeURIComponent(this.member)}&after=${newestTs}&after_id=${newestId}&limit=${this.PAGE_SIZE}`, { signal });
      if (gen !== this._gen) return 0; // 別の表示に切り替わった(古い行を混ぜない)
      const msgs = data.messages || [];
      // 1ページ分ちょうど届いたときは続きがありうる。最新まで読み込み済みの状態(false)から
      // 取り込み中の追従で呼ばれた場合も、続きを読めるよう true に戻す
      this.hasMoreNewer = msgs.length >= this.PAGE_SIZE;
      if (msgs.length === 0) return 0;
      const follow = followBottom && this._stickToBottom;
      // appendBatch は this._globalLastDateKey (タイムライン末尾の日付) を使うので、
      // 末尾に追記する場合はリセット不要(そのまま続きとして比較される)
      const lastKey = dateKey(Number(lastRow.dataset.ts));
      this._globalLastDateKey = lastKey;
      this.appendBatch(msgs, "bottom", buildDateSep, buildMessageRow);
      // 読み込んだ分だけ基準を進める(続きが無ければ末尾が最新)
      this._noteLatest(msgs[msgs.length - 1], !this.hasMoreNewer);
      if (follow) this.el.scrollTop = this.el.scrollHeight;
      this.trimIfNeeded("top", buildDateSep);
      return msgs.length;
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return 0;
      console.error(e);
      return 0;
    } finally {
      if (gen === this._gen) this.loadingNewer = false;
    }
  },

  // 取り込み中の自動追従用: ユーザーが末尾付近を見ていて、かつ既に最新まで
  // 読み込み済み(hasMoreNewer=false)の場合だけ新着メッセージを取り込む。
  // 過去ログを閲覧中(末尾から離れている)のユーザーの位置を勝手に動かさないため、
  // 条件を満たさない場合は何もしない(通常のloadNewerページングと競合しないよう
  // loadingNewer中もスキップする)。末尾へ寄せるかは行を追加する直前に loadNewer が決めるので、
  // 通信中に上へスクロールした場合はその位置を保つ。
  // 新着が1ページ分を超える場合は、末尾に留まっている間は最新に届くまで続けて読む。
  async refreshIfAtBottom() {
    if (!this.member || !this._stickToBottom || this.hasMoreNewer || this.loadingNewer) return;
    const rows = this.el.querySelectorAll(".msg-row");
    if (rows.length === 0) return;
    const gen = this._gen;
    for (;;) {
      const added = await this.loadNewer({ followBottom: true });
      // 途中で上へスクロールした場合は続きを読まない(hasMoreNewer=true が残るので、
      // 下へスクロールすれば通常のページングで読まれる)
      if (gen !== this._gen || added < this.PAGE_SIZE || !this._stickToBottom) break;
    }
  },

  // 取り込みの途中経過・完了時に呼ぶ。最新まで読み込み済みで末尾を表示中なら、新着を末尾に足して追従する。
  // そうでなければ(過去ログを表示中・ジャンプ先を表示中など)表示も位置も変えず、新着の有無だけ確かめる。
  // 別のタブを開いている間もタイムラインは隠れているだけで位置を保つので、同じ扱いでよい。
  // final: 取り込みの完了時。前回の途中経過で始めた読み込みがまだ終わっていなければ、終わるのを待ってから
  // 判断する(待たないと、その読み込みの後にコミットされた最後の分を取りこぼす。完了後は次の呼び出しが無い)
  async refreshForIngest({ final = false } = {}) {
    if (!this.member) return;
    if (final && this.loadingNewer && this._newerInFlight) {
      const gen = this._gen;
      await this._newerInFlight;
      if (gen !== this._gen) return;
    }
    if (this._stickToBottom && !this.hasMoreNewer && this.el.querySelector(".msg-row")) {
      await this.refreshIfAtBottom();
    } else {
      await this.checkForNewer();
    }
  },

  _dedupeDateSeps() {
    // 連続する date-sep のうち2つ目以降を削除
    const children = Array.from(this.el.children);
    let prevWasSep = false;
    for (const child of children) {
      const isSep = child.classList.contains("date-sep");
      if (isSep && prevWasSep) {
        child.remove();
      }
      prevWasSep = isSep;
    }
    // 同じ日付の区切りが2つ続いたら(間に行があっても)後ろを外す。
    // 行は時刻順に並んでいるので、同じ日付の区切りが2回出るのは常に重複
    const seps = Array.from(this.el.querySelectorAll(".date-sep"));
    for (let i = 1; i < seps.length; i++) {
      if (seps[i].textContent === seps[i - 1].textContent) seps[i].remove();
    }
  },

  // buildDateSep: 間引いた後、先頭の行に日付区切りを付け直すために使う
  trimIfNeeded(side, buildDateSep) {
    const rows = this.el.querySelectorAll(".msg-row");
    if (rows.length <= this.MAX_DOM_ROWS) return;
    const excess = rows.length - this.TRIM_TO;
    if (excess <= 0) return;

    if (side === "bottom") {
      // 下端(新しい方)を間引く。ユーザーが下端付近を見ている場合は間引かない。
      const el = this.el;
      const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (distFromBottom < 800) return;
      let node = el.lastElementChild;
      const toRemove = [];
      let rowCount = 0;
      while (node && rowCount < excess) {
        toRemove.push(node);
        if (node.classList.contains("msg-row")) rowCount++;
        node = node.previousElementSibling;
      }
      for (const n of toRemove) n.remove();
      // ある日の先頭の行で止まると、その日の区切りだけが末尾に残る。残すと、次に新しい方を読んだときに
      // 同じ日の区切りが二重に出るので外す
      while (el.lastElementChild && el.lastElementChild.classList.contains("date-sep")) {
        el.lastElementChild.remove();
      }
      this.hasMoreNewer = true;
      this._updateBottomResizeObserver();
    } else {
      // 上端(古い方)を間引く。ユーザーが上端付近を見ている場合は間引かない。
      const el = this.el;
      if (el.scrollTop < 800) return;
      const prevScrollHeight = el.scrollHeight;
      const prevScrollTop = el.scrollTop;

      let node = el.firstElementChild;
      const toRemove = [];
      let rowCount = 0;
      while (node && rowCount < excess) {
        toRemove.push(node);
        if (node.classList.contains("msg-row")) rowCount++;
        node = node.nextElementSibling;
      }
      for (const n of toRemove) n.remove();
      // 日の途中で止まると、先頭が日付区切りの無い行になり、その範囲では日付の見出しが出なくなる。区切りを付け直す
      const first = el.firstElementChild;
      if (first && first.classList.contains("msg-row") && first.dataset.ts && buildDateSep) {
        el.insertBefore(buildDateSep(Number(first.dataset.ts)), first);
      }
      this.hasMoreOlder = true;

      const newScrollHeight = el.scrollHeight;
      el.scrollTop = prevScrollTop - (prevScrollHeight - newScrollHeight);
    }
  },

  // 「最新へ」ボタン。最新ページを取得し、成功してから表示を入れ替えて末尾へ移動する
  // (先に表示を消すと、取得に失敗したときに読んでいた位置が失われる)。
  // 失敗したら位置もボタンの表示もそのままにし、もう一度押せるようにする。取得中に押しても取得を重ねない
  async scrollToBottomAndResync() {
    if (!this.member || this._loadingLatest) return;
    const member = this.member;
    const gen = this._gen;
    const btn = qs("#scrollBottomBtn");
    this._loadingLatest = true;
    btn.setAttribute("aria-busy", "true");
    try {
      const data = await fetchJson(`/api/messages?member=${encodeURIComponent(member)}&limit=${this.PAGE_SIZE}`, { signal: this._signal() });
      if (gen !== this._gen) return; // 取得中に別のメンバー・別の位置へ移った
      // 新着ありは、loadInitial が最新を基準にした時点で下ろされる
      await this.loadInitial(member, null, null, data);
    } catch (e) {
      if (gen !== this._gen || isAbortError(e)) return;
      console.error(e);
      toast("最新のメッセージを読み込めませんでした: " + e.message, true);
    } finally {
      this._loadingLatest = false;
      btn.removeAttribute("aria-busy");
    }
  },

  // 「最新へ」ボタンの表示を、新着の有無と位置に合わせる。
  // 新着が無ければ末尾付近では隠す。新着があれば、読み込み済みの範囲の末尾にいても表示を続ける
  // (ジャンプ先のページの末尾などでも新着に気づけるように。実際の最新を読み込めば新着ありは下りる)
  _updateScrollBottomBtn() {
    const btn = qs("#scrollBottomBtn");
    const el = this.el;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 200;
    btn.classList.toggle("hidden", !this.member || (nearBottom && !this.hasNewer));
    // 文言はスクロールのたびに書き換えず、新着の有無が変わったときだけ更新する
    if (btn.classList.contains("has-newer") === this.hasNewer && btn.dataset.labelled) return;
    btn.dataset.labelled = "1";
    btn.classList.toggle("has-newer", this.hasNewer);
    btn.textContent = this.hasNewer ? "新着あり ↓" : "↓";
    btn.setAttribute("aria-label", this.hasNewer ? "新着メッセージがあります。最新のメッセージへ" : "最新のメッセージへ");
    btn.title = this.hasNewer ? "新着あり" : "最新へ";
  },
};
