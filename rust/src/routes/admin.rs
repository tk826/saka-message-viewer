//! 管理系: メンバー削除(DELETE /api/members/{member}) と 初期化(POST /api/reset)。
//!
//! どちらも取り込みと相互排他する。取り込み中(自プロセス、または `.index.lock` を握る別プロセス)なら409。

use crate::config::{write_root, Config};
use crate::db::{open_index_db, open_thumbs_db};
use crate::error::{blocking, ApiError, ApiResult};
use crate::indexer::thumb_member_prefix;
use crate::indexlock::{read_lock_pid, IndexLock};
use crate::state::AppState;
use axum::extract::{Path as AxPath, State};
use axum::Json;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};
use tokio::sync::OwnedMutexGuard;

/// 取り込みとの排他を確保する。返したガードを持っている間、自プロセスの取り込みも、
/// 別プロセス(CLI)の取り込みも始まらない(確認だけでなく `.index.lock` を実際に握る)。
fn exclusive(st: &AppState) -> ApiResult<(OwnedMutexGuard<()>, IndexLock)> {
    let guard = st
        .reindex
        .run_lock
        .clone()
        .try_lock_owned()
        .map_err(|_| ApiError::already_running(None))?;
    if st.reindex.running.load(Ordering::SeqCst) {
        return Err(ApiError::already_running(None));
    }
    let lock_path = st.cfg.read().unwrap().index_lock_path();
    let lock = IndexLock::acquire(&lock_path).map_err(|e| {
        if e.io_error {
            // 競合ではない(権限不足など)。「実行中」と返すと原因に気付けない
            ApiError::internal(e)
        } else {
            ApiError::already_running(read_lock_pid(&lock_path).map(|pid| format!("index process pid={pid} is running")))
        }
    })?;
    Ok((guard, lock))
}

// ------------------------------------------------------------------ メンバー削除

/// 指定メンバーのメッセージ・サムネ・お気に入り・コメントを削除する。root 側のファイルには触れない
/// (root に同名メンバーが残っていれば次回の取り込みで復活する。表示設定 hidden/order は消さない)。
///
/// 検索索引 messages_fts の行も同時に消す。索引行が孤児として残ると、最後に取り込まれたメンバーを削除して
/// 再取り込みしたときに rowid が衝突して取り込みが失敗する。
///
/// index.db・user.db・thumbs.db は別ファイルで1つのトランザクションにできないため、user.db(お気に入り・コメント)→
/// index.db(メッセージ・検索索引)→ thumbs.db(サムネ)の順に消す。途中で失敗してもメッセージが残っていれば
/// メンバーは一覧に出たままなので、画面からもう一度削除すれば最後まで消せる
/// (逆順だと、メッセージだけ消えて一覧から見えなくなり、お気に入り・コメントが見えないまま残る)。
pub async fn delete_member(State(st): State<AppState>, AxPath(member): AxPath<String>) -> ApiResult<Json<Value>> {
    if member.is_empty() {
        return Err(ApiError::bad_request("member は必須です"));
    }
    let _guard = exclusive(&st)?;
    let _links = st.msg_links.write().await; // 書きかけのお気に入り・コメントを待ち、新しいものは削除後まで待たせる

    let m = member.clone();
    st.user_db
        .run(move |c| {
            let tx = c.unchecked_transaction()?;
            tx.execute("DELETE FROM favorites WHERE member=?", [&m])?;
            tx.execute("DELETE FROM message_comments WHERE member=?", [&m])?;
            tx.commit()
        })
        .await?;

    let m = member.clone();
    let deleted: usize = st
        .db
        .run(move |c| {
            let tx = c.unchecked_transaction()?;
            tx.execute("DELETE FROM messages_fts WHERE rowid IN (SELECT rowid FROM messages WHERE member=?)", [&m])?;
            let n = tx.execute("DELETE FROM messages WHERE member=?", [&m])?;
            tx.commit()?;
            Ok(n)
        })
        .await?;

    // サムネのキーはメンバー名の sha1 で始まるので、先頭一致で消す(作れなかった印も)。
    // 消した分の領域はファイルを縮めずに残り、以後のサムネの書き込みに使われる
    let pattern = format!("{}*", thumb_member_prefix(&member));
    st.thumbs_db
        .run(move |c| {
            let tx = c.unchecked_transaction()?;
            tx.execute("DELETE FROM thumbs WHERE path GLOB ?", [&pattern])?;
            tx.execute("DELETE FROM thumb_failures WHERE path GLOB ?", [&pattern])?;
            tx.commit()
        })
        .await?;

    Ok(Json(json!({ "status": "ok", "member": member, "deleted_messages": deleted })))
}

