//! アプリ全体の共有状態。

use crate::config::Config;
use crate::db::{Db, UserDb};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock};

/// このプロセス内で動く取り込みの最新状態(/api/reindex/status 用)。
#[derive(Default, Clone)]
pub struct ReindexStatus {
    pub started_at: Option<f64>,
    pub finished_at: Option<f64>,
    /// 実行中の進捗(`{"stage": ..., ...}`)
    pub progress: Option<Value>,
    pub last_summary: Option<Value>,
    pub last_error: Option<String>,
}

/// 取り込み(reindex)の実行制御。
///
/// ロックは2種類に分ける:
/// - `run_lock`: 取り込み・削除・初期化の相互排他。取り込みの間ずっと握る長時間ロック。取れなければ待たずに409
/// - `status`: 状態の読み書きだけを守る短命ロック。状態を読むだけの API は `run_lock` を待たない
#[derive(Default)]
pub struct ReindexCtl {
    pub run_lock: Arc<tokio::sync::Mutex<()>>,
    pub running: AtomicBool,
    /// 初期化は済んだが、初期化中の印(`.reset-pending`)に完了を記録できていない。記録できるまで、保存フォルダの設定と
    /// 取り込みを断る(印が「実行中」のまま再起動すると、その後に書いたデータまで初期化されるため)
    pub reset_unsettled: AtomicBool,
    /// 直接ロックせず `status()` を使う
    status: Mutex<ReindexStatus>,
}

impl ReindexCtl {
    /// 状態のロック。保持中のスレッドが panic していても(poison)中身はそのまま使う
    /// (状態は単純な値の集まりで、途中で壊れて困る不変条件が無いため。ここで panic すると状態APIが500になり続ける)。
    pub fn status(&self) -> MutexGuard<'_, ReindexStatus> {
        self.status.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// `/api/reset` 後に取り込み状態(最後の結果・エラー・進捗)を消す。
    pub fn clear_status(&self) {
        *self.status() = ReindexStatus::default();
    }
}

#[derive(Clone)]
pub struct AppState {
    /// `root` は /api/settings で変わるため RwLock。
    pub cfg: Arc<RwLock<Config>>,
    pub db: Arc<Db>,
    /// thumbs.db(サムネの画像)
    pub thumbs_db: Arc<Db>,
    pub user_db: Arc<UserDb>,
    pub static_dir: PathBuf,
    pub reindex: Arc<ReindexCtl>,
    /// メッセージに紐づく user.db の行(お気に入り・コメント)の書き込みと、メッセージを消す操作(メンバー削除・初期化)の排他。
    /// 書き込みは「メッセージがあるか確かめて → user.db に書く」の間 read を持ち、削除側は write を持つ
    /// (持たないと、確認の後に削除が割り込んで、消えたメッセージへのお気に入り・コメントが孤児として残る)。
    pub msg_links: Arc<tokio::sync::RwLock<()>>,
}

impl AppState {
    pub fn root(&self) -> Option<PathBuf> {
        self.cfg.read().unwrap().root.clone()
    }
    pub fn is_dev(&self) -> bool {
        self.cfg.read().unwrap().is_dev()
    }
}
