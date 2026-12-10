# サーバ起動・インデックス構築（CLI直接実行）・テスト

## サーバ起動・インデックス構築（CLI直接実行）

普段はサーバの起動も取り込みも、`message-viewer.exe` のダブルクリックと Web UI で行える（詳細は [docs/batch-files.md](batch-files.md) を参照）。コマンドラインから実行する場合は以下。

設定ファイルは `--config` で指定する（省略時は実行ファイルと同じ場所の `config-dev.json` → `config.json`）。

```powershell
.\message-viewer.exe                                   # サーバ起動
.\message-viewer.exe index                             # 直近 incremental_months ヶ月分の差分取り込み（既定。--incremental と同じ）
.\message-viewer.exe index --full                      # 全件走査
.\message-viewer.exe index --rebuild                   # index.db を作り直して全件走査（サーバを止めてから）
.\message-viewer.exe index --only-member "メンバー名"          # 特定メンバーのみ（直近 incremental_months ヶ月分）
.\message-viewer.exe index --full --only-member "メンバー名"   # 同上、全期間
.\message-viewer.exe index --no-thumbs                 # サムネ生成をスキップ
.\message-viewer.exe --config D:\other\config.json      # 別の設定ファイルで起動
```

- 差分取り込みの期間は設定の `incremental_months`（配布版の既定は2）。ただし、まだ取り込んだことの無いメンバーは差分取り込みでも全期間を走査する
- `--incremental` は `--full` / `--rebuild` と併用できない（終了コード1）
- `--rebuild` が作り直すのは `index.db`（メッセージと検索索引）だけ。`user.db`（お気に入り・コメント・非表示・並び順）と `thumbs.db`（サムネイル）は残る。
  - 作業用の `index.db.rebuilding` に取り込み、サムネの保存まで成功してから `index.db` と置き換える。途中で失敗したとき（保存フォルダを読めない場合、元の `index.db` を他のプログラムが使っていて置き換えられない場合を含む）は、元の `index.db` をそのまま残して終了コード1
  - 元の `index.db` が壊れていても、`index.db-wal` が無ければ作り直せる。`index.db-wal` に中身が残っているときは、その中身を失わないよう置き換えずに終了コード1になる（作り直すなら、`index.db` と `index.db-wal` を別の場所に移してから実行する）
  - サーバ起動中（設定のポートが使用中）は実行できない（サーバが `index.db` を開いているため）。サーバを止めてから実行する
  - `--only-member` とは併用できない（DB 全体を消すため、他のメンバーまで消えてしまう）。特定メンバーを取り込み直すには `--full --only-member` を使う

保存フォルダ（`root`）自体を読めない（存在しない・ネットワークドライブが切断されている など）ときは、どのモードでも終了コード1で終わる。
読める空のフォルダは「メッセージが無い」として成功する。

前回の初期化（画面の「初期化」）が途中で止まっていた場合は、取り込む前に初期化を最後まで行う。`root` が空になるので、取り込みは終了コード1で終わる。

取り込みは `data\.index.lock` の OS ファイルロックで排他されるため、サーバ内の取り込み・メンバー削除・初期化と CLI の取り込みが同時に走ることはない。

終了コード（`index`）:

| コード | 意味 |
| --- | --- |
| 0 | 成功 |
| 1 | 失敗（設定ファイルを読めない、`root` 未設定、保存フォルダを読めない、`--rebuild` の拒否・`--incremental` と `--full`/`--rebuild` の併用・DB を削除できない など） |
| 2 | 既に取り込みなどが実行中（`.index.lock` を取れなかった） |

`auto_index_on_startup: true` の場合、起動時にバックグラウンドで差分取り込みが自動実行される（サーバ応答はブロックしない）。

ブラウザで `http://localhost:8000/` を開く（`static/index.html` にCSSをインラインで実装し、JSは `static/js/*.js` にES Modulesとして分割。`static/index.html` の `<script type="module" src="/static/js/app.js">` がエントリポイント。ビルドツールは使わずブラウザネイティブのESMをそのまま配信する）。

## テスト

```powershell
cargo test --manifest-path rust\Cargo.toml
```

| 場所 | 内容 |
| --- | --- |
| `rust/src/**`（`#[cfg(test)]`） | 単体テスト（語の分解・スニペット・日付・Range の解釈・サムネの寸法・ロックなど） |
| `rust/tests/api_*.rs` | HTTP の契約テスト。ビルドしたサーバを一時フォルダで起動し、HTTP だけで検証する |
| `rust/tests/common/mod.rs` | 契約テストの共通部分（サンプルの保存フォルダ・サーバの起動・HTTP クライアント） |
| `rust/tests/fixtures/search_golden.json` | 検索の語の分解・スニペットの期待値 |

契約テストは一時フォルダに設定ファイル・保存フォルダ・`data/` を作って使うため、本番の `config.json` / `config-dev.json` や `data/` には影響しない。
開発機の環境変数 `MSGVIEWER_*` と `PATH` もサーバに引き継がない（環境変数のテストは、値を明示して渡す）。
一時フォルダ（`%TEMP%\mv_apitest_*`）は成功したテストでは消し、失敗したテストでは調査用に残す。残ったものは、更新から1日たつと次のテスト実行時に消す。

| ファイル | 対象 |
| --- | --- |
| `api_smoke.rs` | 起動・設定（環境変数 `MSGVIEWER_*` による上書き・`config-dev.json` の `is_dev` を含む）・外部アクセス対策（Host・Sec-Fetch-Site・Origin） |
| `api_read.rs` | threads / messages / search / jump / calendar / media-list |
| `api_user.rs` | お気に入り・コメント・非表示メンバー・並び順 |
| `api_media_admin.rs` | `/media`・`/thumbs` の配信（Range・キャッシュ）、取り込み（起動時の自動取り込みを含む）、メンバー削除、初期化、CLI の `index`（正常系・`--rebuild`・実行中の終了コード2・矛盾する指定の拒否） |

### テストで再現できない部分

次の経路は、テストで状況を作れないため、自動テストで通していない。変更するときはコードを読んで確かめる。

| 経路 | 場所 | 再現できない理由 | 代わりに確かめていること |
| --- | --- | --- | --- |
| 初期化の本体が、完了を印に記録できなかったときに `reset_unsettled` を立てる1行 | `rust/src/routes/admin.rs` の `reset_all` | 初期化は最初に印へ `pending` を書くため、印を書けない状態にすると初期化そのものが最初で止まる。「`pending` は書けたが、直後の完了の記録だけ失敗する」状態を外から作れない | 記録の処理（`settle_marker`）が失敗を返すこと、フラグが立っている間は保存フォルダの設定・取り込みを 500 で断ること（`routes::admin::tests`、Windows のみ） |
| 初期化が途中で失敗し、その取り消し（`cancelled`）も記録できなかったときのエラーメッセージ | 同上（`cancel` クロージャ） | 同上 | 記録の処理が失敗を返すこと（同上） |
| 印を他のプロセスが開いている状態を使うテスト | `routes::admin::tests`、`undeletable_reset_marker_does_not_reset_again` | 共有モードを指定してファイルを開く方法が Windows にしか無い | Windows 以外では、これらのテストはコンパイルされない |

[← READMEに戻る](../README.md)