// ------------------------------------------------------------------ 初期化

/// ファイルを消す。Windows では閉じ切っていないハンドル(別プロセスの取り込み直後など)があると
/// 失敗しうるため、少しの間だけ再試行する。
fn remove_file_retry(p: &Path) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match std::fs::remove_file(p) {
            Ok(()) => return Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

fn with_suffix(p: &Path, suffix: &str) -> PathBuf {
    let mut s = p.as_os_str().to_owned();
    s.push(suffix);
    PathBuf::from(s)
}

/// 初期化で、消す前に一時的に付ける名前の接尾辞。
const RESET_TRASH_SUFFIX: &str = ".resetting";

/// 初期化で消すもの(無いものは飛ばす)。.index.lock はこの処理自身が握っているので含めない(PID ファイルは解放時に消える)。
/// 旧版のサムネのフォルダは、開かれているファイルがあると名前を変えられないことが多いので最後に置く(戻す数が増えないように)。
/// 旧版のサムネのフォルダは、data フォルダの下にあるときだけ消す(設定で別のフォルダを指していると、
/// 中身を確かめずに丸ごと消すと無関係なファイルを消しうる。data フォルダの外なら利用者が消す)。
fn reset_targets(cfg: &Config) -> Vec<PathBuf> {
    let udb = cfg.user_db_path();
    let tdb = cfg.thumbs_db_path();
    let legacy = &cfg.legacy_thumbs_dir;
    let legacy_in_data = legacy != &cfg.data_dir && legacy.starts_with(&cfg.data_dir);
    let mut v = vec![
        cfg.db_path.clone(),
        with_suffix(&cfg.db_path, "-wal"),
        with_suffix(&cfg.db_path, "-shm"),
        udb.clone(),
        with_suffix(&udb, "-wal"),
        with_suffix(&udb, "-shm"),
        tdb.clone(),
        with_suffix(&tdb, "-wal"),
        with_suffix(&tdb, "-shm"),
        cfg.progress_json_path(),
    ];
    if legacy_in_data {
        v.push(legacy.clone());
    }
    v
}

fn trash_path(p: &Path) -> PathBuf {
    with_suffix(p, RESET_TRASH_SUFFIX)
}

fn exists_no_follow(p: &Path) -> bool {
    std::fs::symlink_metadata(p).is_ok()
}

/// ファイルでもフォルダでも消す。無ければ成功扱い。
fn remove_any(p: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
        Ok(m) if m.is_dir() => std::fs::remove_dir_all(p),
        Ok(_) => remove_file_retry(p),
    }
}

/// 名前を変える。Windows では閉じ切っていないハンドルがあると失敗しうるため、少しの間だけ再試行する。
fn rename_retry(from: &Path, to: &Path) -> std::io::Result<()> {
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match std::fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(e) if Instant::now() >= deadline => return Err(e),
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
    }
}

/// 前回の初期化で消し損ねたもの(`*.resetting`)を消す。起動時と初期化の前に呼ぶ。失敗は警告だけ。
pub fn cleanup_reset_leftovers(cfg: &Config) {
    for t in reset_targets(cfg) {
        let tp = trash_path(&t);
        if exists_no_follow(&tp)
            && let Err(e) = remove_any(&tp)
        {
            logln!("[reset] warning: 前回の初期化の残り {} を削除できませんでした: {e}", tp.display());
        }
    }
}

