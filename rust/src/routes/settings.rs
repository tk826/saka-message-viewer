//! /api/settings。
//!
//! POST で保存フォルダ(`root`)を設定ファイルに書き戻し、差分取り込みをバックグラウンドで始める。

use crate::config::{resolve_path, write_root};
use crate::error::{blocking, ApiError, ApiResult};
use crate::indexlock::peek_running_pid;
use crate::routes::user::json_object;
use crate::state::AppState;
use axum::body::Bytes;
use axum::extract::State;
use axum::Json;
use serde_json::{json, Map, Value};
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::Ordering;

pub async fn get_settings(State(st): State<AppState>) -> ApiResult<Json<Value>> {
    let (root, is_dev, base_dir, root_from_env) = {
        let c = st.cfg.read().unwrap();
        (c.root.clone(), c.is_dev(), c.base_dir.clone(), c.root_from_env)
    };
    // PATH 上の全フォルダを見るため、オフラインのネットワークドライブがあると遅い。非同期のスレッドを塞がない
    let ff = blocking(move || crate::indexer::thumbs::find_ffmpeg(&base_dir)).await?;
    Ok(Json(json!({
        "root": root.as_ref().map(|p| p.display().to_string()),
        "configured": root.is_some(),
        "is_dev": is_dev,
        "ffmpeg_available": ff.is_some(),
        "ffmpeg_path": ff.as_ref().map(|p| p.display().to_string()),
        "root_env_override": root_from_env,
    })))
}

/// 保存フォルダを変えるときの扱い(POST の `mode`)。
#[derive(Clone, Copy, PartialEq, Eq)]
enum ChangeMode {
    /// 同じデータの移設: 取り込み済みのデータ(お気に入り・コメントを含む)を引き継ぎ、全期間を走査する
    Relocate,
    /// 別のデータに切り替える: 初期化してから設定する
    Replace,
}

/// 同じフォルダか(Windows は大文字小文字を区別しない。末尾の区切り文字は無視する)。
fn same_root(a: &Path, b: &Path) -> bool {
    let norm = |p: &Path| {
        let s = p.to_string_lossy();
        let s = s.trim_end_matches(['/', '\\']);
        if cfg!(windows) { s.replace('/', "\\").to_lowercase() } else { s.to_string() }
    };
    norm(a) == norm(b)
}

/// フォルダがあるか確かめる(UNC パスだと SMB のタイムアウトまで待つので、別スレッドで)。
async fn ensure_dir(root: &Path) -> ApiResult<()> {
    let r = root.to_path_buf();
    blocking(move || {
        if r.is_dir() { Ok(()) } else { Err(ApiError::bad_request(format!("フォルダが見つかりません: {}", r.display()))) }
    })
    .await?
}

