# elythia-plugin-matrix

[Elythia](https://github.com/Elythia-Network/elythia)のサーバープラグイン。Elythiaの画面の中に、[Matrix](https://matrix.org/)のクライアントを足す。利用者は、自分が使っているMatrixのhomeserverにログインして、Elythiaの画面からMatrixのチャットを使える。

設計はElythia-Network/elythia#4476。段階は次のとおり。

| 段階 | 内容 | 状態 |
|---|---|---|
| (1) #4478 | ログイン、ルームの一覧、暗号化していないルームの読み書き | このリポジトリの0.1.0 |
| (2) #4479 | E2EE(暗号化したルーム) | 未対応 |
| (3) #4480 | MatrixRTCとLiveKitでの通話 | 未対応 |

## 必要なもの

- Elythia(プラグインがブラウザの制限の緩和を宣言する仕組み #4477 と、プラグインのfrontendのnpmの依存 #4481 を含む版)
- frontendをビルドする環境から、npmのレジストリへ繋がること(このプラグインの依存を入れるため)

## 導入

Elythiaはプラグインをビルド時に組み込む。`plugins/`に置いてビルドし直す。

```bash
# Elythiaのリポジトリのルートで
git clone https://github.com/Elythia-Network/elythia-plugin-matrix plugins/matrix
make build
# frontendもビルドし直して、Elythiaを再起動する
```

設定ファイルに書くものは無い。ナビゲーションの「もっと」に「Matrix」が出る(`/plugin/matrix`)。

## 使い方

1. 「Matrix」を開き、使っているhomeserverのアドレス(`matrix.org`など。`@alice:matrix.org`のようなIDでもよい)を入れる
2. homeserverがOAuth 2.0に対応していれば、そのhomeserverのログインの画面へ移る。対応していなければ、ユーザー名とパスワードを入れる
3. ルームの一覧から選んで、読み書きする

## ブラウザの制限の緩和

このプラグインは、Elythiaの画面のCSPとPermissions-Policyを緩める(Elythia-Network/elythia#4477)。有効にしている間は、管理画面のプラグインの一覧と起動のログに出る。

| 緩めるもの | 理由 |
|---|---|
| `connect-src https:` | 利用者が選ぶhomeserverと、そのhomeserverが広告する通話のSFUへ繋ぐ。どちらも前もって分からない |
| `script-src 'wasm-unsafe-eval'` | E2EEの暗号の処理(`matrix-sdk-crypto-wasm`)がWebAssemblyで動く |
| `microphone=(self)` | 通話の音声 |

**インスタンス全体の守りが弱まる。** Elythiaの画面でXSSが起きたとき、`connect-src https:`は読み取ったデータを任意の宛先へ送れるようにする。Matrixを使わないなら、このプラグインを入れない。

## 保存するもの

- **Matrixのアクセストークンは、Elythiaのoriginのブラウザ(localStorage)に保存する。** Elythiaのサーバーには送らない。**ElythiaでXSSが起きると、Matrixのアカウントまで漏れる。** 共用の端末では、使い終わったらログアウトする
- 同期したルームとメッセージは、ブラウザのIndexedDBに保存する。ログアウトすると消す

## 重さ

- 起動のときに全員が読み込むのは、ページの登録とナビの項目だけ。Matrixのライブラリと画面は、Matrixの画面を開いたときに初めて読み込む
- 同期は、Matrixの画面を開いている間だけ行う。画面を離れると止まる
- 同時に動くクライアントは1つのタブだけ(Web Locks)。ほかのタブで開いていると、その旨を出す

## 依存

`frontend/package.json`と`frontend/pnpm-lock.yaml`で固定している。Elythiaのfrontendのビルドが、公開から7日たった版だけを入れる。依存を上げるときは、同じ規則でlockfileを作る。

```bash
cd frontend
pnpm install --lockfile-only --ignore-scripts --ignore-workspace --config.minimum-release-age=10080
```

## ライセンス

AGPL-3.0-only。依存の`matrix-js-sdk`(と、それが使う`@matrix-org/matrix-sdk-crypto-wasm`)はApache-2.0。