/// 初期化中の印。中身で状態を表す: `pending`(実行中)・`done`(完了)・`cancelled`(取り消して元に戻した)。
/// 初期化を始める前に `pending` で作り、終えたら(完了でも取り消しでも)状態を書いてから消す。
/// 起動時に `pending` のまま残っていれば、前回の初期化は途中で止まっている(`finish_pending_reset` で最後まで行う)。
/// 消せずに残った印も中身で完了・取り消しと分かるので、その後に書いたデータを初期化し直すことはない。
fn reset_marker_path(cfg: &Config) -> PathBuf {
    cfg.data_dir.join(".reset-pending")
}

const MARKER_PENDING: &str = "pending";
const MARKER_DONE: &str = "done";
const MARKER_CANCELLED: &str = "cancelled";

/// 印に状態を書いてから消す。どちらかができれば Ok(状態は記録できた)。どちらもできなければ Err。
fn settle_marker(marker: &Path, state: &str) -> Result<(), String> {
    let wrote = std::fs::write(marker, state);
    match (remove_file_retry(marker), wrote) {
        (Ok(()), _) => Ok(()),
        (Err(e), Ok(())) => {
            logln!("[reset] warning: {} を削除できませんでした(状態 {state} は記録済み): {e}", marker.display());
            Ok(())
        }
        (Err(e), Err(we)) => Err(format!("{} を書き換えも削除もできませんでした: {we} / {e}", marker.display())),
    }
}

/// 初期化は済んだのに印へ完了を記録できていなければ、記録し直す。それでもできなければ Err(500)。
/// 保存フォルダの設定・取り込みなど、再起動で初期化し直されると失われるデータを書く前に呼ぶ。
pub fn ensure_reset_settled(st: &AppState) -> ApiResult<()> {
    if !st.reindex.reset_unsettled.load(Ordering::SeqCst) {
        return Ok(());
    }
    let marker = reset_marker_path(&st.cfg.read().unwrap());
    settle_marker(&marker, MARKER_DONE).map_err(|e| {
        ApiError::internal(format!(
            "初期化の完了を記録できないため、保存できません。{} を開いているプログラムを閉じてから、もう一度お試しください({e})",
            marker.display()
        ))
    })?;
    st.reindex.reset_unsettled.store(false, Ordering::SeqCst);
    Ok(())
}

/// 前回の初期化が途中で止まっていたら(印が `pending` のまま残っていたら)、最後まで行う。サーバ起動時と CLI の取り込みの前に、
/// DB を開くより先に呼ぶ。行ったら true。完了・取り消し済みの印が残っていただけなら、消すだけで何もしない。
///
/// 止まった時点によっては、対象の一部だけが一時的な名前になっていたり、空の DB を作りかけていたり、
/// 設定ファイルの root が残っていたりする。どの時点でも、対象と一時的な名前のものを消し、root を空にすれば
/// 初期化を終えた状態になる(DB は次に開くときに空のスキーマで作られる)。途中でまた止まっても印は残るので、
/// 次の起動でやり直す。
pub fn finish_pending_reset(cfg: &mut Config) -> Result<bool, String> {
    let marker = reset_marker_path(cfg);
    if !exists_no_follow(&marker) {
        return Ok(false);
    }
    let state = std::fs::read_to_string(&marker).map_err(|e| format!("{} を読めませんでした: {e}", marker.display()))?;
    if state.trim() != MARKER_PENDING {
        // 完了・取り消し済みで、消し損ねた印(書きかけで空のものを含む。`pending` を書き終える前なら何も変えていない)
        if let Err(e) = remove_file_retry(&marker) {
            logln!("[reset] warning: {} を削除できませんでした: {e}", marker.display());
        }
        return Ok(false);
    }
    let _lock = IndexLock::acquire(&cfg.index_lock_path())
        .map_err(|e| format!("前回の途中で止まった初期化を完了できませんでした(取り込みが実行中です): {e}"))?;
    logln!("[reset] 前回の初期化が途中で止まっていたため、最後まで行います");
    for t in reset_targets(cfg) {
        remove_any(&t).map_err(|e| format!("前回の途中で止まった初期化を完了できませんでした: {} を削除できません: {e}", t.display()))?;
    }
    write_root(cfg, "").map_err(|e| format!("前回の途中で止まった初期化を完了できませんでした: 設定ファイルを書き換えられません: {e}"))?;
    // 環境変数 MSGVIEWER_ROOT で上書きしているなら、/api/reset の後の起動と同じくその値を使う
    if !cfg.root_from_env {
        cfg.root = None;
    }
    settle_marker(&marker, MARKER_DONE).map_err(|e| format!("初期化は完了しましたが、その記録に失敗しました: {e}"))?;
    cleanup_reset_leftovers(cfg);
    logln!("[reset] 初期化を完了しました");
    Ok(true)
}

