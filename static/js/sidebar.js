"use strict";
/* ==========================================================================
   サイドバー (メンバー一覧)
   ========================================================================== */
import { qs, ce, fetchJson, toast, isDevMode, formatLastTs, makeKeyboardClickable, isImeComposing } from "./utils.js";

const KANJI_DIGITS = { "一": 1, "二": 2, "三": 3, "四": 4, "五": 5, "六": 6, "七": 7, "八": 8, "九": 9, "十": 10 };

// グループ名から"◯期生"の期生番号を抽出する。漢数字(一〜十)・算用数字の両方に対応。
// 該当パターンが無ければnullを返す。
export function extractGeneration(groupName) {
  const arabicMatch = groupName.match(/(\d+)\s*期生/);
  if (arabicMatch) return Number(arabicMatch[1]);
  const kanjiMatch = groupName.match(/([一二三四五六七八九十])期生/);
  if (kanjiMatch) return KANJI_DIGITS[kanjiMatch[1]] ?? null;
  return null;
}

// メンバー名の絞り込み用に文字列をそろえる。全角・半角(NFKC)、大文字・小文字、
// カタカナ・ひらがなの違いと空白を無視する
export function normalizeForFilter(s) {
  return (s || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[ァ-ヶ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
}

const OTHER_GROUP = "その他";

// グループの並び: 「その他」は最後、"◯期生"を含む場合は期生番号の昇順、それ以外は文字列比較
function compareGroups(a, b) {
  if (a === b) return 0; // 絞り込みではメンバーごとに比べるので、同じグループどうしも来る
  if (a === OTHER_GROUP) return 1;
  if (b === OTHER_GROUP) return -1;
  const genA = extractGeneration(a);
  const genB = extractGeneration(b);
  if (genA !== null && genB !== null) return genA - genB;
  if (genA !== null) return -1;
  if (genB !== null) return 1;
  return a.localeCompare(b, "ja");
}

export const Sidebar = {
  threads: [],
  selectedMember: null,
  hiddenMembers: new Set(), // サイドバー一覧から隠すメンバー (user.dbに永続化)
  editMode: false,          // 「表示設定」ON中は非表示メンバーも薄く表示し、目アイコンで切替できる
  memberOrder: [],          // 手動で決めた並び順 (user.dbに永続化)。未収載は名前順で後ろに続く
  _dragMember: null,        // ドラッグ中のメンバー名
  _dropped: false,          // 一覧内でdropされたか(falseのままdragendならキャンセル)
  _renderPending: false,    // ドラッグ中に届いた一覧の更新(ドラッグが終わってから描き直す)
  filterText: "",           // メンバー名の絞り込み(空なら絞り込まない)

  // 狭いウィンドウでの折りたたみ。CSS の @media (max-width: 760px) と合わせる
  NARROW_QUERY: "(max-width: 760px)",
  drawerOpen: false,
  _narrowMql: null,

  init() {
    qs("#memberEditBtn").addEventListener("click", () => this.toggleEditMode());
    this._initDrawer();
    this._initFilter();

    // 一覧のどこで離しても「確定」として扱う。行の上でしかdropを受け付けないと、
    // ドラッグ中の行自身(移動済みでカーソルの真下にある)や行間で離したときに
    // キャンセル扱いになり、並び替えが戻ってしまうため。
    const list = qs("#memberList");
    list.addEventListener("dragover", (e) => {
      if (this._dragMember != null) e.preventDefault();
    });
    list.addEventListener("drop", (e) => {
      if (this._dragMember == null) return;
      e.preventDefault();
      this._dropped = true;
    });
  },

  // 非表示メンバー一覧をサーバから取得する。失敗しても一覧表示自体は
  // 続けたいので、例外は握りつぶして「非表示なし」として扱う。
  async loadHiddenMembers() {
    try {
      const data = await fetchJson("/api/hidden-members");
      this.hiddenMembers = new Set(data.members || []);
    } catch (e) {
      console.error(e);
      this.hiddenMembers = new Set();
    }
  },

  // 並び順をサーバから取得する。失敗しても一覧表示は続けたいので、
  // 例外は握りつぶして「並び順の指定なし(=名前順)」として扱う。
  async loadMemberOrder() {
    try {
      const data = await fetchJson("/api/member-order");
      this.memberOrder = data.members || [];
    } catch (e) {
      console.error(e);
      this.memberOrder = [];
    }
  },

  // 並び順の中での位置。未収載(新規メンバー等)は末尾扱いにして、
  // 既存の並びが新着で崩れないようにする。
  _orderIndex(member) {
    const i = this.memberOrder.indexOf(member);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  },

  toggleEditMode() {
    this.editMode = !this.editMode;
    qs("#memberEditBtn").classList.toggle("active", this.editMode);
    qs("#memberEditBtn").textContent = this.editMode ? "完了" : "表示設定";
    this.render();
  },

  async setHidden(member, hidden) {
    // 先にローカル状態を更新して即座に再描画し、通信は裏で行う(体感速度優先)。
    // 失敗した場合は元に戻して知らせる。
    if (hidden) this.hiddenMembers.add(member);
    else this.hiddenMembers.delete(member);
    this.render();
    try {
      await fetchJson("/api/hidden-members", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ member, hidden }),
      });
    } catch (e) {
      console.error(e);
      if (hidden) this.hiddenMembers.delete(member);
      else this.hiddenMembers.add(member);
      this.render();
      toast("表示設定の保存に失敗しました: " + e.message, true);
    }
  },

  async load({ silent = false } = {}) {
    if (!silent) qs("#memberListLoading").classList.remove("hidden");
    // 調査用: /api/threads の所要時間をコンソールで確認できるようにする
    // (取り込み中はSQLiteロック待ち等で遅くなりうるため)。
    const _t0 = performance.now();
    try {
      const data = await fetchJson("/api/threads");
      const _elapsed = performance.now() - _t0;
      if (isDevMode() && _elapsed > 1000) {
        console.warn(`[Sidebar.load] /api/threads took ${Math.round(_elapsed)}ms (silent=${silent})`);
      }
      const next = data || [];
      // silent時(取り込み中のバックグラウンドポーリング)は、内容が前回と同じなら
      // render()を呼ばない。renderは一覧DOMを丸ごと作り直すため、変化が無いのに
      // 毎回呼ぶとちらつきやスクロール位置のリセットにつながるため。
      if (silent && this._sameThreads(next)) {
        if (isDevMode()) {
          console.debug(`[Sidebar.load] silent poll: server returned ${next.length} threads (unchanged)`);
        }
        return;
      }
      if (silent && isDevMode()) {
        console.info(`[Sidebar.load] silent poll: threads ${this.threads.length} -> ${next.length}`);
      }
      this.threads = next;
      if (silent && this._dragMember != null) {
        // ドラッグ中に一覧を作り直すと、ドラッグ中の行が DOM から消えて dragend が届かず、
        // 並び順も保存されない。ドラッグが終わってから描き直す
        this._renderPending = true;
        return;
      }
      this.render();
    } catch (e) {
      console.error(e);
      if (silent) return; // バックグラウンド更新の失敗は静かに無視する
      qs("#memberListLoading").textContent = "読み込みに失敗しました";
      toast("メンバー一覧の取得に失敗しました: " + e.message, true);
      return;
    }
    if (!silent) qs("#memberListLoading").classList.add("hidden");
  },

  _sameThreads(next) {
    if (next.length !== this.threads.length) return false;
    for (let i = 0; i < next.length; i++) {
      const a = this.threads[i], b = next[i];
      if (a.member !== b.member || a.group !== b.group || a.count !== b.count || a.last_ts !== b.last_ts) {
        return false;
      }
    }
    return true;
  },

  render() {
    const el = qs("#memberList");
    el.innerHTML = "";

    // 編集モード中は非表示メンバーも(薄く)出して切り替えられるようにし、
    // 通常時は一覧から除外する。
    const visibleThreads = this.editMode
      ? this.threads
      : this.threads.filter((t) => !this.hiddenMembers.has(t.member));

    this.renderHiddenCount();

    if (this.filterText) {
      this._renderFiltered(el, visibleThreads);
      return;
    }

    const groups = new Map(); // groupName -> [thread]
    for (const t of visibleThreads) {
      const g = t.group || OTHER_GROUP;
      if (!groups.has(g)) groups.set(g, []);
      groups.get(g).push(t);
    }

    // グループ名でソート(「その他」は最後)、"◯期生"を含む場合は期生番号の昇順、
    // それ以外は文字列比較にフォールバックする。
    const groupNames = Array.from(groups.keys()).sort(compareGroups);

    for (const g of groupNames) {
      const heading = ce("div", "group-heading");
      heading.textContent = g;
      el.appendChild(heading);

      // 手動で並び替えた順を優先し、指定の無いメンバーは名前順で後ろに続ける
      // (last_ts降順だと新着のたびに順序が入れ替わってしまうため)。
      const members = groups.get(g).sort((a, b) => {
        const ia = this._orderIndex(a.member);
        const ib = this._orderIndex(b.member);
        if (ia !== ib) return ia - ib;
        return a.member.localeCompare(b.member, "ja");
      });
      for (const t of members) {
        el.appendChild(this.buildMemberItem(t));
      }
    }

    if (visibleThreads.length === 0) {
      const hint = ce("div", "hint");
      hint.textContent = this.threads.length === 0
        ? "メンバーがいません（インデックス未実行、または実行中）"
        : "表示中のメンバーがいません（「表示設定」から戻せます）";
      el.appendChild(hint);
    }
  },

  // --- メンバー名の絞り込み -------------------------------------------------
  // 名前の一部で、グループや期をまたいで候補を絞る。絞り込み中は見出しを出さず一列に並べ、
  // 空にすると設定済みの並び順(グループ別)に戻る
  _initFilter() {
    const input = qs("#memberFilterInput");
    input.addEventListener("input", () => this.setFilter(input.value));
    input.addEventListener("keydown", (e) => {
      if (isImeComposing(e)) return; // 日本語入力の変換中のキーは入力欄に任せる
      if (e.key === "Escape" && input.value) {
        // 入力があれば消すだけにする(狭いウィンドウの一覧を閉じる Esc とは分ける)
        e.stopPropagation();
        input.value = "";
        this.setFilter("");
      } else if (e.key === "Enter") {
        // 先頭の候補を選ぶ
        const first = qs("#memberList .member-item");
        if (this.filterText && first) {
          e.preventDefault();
          first.click();
        }
      } else if (e.key === "ArrowDown") {
        const first = qs("#memberList .member-item");
        if (first) {
          e.preventDefault();
          first.focus();
        }
      }
    });
  },

  setFilter(text) {
    const next = normalizeForFilter(text);
    if (next === this.filterText) return;
    this.filterText = next;
    this.render();
    qs("#sidebar").scrollTop = 0;
  },

  _renderFiltered(el, threads) {
    const q = this.filterText;
    // 名前の先頭が一致するものを前に、その中は設定済みの並び(グループ順 → 並び順 → 名前)
    const matched = threads
      .map((t) => ({ t, pos: normalizeForFilter(t.member).indexOf(q) }))
      .filter((x) => x.pos >= 0)
      .sort((a, b) => {
        const pa = a.pos === 0 ? 0 : 1, pb = b.pos === 0 ? 0 : 1;
        if (pa !== pb) return pa - pb;
        const g = compareGroups(a.t.group || OTHER_GROUP, b.t.group || OTHER_GROUP);
        if (g !== 0) return g;
        const ia = this._orderIndex(a.t.member), ib = this._orderIndex(b.t.member);
        if (ia !== ib) return ia - ib;
        return a.t.member.localeCompare(b.t.member, "ja");
      });

    const heading = ce("div", "group-heading");
    heading.textContent = matched.length > 0 ? `絞り込み: ${matched.length}人` : "絞り込み";
    el.appendChild(heading);
    for (const { t } of matched) el.appendChild(this.buildMemberItem(t));
    if (matched.length === 0) {
      const hint = ce("div", "hint");
      hint.textContent = "一致するメンバーがいません";
      el.appendChild(hint);
    }
  },

  // 非表示にしているメンバー数をツールバーに出す。0件なら何も出さない。
  renderHiddenCount() {
    const el = qs("#sidebarHiddenCount");
    const count = this.hiddenMembers.size;
    el.textContent = count > 0 ? `${count}人を非表示中` : "";
    el.classList.toggle("hidden", count === 0);
  },

  // ドラッグ&ドロップで並び替える(「表示設定」モード中のみ)。
  // HTML5のdrag APIを使い、ドラッグ中の行を「今どの行の上にいるか」に応じて
  // DOM上で直接移動させる。確定(drop/dragend)時にDOMの並びを読み取って保存する。
  _attachDragHandlers(item, member) {
    item.draggable = true;

    item.addEventListener("dragstart", (e) => {
      this._dragMember = member;
      this._dropped = false;
      item.classList.add("dragging");
      e.dataTransfer.effectAllowed = "move";
      // Firefoxはこれを設定しないとドラッグが開始されない
      e.dataTransfer.setData("text/plain", member);
    });

    item.addEventListener("dragend", async () => {
      item.classList.remove("dragging");
      this._dragMember = null;
      if (this._dropped) {
        await this.saveOrderFromDom();
      } else {
        // Escや一覧の外で離した場合はキャンセル。dragover中にDOMを動かして
        // いるので、保存済みの並びで描き直して元に戻す。
        this.render();
        this._renderPending = false;
      }
      if (this._renderPending) {
        // ドラッグ中に届いた一覧の更新を反映する(並び順は保存済みの memberOrder を使う)
        this._renderPending = false;
        this.render();
      }
    });

    item.addEventListener("dragover", (e) => {
      if (this._dragMember == null || this._dragMember === member) return;
      const dragging = qs("#memberList").querySelector(".member-item.dragging");
      if (!dragging) return;
      // グループをまたぐ並び替えはしない(見出しの意味が壊れるため)
      if (dragging.dataset.group !== item.dataset.group) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";

      // カーソルが行の上半分なら前へ、下半分なら後ろへ差し込む
      const rect = item.getBoundingClientRect();
      const before = (e.clientY - rect.top) < rect.height / 2;
      const parent = item.parentElement;
      if (before) parent.insertBefore(dragging, item);
      else parent.insertBefore(dragging, item.nextSibling);
    });

    // dropの受け付けは #memberList 側(init)でまとめて行う。
    // 並びの反映はdragover時点で済んでいる。
  },

  // 現在のDOMの並びを読み取ってサーバへ保存する。
  // 表示されていないメンバー(非表示・別グループ)の並びも失わないよう、
  // 既存のmemberOrderと突き合わせて全体の順序を組み立て直す。
  async saveOrderFromDom() {
    const el = qs("#memberList");
    const shown = Array.from(el.querySelectorAll(".member-item")).map((x) => x.dataset.member);
    if (shown.length === 0) return;

    // 画面に出ている分は今の見た目の順、出ていない分は元の相対順を保つ。
    // まだ並び順に載っていないメンバー(初回の非表示メンバー等)も名前順で
    // 拾っておく。ここで漏らすと、次に表示されたとき末尾送りになるため。
    const shownSet = new Set(shown);
    const known = new Set([...shown, ...this.memberOrder]);
    const unlisted = this.threads
      .map((t) => t.member)
      .filter((m) => !known.has(m))
      .sort((a, b) => a.localeCompare(b, "ja"));
    const rest = this.memberOrder.filter((m) => !shownSet.has(m));
    const next = [...shown, ...rest, ...unlisted];

    if (next.length === this.memberOrder.length &&
        next.every((m, i) => m === this.memberOrder[i])) {
      return; // 並びが変わっていない(ドラッグせずに離した等)
    }

    const prev = this.memberOrder;
    this.memberOrder = next;
    try {
      await fetchJson("/api/member-order", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ members: next }),
      });
    } catch (e) {
      console.error(e);
      this.memberOrder = prev;
      this.render();
      toast("並び順の保存に失敗しました: " + e.message, true);
    }
  },

  buildMemberItem(t) {
    const item = ce("div", "member-item");
    item.dataset.member = t.member;
    item.dataset.group = t.group || "その他";
    if (t.member === this.selectedMember) item.classList.add("selected");

    const isHidden = this.hiddenMembers.has(t.member);
    if (isHidden) item.classList.add("is-hidden-member");

    const avatar = ce("div", "member-avatar");
    avatar.textContent = (t.member || "?").slice(0, 1);

    const meta = ce("div", "member-meta");
    const name = ce("div", "member-name");
    name.textContent = t.member;
    const sub = ce("div", "member-sub");
    const count = ce("span");
    count.textContent = `${t.count}件`;
    const last = ce("span");
    last.textContent = t.last_ts ? formatLastTs(t.last_ts) : "-";
    sub.appendChild(count);
    sub.appendChild(last);

    meta.appendChild(name);
    meta.appendChild(sub);
    item.appendChild(avatar);
    item.appendChild(meta);

    if (this.editMode) {
      // 「表示設定」中のみ並び替えできるようにする(通常時の誤ドラッグを防ぐ)。
      // 絞り込み中は並び替えない(一部だけ並んだ順で保存すると、全体の並び順が崩れるため)
      if (!this.filterText) {
        this._attachDragHandlers(item, t.member);

        const handle = ce("span", "member-drag-handle");
        handle.textContent = "⠿";
        handle.title = "ドラッグして並び替え";
        item.insertBefore(handle, item.firstChild);
      }

      const hideBtn = ce("button", "member-hide-btn");
      hideBtn.type = "button";
      hideBtn.textContent = isHidden ? "🚫" : "👁";
      hideBtn.title = isHidden ? "サイドバーに表示する" : "サイドバーから隠す";
      hideBtn.addEventListener("click", (e) => {
        // 行クリック(メンバー選択)を誘発させない
        e.stopPropagation();
        this.setHidden(t.member, !isHidden);
      });
      item.appendChild(hideBtn);
    }

    item.addEventListener("click", async () => {
      const { App } = await import("./app.js");
      App.selectMember(t.member);
    });
    // キーボードでも選べるようにする(Tab で移動、Enter / Space で選択)
    makeKeyboardClickable(item, `${t.member} (${t.count}件)`);
    if (t.member === this.selectedMember) item.setAttribute("aria-current", "true");
    return item;
  },

  setSelected(member) {
    this.selectedMember = member;
    qs("#memberList").querySelectorAll(".member-item").forEach((el) => {
      const sel = el.dataset.member === member;
      el.classList.toggle("selected", sel);
      if (sel) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
    });
    this._updateToggleLabel();
    // 狭いウィンドウで一覧から選んだら閉じる。キーボードで選んだときは、
    // 隠れる一覧にフォーカスを残さないよう開くボタンへ戻す
    this.closeDrawer({ restoreFocus: qs("#sidebar").contains(document.activeElement) });
  },

  // --- 狭いウィンドウでの折りたたみ ------------------------------------------
  // 一覧は本文の上に重ねて開く。選択中のメンバー名のボタン(#memberToggleBtn)で開閉し、
  // メンバーを選ぶ・背景を押す・Esc で閉じる。広いウィンドウでは常に表示し、開閉の状態は使わない
  _initDrawer() {
    this._narrowMql = window.matchMedia(this.NARROW_QUERY);
    qs("#memberToggleBtn").addEventListener("click", () => {
      if (this.drawerOpen) this.closeDrawer({ restoreFocus: true });
      else this.openDrawer();
    });
    qs("#sidebarBackdrop").addEventListener("click", () => this.closeDrawer({ restoreFocus: true }));
    // 広げたら開閉の状態を下ろす(本文の操作を止めたままにしない)
    this._narrowMql.addEventListener("change", () => {
      if (!this._narrowMql.matches) this.closeDrawer();
    });
    this._updateToggleLabel();
  },

  isNarrow() {
    return !!(this._narrowMql && this._narrowMql.matches);
  },

  openDrawer() {
    if (!this.isNarrow() || this.drawerOpen) return;
    this.drawerOpen = true;
    qs("#body").classList.add("sidebar-open");
    qs("#memberToggleBtn").setAttribute("aria-expanded", "true");
    qs("#memberToggleBtn").title = "メンバー一覧を閉じる";
    // 開いている間は背後の本文を操作できないようにする(Tab で一覧の外へ出ない)
    qs("#main").inert = true;
    // 選択中のメンバー(無ければ先頭)にフォーカスを移し、見える位置へ
    const target = qs("#memberList .member-item.selected") || qs("#memberList .member-item") || qs("#memberEditBtn");
    if (target) {
      target.focus();
      target.scrollIntoView({ block: "nearest" });
    }
  },

  // 閉じたら true を返す(開いていなければ何もしない)
  closeDrawer({ restoreFocus = false } = {}) {
    if (!this.drawerOpen) return false;
    this.drawerOpen = false;
    qs("#body").classList.remove("sidebar-open");
    qs("#main").inert = false;
    const btn = qs("#memberToggleBtn");
    btn.setAttribute("aria-expanded", "false");
    btn.title = "メンバー一覧を開く";
    if (restoreFocus && this.isNarrow()) btn.focus();
    return true;
  },

  _updateToggleLabel() {
    const name = qs("#memberToggleName");
    if (name) name.textContent = this.selectedMember || "メンバーを選択";
  },
};
