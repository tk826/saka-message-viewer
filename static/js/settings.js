"use strict";
/* ==========================================================================
   設定 (メッセージ保存フォルダの指定)
   ========================================================================== */
import { qs, ce, fetchJson, fetchWithTimeout, MUTATION_TIMEOUT_MS, toast, setDevMode, isImeComposing } from "./utils.js";
import { Sidebar } from "./sidebar.js";
import { Reindex } from "./reindex.js";
import { Timeline } from "./timeline.js";

export const Settings = {
  configured: false,
  TABS: ["folder", "display", "reindex", "danger"],

  init() {
    qs("#settingsBtn").addEventListener("click", () => this.open());
    qs("#settingsCloseBtn").addEventListener("click", () => this.close());
    qs("#settingsSaveBtn").addEventListener("click", () => this.save());
    qs("#settingsRootInput").addEventListener("keydown", (e) => {
      // 日本語のフォルダ名を入力中の、変換を確定する Enter では保存しない
      if (e.key === "Enter" && !isImeComposing(e)) this.save();
    });
    // 選択を求めたときのフォルダから書き換えたら、選択欄は引っ込める(保存し直すと改めて尋ねる)
    qs("#settingsRootInput").addEventListener("input", () => this.hideRootChoice());
    qs("#settingsRelocateBtn").addEventListener("click", () => this.save("relocate"));
    qs("#settingsReplaceBtn").addEventListener("click", () => {
      const ok = window.confirm(
        "DB・サムネイル・お気に入り・コメント・表示設定をすべて削除してから、新しいフォルダを取り込みます。この操作は元に戻せません。実行しますか？"
      );
      if (ok) this.save("replace");
    });
    qs("#settingsChoiceCancelBtn").addEventListener("click", () => this.hideRootChoice());
    qs("#settingsReindexBtn").addEventListener("click", () => this.startFullReindex());
    qs("#settingsDeleteMemberBtn").addEventListener("click", () => this.deleteMember());
    qs("#settingsResetBtn").addEventListener("click", () => this.reset());

    for (const btn of document.querySelectorAll(".settings-tab")) {
      btn.addEventListener("click", () => this.switchTab(btn.dataset.tab));
    }
  },

  switchTab(tab) {
    for (const name of this.TABS) {
      const isActive = name === tab;
      qs(`.settings-tab[data-tab="${name}"]`).classList.toggle("active", isActive);
      qs(`#settingsTab${name.charAt(0).toUpperCase()}${name.slice(1)}`).classList.toggle("hidden", !isActive);
    }
  },

  async checkOnStartup() {
    try {
      const data = await fetchJson("/api/settings");
      this.configured = !!data.configured;
      setDevMode(data.is_dev);
      if (data.root) qs("#settingsRootInput").value = data.root;
      if (!this.configured) {
        this.open(true);
      }
    } catch (e) {
      console.error(e);
    }
  },

  isOpen() {
    return !qs("#settingsModal").classList.contains("hidden");
  },

  // Esc で閉じる。保存先が未設定で閉じられないときは何もしない(案内のトーストも出さない)
  closeByEscape() {
    if (this.isOpen() && this.configured) this.close();
  },

  open(forced = false) {
    qs("#settingsError").classList.add("hidden");
    this.hideRootChoice();
    // 閉じたときに、開く前のフォーカス位置(設定ボタンなど)へ戻す
    this._returnFocus = document.activeElement;
    qs("#settingsModal").classList.remove("hidden");
    qs("#settingsCloseBtn").classList.toggle("hidden", forced && !this.configured);
    this.switchTab("folder");
    for (const name of ["display", "reindex", "danger"]) {
      qs(`.settings-tab[data-tab="${name}"]`).disabled = !this.configured;
    }
    if (this.configured) {
      this.fillMemberOptions();
      this.fillDeleteMemberOptions();
      // ffmpegは後から配置されうるので、開くたびに最新の状態を取り直す
      this.refreshFfmpegStatus();
    }
    // キーボードで操作できるよう、モーダル内に移す
    qs("#settingsRootInput").focus();
  },

  async refreshFfmpegStatus() {
    const statusEl = qs("#settingsFfmpegStatus");
    const helpEl = qs("#settingsFfmpegHelp");
    try {
      const data = await fetchJson("/api/settings");
      if (data.ffmpeg_available) {
        statusEl.textContent = `利用可能: ${data.ffmpeg_path}`;
        helpEl.classList.add("hidden");
      } else {
        statusEl.textContent = "未検出のため、動画のサムネイルは作成されません。";
        helpEl.classList.remove("hidden");
      }
    } catch (e) {
      console.error(e);
      statusEl.textContent = "状態を取得できませんでした";
      helpEl.classList.add("hidden");
    }
  },

  // 取り込みタブのメンバー選択肢を、サイドバーが持っている一覧から作る。
  // 選択中のメンバーがいれば初期選択にしておく。
  fillMemberOptions() {
    const sel = qs("#settingsReindexMember");
    const prev = sel.value;
    sel.innerHTML = "";
    const allOpt = ce("option");
    allOpt.value = "";
    allOpt.textContent = "全メンバー";
    sel.appendChild(allOpt);
    for (const t of Sidebar.threads) {
      const opt = ce("option");
      opt.value = t.member;
      opt.textContent = t.member;
      sel.appendChild(opt);
    }
    const preferred = prev || Sidebar.selectedMember || "";
    if ([...sel.options].some((o) => o.value === preferred)) sel.value = preferred;
  },

  // 初期化タブのメンバー削除選択肢を、サイドバーが持っている一覧から作る。
  // 取り込みタブと異なり「全メンバー」の選択肢は置かない
  // (全削除は別セクションのリセットボタンで行うため、誤操作を避ける)。
  fillDeleteMemberOptions() {
    const sel = qs("#settingsDeleteMember");
    const prev = sel.value;
    sel.innerHTML = "";
    for (const t of Sidebar.threads) {
      const opt = ce("option");
      opt.value = t.member;
      opt.textContent = t.member;
      sel.appendChild(opt);
    }
    const preferred = prev || Sidebar.selectedMember || "";
    if ([...sel.options].some((o) => o.value === preferred)) sel.value = preferred;
  },

  close() {
    if (!this.configured) {
      toast("先にメッセージ保存フォルダを設定してください", true);
      return;
    }
    qs("#settingsModal").classList.add("hidden");
    const back = this._returnFocus;
    this._returnFocus = null;
    if (back && typeof back.focus === "function" && document.contains(back)) back.focus();
  },

  // 環境変数 MSGVIEWER_ROOT で保存先を上書きしているときの注意(次の起動で環境変数の値に戻る)。
  warnEnvOverride(data) {
    if (data && data.root_env_override) {
      toast("環境変数 MSGVIEWER_ROOT が設定されているため、次の起動ではその値が保存先になります。", true);
    }
  },

  // 取り込み済みのデータがある状態で別のフォルダを保存しようとしたときに、引き継ぐか初期化するかを選んでもらう。
  // data: 409 mode_required の応答(members_total, members_found)
  showRootChoice(data) {
    const total = data.members_total ?? 0;
    const found = data.members_found ?? 0;
    const lines = [
      `現在とは別のフォルダです。新しいフォルダには、取り込み済みのメンバー${total}人のうち${found}人がいます。`,
    ];
    if (found === 0) lines.push("取り込み済みのメンバーが1人もいないため、別のデータの可能性が高いです。");
    lines.push(
      "",
      "・引き継ぐ: 同じデータを移した場合。お気に入り・コメントを残したまま全期間を取り込み直します。新しいフォルダに無いメッセージは「見つかりません」と表示されます。",
      "・初期化して切り替える: 別のデータの場合。DB・お気に入り・コメント・表示設定をすべて削除してから取り込みます（元に戻せません）。"
    );
    qs("#settingsRootChoiceText").textContent = lines.join("\n");
    qs("#settingsRootChoice").classList.remove("hidden");
    qs("#settingsSaveBtn").classList.add("hidden");
    qs("#settingsRelocateBtn").focus();
  },

  hideRootChoice() {
    qs("#settingsRootChoice").classList.add("hidden");
    qs("#settingsSaveBtn").classList.remove("hidden");
  },

  // mode: 別のフォルダに変えるときの扱い(null: 尋ねる / "relocate": 引き継ぐ / "replace": 初期化して切り替える)
  async save(mode = null) {
    const input = qs("#settingsRootInput");
    const root = input.value.trim();
    const errEl = qs("#settingsError");
    errEl.classList.add("hidden");
    if (!root) {
      errEl.textContent = "フォルダパスを入力してください";
      errEl.classList.remove("hidden");
      return;
    }
    const btns = ["#settingsSaveBtn", "#settingsRelocateBtn", "#settingsReplaceBtn", "#settingsChoiceCancelBtn"].map((s) => qs(s));
    for (const b of btns) b.disabled = true;
    try {
      const res = await fetchWithTimeout("/api/settings", {
        timeoutMs: MUTATION_TIMEOUT_MS,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(mode ? { root, mode } : { root }),
      });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409 && data.status === "mode_required") {
        this.showRootChoice(data);
        return;
      }
      if (res.status === 409) {
        // 取り込み・メンバー削除・初期化の最中は保存先を変えられない(保存はされていない)
        throw new Error("取り込み・削除・初期化の実行中は保存先を変更できません。終わってからもう一度保存してください");
      }
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}`);
      }
      this.configured = true;
      this.hideRootChoice();
      if (mode === "replace") {
        // お気に入り・表示設定なども消えたので、画面ごと読み直す(取り込みの進捗は読み直した画面が表示する)
        this.close();
        toast("初期化して保存先フォルダを切り替えました。取り込みを開始します。");
        if (data.root_env_override) this.warnEnvOverride(data);
        setTimeout(() => location.reload(), data.root_env_override ? 2500 : 600);
        return;
      }
      this.close();
      this.warnEnvOverride(data);
      if (data.index_started === false) {
        // 別の取り込み・削除・初期化の最中で、今回の取り込みは始まっていない
        // 実行中の処理があれば poll がその進捗を表示する
        toast("保存先フォルダを設定しました。実行中の処理が終わってから「更新」で取り込んでください。");
      } else {
        toast(data.index_mode === "full"
          ? "保存先フォルダを変更しました。全期間の取り込みを開始します。"
          : "保存先フォルダを設定しました。取り込みを開始します。");
        Reindex.showRunning({ phase: "scanning", message: "取り込みを開始しています..." });
        Reindex.startActivePolling();
      }
      Reindex.poll();
      await Sidebar.load();
    } catch (e) {
      console.error(e);
      errEl.textContent = e.message;
      errEl.classList.remove("hidden");
    } finally {
      for (const b of btns) b.disabled = false;
    }
  },

  async startFullReindex() {
    const errEl = qs("#settingsReindexError");
    errEl.classList.add("hidden");

    const member = qs("#settingsReindexMember").value;
    const target = member || "全メンバー";
    const ok = window.confirm(
      `${target}の全期間を取り込み直します。件数によっては時間がかかります。実行しますか？`
    );
    if (!ok) return;

    const btn = qs("#settingsReindexBtn");
    btn.disabled = true;
    try {
      const params = new URLSearchParams({ mode: "full" });
      if (member) params.set("member", member);
      const res = await fetchWithTimeout(`/api/reindex?${params}`, { method: "POST" });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        throw new Error("すでに取り込みが実行中です");
      }
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);
      this.close();
      toast(`${target}の全期間取り込みを開始しました`);
      Reindex.showRunning({ phase: "scanning", message: "取り込みを開始しています..." });
      Reindex.startActivePolling();
      Reindex.poll();
    } catch (e) {
      console.error(e);
      errEl.textContent = e.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  },

  async deleteMember() {
    const errEl = qs("#settingsDeleteMemberError");
    errEl.classList.add("hidden");

    const member = qs("#settingsDeleteMember").value;
    if (!member) {
      errEl.textContent = "削除するメンバーを選択してください";
      errEl.classList.remove("hidden");
      return;
    }

    const ok = window.confirm(
      `${member} のメッセージ・サムネイル・お気に入り・コメントをDBから削除します。この操作は元に戻せません。実行しますか？`
    );
    if (!ok) return;

    const btn = qs("#settingsDeleteMemberBtn");
    btn.disabled = true;
    try {
      const res = await fetchWithTimeout(`/api/members/${encodeURIComponent(member)}`, { method: "DELETE", timeoutMs: MUTATION_TIMEOUT_MS });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        throw new Error("取り込み中は削除できません。完了後にもう一度お試しください");
      }
      if (!res.ok) throw new Error(data.detail || `HTTP ${res.status}`);

      toast(`${member} を削除しました`);
      this.close();

      await Sidebar.load();
      this.fillMemberOptions();
      this.fillDeleteMemberOptions();
      // 削除したメンバーを表示中だった場合はタイムラインを未選択状態に戻す。
      // 一覧の再読み込みを待つ間に別のメンバーが選ばれていたら、そちらの表示は消さない
      if (Sidebar.selectedMember === member) {
        Sidebar.setSelected(null); // 狭いウィンドウの「メンバーを選択」ボタンの表示も戻す
        Timeline.clear();
      }
    } catch (e) {
      console.error(e);
      errEl.textContent = e.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  },

  async reset() {
    const errEl = qs("#settingsResetError");
    errEl.classList.add("hidden");

    const ok = window.confirm(
      "DB・サムネイル・保存先フォルダ設定をすべて削除します。この操作は元に戻せません。実行しますか？"
    );
    if (!ok) return;

    const btn = qs("#settingsResetBtn");
    btn.disabled = true;
    try {
      const res = await fetchWithTimeout("/api/reset", { method: "POST", timeoutMs: MUTATION_TIMEOUT_MS });
      const data = await res.json().catch(() => ({}));
      if (res.status === 409) {
        throw new Error("取り込み・削除の実行中は初期化できません。完了後にもう一度お試しください");
      }
      if (!res.ok) {
        throw new Error(data.detail || `HTTP ${res.status}`);
      }
      if (data.root_env_override) {
        this.warnEnvOverride(data);
        setTimeout(() => location.reload(), 2500); // 注意を読めるよう少し待つ
      } else {
        toast("初期化しました。");
        setTimeout(() => location.reload(), 600);
      }
    } catch (e) {
      console.error(e);
      errEl.textContent = e.message;
      errEl.classList.remove("hidden");
    } finally {
      btn.disabled = false;
    }
  },
};