/// `p` の実体のパス(シンボリックリンク・ジャンクションを解決する)。まだ無ければ、ある所までの実体に残りをつなぐ。
fn real_path(p: &Path) -> PathBuf {
    if let Ok(c) = std::fs::canonicalize(p) {
        return c;
    }
    match (p.parent(), p.file_name()) {
        (Some(parent), Some(name)) => real_path(parent).join(name),
        _ => p.to_path_buf(),
    }
}

/// `a` が `b` と同じか、その中か(Windows は大文字小文字を区別しない)。
fn path_within(a: &Path, b: &Path) -> bool {
    if cfg!(windows) {
        let low = |p: &Path| PathBuf::from(p.to_string_lossy().to_lowercase());
        low(a).starts_with(low(b))
    } else {
        a.starts_with(b)
    }
}

/// 保存フォルダが、データフォルダ(`data_dir`)または初期化で消すものと重なっていれば、その相手を返す。
/// 重なっていると、初期化が保存フォルダの元ファイルまで消しうる(旧版のサムネのフォルダを保存フォルダにしたときなど)。
/// 実体のパスで比べるので、ジャンクションなどで別のパスから同じ実体を指していても見つかる。
pub fn root_overlap(cfg: &Config, root: &Path) -> Option<PathBuf> {
    let r = real_path(root);
    let mut others = reset_targets(cfg);
    others.push(cfg.data_dir.clone());
    others.into_iter().find(|t| {
        let rt = real_path(t);
        path_within(&r, &rt) || path_within(&rt, &r)
    })
}

/// 段階1: 対象をすべて一時的な名前に変える。1つでも変えられなければ、変えた分を戻して Err(何も変わっていない)。
/// Windows では開かれているファイル(やそれを含むフォルダ)は名前も変えられないので、何かを消す前に失敗を検知できる。
fn move_aside(targets: &[PathBuf]) -> std::io::Result<Vec<PathBuf>> {
    let mut moved = Vec::new();
    for t in targets {
        if !exists_no_follow(t) {
            continue;
        }
        if let Err(e) = rename_retry(t, &trash_path(t)) {
            restore(&moved);
            return Err(std::io::Error::new(e.kind(), format!("{} を移動できませんでした: {e}", t.display())));
        }
        moved.push(t.clone());
    }
    Ok(moved)
}

/// `move_aside` で名前を変えたものを元に戻す。
fn restore(moved: &[PathBuf]) {
    for t in moved.iter().rev() {
        if let Err(e) = std::fs::rename(trash_path(t), t) {
            logln!("[reset] error: {} を元に戻せませんでした: {e}", t.display());
        }
    }
}

/// 空の状態を作る(index.db・thumbs.db のスキーマ、設定ファイルの root を空に)。
/// user.db は次の利用時に空のスキーマで開き直される。
fn create_fresh(cfg: &Config) -> std::io::Result<()> {
    open_index_db(&cfg.db_path, true).map_err(std::io::Error::other)?;
    open_thumbs_db(&cfg.thumbs_db_path(), true).map_err(std::io::Error::other)?;
    // 一時ファイルに書いてから置き換えるので、失敗しても設定ファイルは元のまま
    write_root(cfg, "").map_err(std::io::Error::other)?;
    Ok(())
}