pub async fn set_settings(State(st): State<AppState>, body: Bytes) -> ApiResult<Json<Value>> {
    let payload: Map<String, Value> = json_object(&body)?;
    let new_root = match payload.get("root") {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(_) => return Err(ApiError::bad_request("root は文字列で指定してください")),
    }
    .trim()
    .to_string();
    if new_root.is_empty() {
        return Err(ApiError::bad_request("root は必須です"));
    }
    if !Path::new(&new_root).is_absolute() {
        return Err(ApiError::bad_request("root は絶対パスで指定してください"));
    }
    let mode = match payload.get("mode") {
        None | Some(Value::Null) => None,
        Some(Value::String(s)) if s == "relocate" => Some(ChangeMode::Relocate),
        Some(Value::String(s)) if s == "replace" => Some(ChangeMode::Replace),
        Some(_) => return Err(ApiError::bad_request("mode は \"relocate\" か \"replace\" で指定してください")),
    };

    // 実行中なら、切り替え方を尋ねる前に断る
    {
        let lock_path = st.cfg.read().unwrap().index_lock_path();
        if st.reindex.running.load(Ordering::SeqCst) {
            return Err(ApiError::already_running(None));
        }
        if let Some(pid) = peek_running_pid(&lock_path) {
            return Err(ApiError::already_running(Some(format!("index process pid={pid} is running"))));
        }
    }

    // 保存フォルダが data フォルダ(初期化で消すもの)と重なっていたら断る。重なっていると、初期化
    // (別のデータへの切り替えを含む)が保存フォルダの元ファイルまで消しうる。何かを消す・書く前に確かめる
    {
        let cfg = st.cfg.read().unwrap().clone();
        let r = resolve_path(&cfg.base_dir, &new_root);
        if let Some(t) = blocking(move || crate::routes::admin::root_overlap(&cfg, &r)).await? {
            return Err(ApiError::bad_request(format!(
                "アプリのデータフォルダと重なるフォルダは保存先にできません(重なっているもの: {})",
                t.display()
            )));
        }
    }

    // 取り込み済みのデータがある状態で別のフォルダに変えるときは、移設か別のデータかを指定してもらう。
    // 黙って差分取り込みすると、旧フォルダにしかいないメンバーが残り、メンバー名と msg_id が一致すると
    // 旧データのお気に入り・コメントが新しいメッセージに付く
    let (cur_root, base_dir) = {
        let c = st.cfg.read().unwrap();
        (c.root.clone(), c.base_dir.clone())
    };
    let changed = cur_root.as_ref().is_some_and(|c| !same_root(c, &resolve_path(&base_dir, &new_root)));
    if changed && mode.is_none() {
        let known: HashSet<String> = st
            .db
            .run(|c| {
                let mut stmt = c.prepare("SELECT DISTINCT member FROM messages")?;
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect()
            })
            .await?;
        if !known.is_empty() {
            ensure_dir(Path::new(&new_root)).await?;
            let r = resolve_path(&base_dir, &new_root);
            let total = known.len();
            let found = blocking(move || crate::indexer::scan::member_names(&r, &known).map(|names| names.intersection(&known).count()))
                .await?
                .map_err(ApiError::bad_request)?;
            let mut e = ApiError::status_conflict("mode_required");
            e.body["members_total"] = json!(total);
            e.body["members_found"] = json!(found);
            return Err(e);
        }
    }
    if changed && mode == Some(ChangeMode::Replace) {
        // 初期化してからフォルダが無いと分かっても戻せないので、先に確かめる
        ensure_dir(Path::new(&new_root)).await?;
        crate::routes::admin::reset_all(&st).await?;
    }

    // 取り込み・メンバー削除・初期化と排他する。
    // - 初期化と同時に動くと、保存した root が初期化で消えたり、設定ファイルとメモリの値が食い違ったりする
    // - 取り込み中に root を変えると、実行中の取り込みは古い root のまま最後まで走り、
    //   index.db の中身と /media の配信元が食い違う
    let Ok(guard) = st.reindex.run_lock.clone().try_lock_owned() else {
        return Err(ApiError::already_running(None));
    };
    if st.reindex.running.load(Ordering::SeqCst) {
        return Err(ApiError::already_running(None));
    }
    let cfg = st.cfg.read().unwrap().clone();
    if let Some(pid) = peek_running_pid(&cfg.index_lock_path()) {
        return Err(ApiError::already_running(Some(format!("index process pid={pid} is running"))));
    }
    // 初期化の完了を記録できていなければ保存しない(再起動で初期化し直され、保存した設定と取り込んだデータが消える)
    crate::routes::admin::ensure_reset_settled(&st)?;

    // フォルダの確認(UNC パスだと SMB のタイムアウトまで待つ)と設定ファイルの書き込みは、非同期のスレッドを塞がないよう
    // 別スレッドで行う。設定のロック(全リクエストが読む)も握らない
    let root_for_write = new_root.clone();
    blocking(move || -> ApiResult<()> {
        if !Path::new(&root_for_write).is_dir() {
            return Err(ApiError::bad_request(format!("フォルダが見つかりません: {root_for_write}")));
        }
        write_root(&cfg, &root_for_write).map_err(ApiError::internal)
    })
    .await??;
    let (resolved, root_from_env) = {
        let mut c = st.cfg.write().unwrap();
        let r = resolve_path(&c.base_dir, &new_root);
        c.root = Some(r.clone());
        (r, c.root_from_env)
    };
    drop(guard);

    // 取り込みをバックグラウンドで始める。フォルダを変えたときは全期間(移設なら、新しいフォルダに無いメッセージ・
    // メンバーを missing にするため)。この間に別の取り込み(CLI を含む)・メンバー削除・初期化が始まっていたら
    // 始めず、保存自体は成功なので 200 のまま index_started=false で知らせる
    let index_mode = if changed { "full" } else { "incremental" };
    let index_started = crate::routes::reindex::try_start(&st, index_mode, None).is_ok();
    Ok(Json(json!({
        "root": resolved.display().to_string(),
        "configured": true,
        "index_started": index_started,
        "index_mode": index_mode,
        "root_env_override": root_from_env,
    })))
}