/// DB・サムネ(thumbs.db と旧版のサムネのフォルダ)・お気に入り等・保存フォルダ設定をすべて消し、初回起動相当に戻す(取り消し不可)。
///
/// 途中で失敗して中途半端に消えた状態を残さないよう、2段階で行う。
/// 1. 初期化中の印(`.reset-pending`、中身 `pending`)を作り、消す対象をすべて一時的な名前(`*.resetting`)に変え、空の状態を作って
///    設定ファイルの root を空にし、印に `done` を記録して消す。どこかで失敗したら、作りかけを消して名前を元に戻し、
///    印に `cancelled` を記録して消す(何も変わっていない状態で 500)。
///    プロセスが止まって印が `pending` のまま残ったら、次の起動時に初期化を最後まで行う(`finish_pending_reset`)。
///    保存フォルダが消す対象と重なっていれば、何もせずに 400。
/// 2. 一時的な名前のものを消す。消し損ねても初期化は済んでいて、残りは次の初期化・起動時に消す。
pub async fn reset(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let root_from_env = reset_all(&st).await?;
    // 環境変数 MSGVIEWER_ROOT で root を上書きしていると、次の起動でその値に戻る(画面で知らせる)
    Ok(Json(json!({ "status": "reset", "root_env_override": root_from_env })))
}

/// 初期化の本体(`reset` と、保存フォルダを別のデータに切り替えるときに使う)。root を環境変数で上書きしているかを返す。
pub async fn reset_all(st: &AppState) -> ApiResult<bool> {
    let _guard = exclusive(st)?;
    let _links = st.msg_links.write().await; // メンバー削除と同じ理由
    let cfg = st.cfg.read().unwrap().clone();

    let st2 = st.clone();
    let unsettled = blocking(move || -> ApiResult<bool> {
        // 保存フォルダが消す対象と重なっていたら、何も消さずに断る(元ファイルまで消えるため)
        if let Some(root) = &cfg.root
            && let Some(t) = root_overlap(&cfg, root)
        {
            return Err(ApiError::bad_request(format!(
                "保存フォルダ {} がデータフォルダ(初期化で消す {})と重なっているため、初期化できません。設定ファイルの root を変更してください",
                root.display(),
                t.display()
            )));
        }
        cleanup_reset_leftovers(&cfg);
        let targets = reset_targets(&cfg);
        let mut unsettled = false;
        // すべての DB の接続を閉じ、新しい接続を作らせない状態で行う(Windows では開いたままだと名前を変えられない)
        st2.db.while_closed(|| {
            st2.thumbs_db.while_closed(|| {
                st2.user_db.while_closed(|| -> Result<(), String> {
                    let marker = reset_marker_path(&cfg);
                    std::fs::write(&marker, MARKER_PENDING)
                        .map_err(|e| format!("初期化できませんでした(何も変更していません): {} を作れません: {e}", marker.display()))?;
                    // 取り消して元に戻したときの印の後始末。記録できなければ、次の起動で初期化されてしまうことを知らせる
                    let cancel = |msg: String| -> String {
                        match settle_marker(&marker, MARKER_CANCELLED) {
                            Ok(()) => msg,
                            Err(e) => format!(
                                "{msg}。ただし {e}。このままサーバーを起動し直すと初期化が実行されます。開いているプログラムを閉じて、起動し直す前にこのファイルを削除してください"
                            ),
                        }
                    };
                    let moved = match move_aside(&targets) {
                        Ok(m) => m,
                        Err(e) => return Err(cancel(format!("初期化できませんでした(何も変更していません): {e}"))),
                    };
                    if let Err(e) = create_fresh(&cfg) {
                        // 作りかけ(新しい index.db・thumbs.db)を消して元に戻す。
                        // 対象のうち実在したものはすべて名前を変えてあるので、今ある対象は作りかけだけ
                        for t in &targets {
                            if let Err(e) = remove_any(t) {
                                logln!("[reset] error: 作りかけの {} を削除できませんでした: {e}", t.display());
                            }
                        }
                        restore(&moved);
                        return Err(cancel(format!("初期化できませんでした(何も変更していません): {e}")));
                    }
                    // ここで初期化は済んでいる。完了を記録できなければ、記録できるまで保存フォルダの設定・取り込みを断る
                    // (`pending` のまま再起動すると、その後に書いたデータまで初期化されるため)
                    if let Err(e) = settle_marker(&marker, MARKER_DONE) {
                        logln!("[reset] error: 初期化の完了を記録できませんでした: {e}");
                        unsettled = true;
                    }
                    Ok(())
                })
            })
        })
        .map_err(ApiError::internal)?;
        for t in &targets {
            let tp = trash_path(t);
            if let Err(e) = remove_any(&tp) {
                logln!("[reset] warning: {} を削除できませんでした(次の初期化・起動時に再度消します): {e}", tp.display());
            }
        }
        Ok(unsettled)
    })
    .await??;
    st.reindex.reset_unsettled.store(unsettled, Ordering::SeqCst);

    let root_from_env = {
        let mut c = st.cfg.write().unwrap();
        c.root = None;
        c.root_from_env
    };
    st.reindex.clear_status();
    Ok(root_from_env)
}

/// 初期化の完了を印に記録できない場合の扱い。実際の初期化の流れでは「`pending` は書けたのに、直後の完了の記録だけ失敗する」
/// 状態を作れないため、記録の部分(`settle_marker`)と、記録できるまで断る部分(`ensure_reset_settled`)を直接確かめる。
/// 他のプロセスが印を開いている状態は、共有モードを指定して開いたハンドルで作る(Windows のみ)。
#[cfg(all(test, windows))]
mod tests {
    use super::*;
    use crate::db::{Db, UserDb};
    use crate::state::ReindexCtl;
    use std::os::windows::fs::OpenOptionsExt;
    use std::sync::{Arc, RwLock};

    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_WRITE: u32 = 2;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mv_admin_{name}_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// `share` を共有モードにして印を開いたままにする(他のプロセスが開いている状態の代わり)。
    fn hold(p: &Path, share: u32) -> std::fs::File {
        std::fs::OpenOptions::new().read(true).write(true).share_mode(share).open(p).unwrap()
    }

    /// 一時ディレクトリに設定ファイル(root は空)と DB を作った状態。
    fn test_state(dir: &Path) -> AppState {
        std::fs::create_dir_all(dir.join("messages")).unwrap();
        let cfg_path = dir.join("config.json");
        let body = json!({
            "root": "", "data_dir": "./data", "thumbs_dir": "./data/thumbs", "db_path": "./data/index.db",
            "port": 0, "thumb_size": 240, "thumb_quality": 80, "incremental_months": 2, "auto_index_on_startup": false,
        });
        std::fs::write(&cfg_path, body.to_string()).unwrap();
        let cfg = crate::config::load_config(Some(&cfg_path)).unwrap();
        AppState {
            db: Db::new(cfg.db_path.clone()).unwrap(),
            thumbs_db: Db::new_thumbs(cfg.thumbs_db_path()).unwrap(),
            user_db: UserDb::new(cfg.user_db_path()).unwrap(),
            static_dir: dir.join("static"),
            reindex: Arc::new(ReindexCtl::default()),
            msg_links: Arc::default(),
            cfg: Arc::new(RwLock::new(cfg)),
        }
    }

    /// 削除だけできなければ、中身に状態を書いて記録済みとする。書き換えも削除もできなければ Err で、中身は元のまま。
    #[test]
    fn settle_marker_records_state_or_fails() {
        let dir = temp_dir("settle");
        let marker = dir.join(".reset-pending");

        std::fs::write(&marker, MARKER_PENDING).unwrap();
        let h = hold(&marker, FILE_SHARE_READ | FILE_SHARE_WRITE);
        assert_eq!(settle_marker(&marker, MARKER_DONE), Ok(()));
        drop(h);
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), MARKER_DONE);

        std::fs::write(&marker, MARKER_PENDING).unwrap();
        let h = hold(&marker, 0);
        assert!(settle_marker(&marker, MARKER_DONE).is_err());
        drop(h);
        assert_eq!(std::fs::read_to_string(&marker).unwrap(), MARKER_PENDING);

        assert_eq!(settle_marker(&marker, MARKER_DONE), Ok(()));
        assert!(!marker.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 完了を記録できていない間は、保存フォルダの設定と取り込みの開始を 500 で断り、設定ファイルも書かない。
    /// 記録できるようになれば(ハンドルが閉じられれば)、次の呼び出しで記録して通常どおり受け付ける。
    #[tokio::test]
    async fn unsettled_reset_blocks_settings_and_reindex() {
        let dir = temp_dir("unsettled");
        let st = test_state(&dir);
        let marker = reset_marker_path(&st.cfg.read().unwrap());
        let root = dir.join("messages").to_string_lossy().into_owned();
        let body = axum::body::Bytes::from(json!({ "root": root }).to_string());

        std::fs::write(&marker, MARKER_PENDING).unwrap();
        st.reindex.reset_unsettled.store(true, Ordering::SeqCst);
        let h = hold(&marker, 0);

        let e = crate::routes::settings::set_settings(State(st.clone()), body.clone()).await.unwrap_err();
        assert_eq!(e.status, axum::http::StatusCode::INTERNAL_SERVER_ERROR, "{:?}", e.body);
        assert!(e.body["detail"].as_str().unwrap().contains("初期化の完了を記録できない"), "{:?}", e.body);
        assert_eq!(st.root(), None);
        let saved: Value = serde_json::from_str(&std::fs::read_to_string(dir.join("config.json")).unwrap()).unwrap();
        assert_eq!(saved["root"], json!(""));

        // 取り込みも断る(環境変数で root が決まっている場合など、root があっても)
        st.cfg.write().unwrap().root = Some(dir.join("messages"));
        let q = axum::extract::RawQuery(Some("mode=full".into()));
        let e = crate::routes::reindex::start(State(st.clone()), q).await.unwrap_err();
        assert_eq!(e.status, axum::http::StatusCode::INTERNAL_SERVER_ERROR, "{:?}", e.body);
        assert!(st.reindex.reset_unsettled.load(Ordering::SeqCst));
        st.cfg.write().unwrap().root = None;

        drop(h);
        let r = crate::routes::settings::set_settings(State(st.clone()), body).await;
        assert!(r.is_ok(), "{:?}", r.err());
        assert!(!st.reindex.reset_unsettled.load(Ordering::SeqCst));
        assert!(!marker.exists());
        assert!(st.root().is_some());
        // 保存で始まった取り込みを待ってから片付ける
        while st.reindex.running.load(Ordering::SeqCst) {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 完了を記録できていなければ、印を開いている者がいなくても(記録し直せるなら)それだけで通る。
    /// 記録できていれば(フラグが立っていなければ)、印の状態は見ない。
    #[test]
    fn ensure_reset_settled_only_acts_when_flagged() {
        let dir = temp_dir("ensure");
        let st = test_state(&dir);
        let marker = reset_marker_path(&st.cfg.read().unwrap());
        std::fs::write(&marker, MARKER_PENDING).unwrap();
        let h = hold(&marker, 0);
        assert!(ensure_reset_settled(&st).is_ok()); // フラグなし
        st.reindex.reset_unsettled.store(true, Ordering::SeqCst);
        assert!(ensure_reset_settled(&st).is_err());
        drop(h);
        assert!(ensure_reset_settled(&st).is_ok());
        assert!(!st.reindex.reset_unsettled.load(Ordering::SeqCst));
        assert!(!marker.exists());
        drop(st);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
