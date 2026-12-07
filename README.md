# FCSEEE-HOST（ホスト用サイト）

ファーストコンタクト・シミュレーションを Web で行うための、**ホスト（進行役）の画面**です。
チーム端末の画面と共通部分は [FCSEEE](https://github.com/xin1zu2zhai1/FCSEEE) にあります。

- 公開先：https://xin1zu2zhai1.github.io/FCSEEE-HOST/
- 接続テスト：https://xin1zu2zhai1.github.io/FCSEEE/check.html

> いまは準備中のページです。共通部分を読み込めるかを表示し、接続テストへ案内します。

## GitHub Pages で公開する

1. このリポジトリの **Settings → Pages** を開く
2. **Source** を「Deploy from a branch」、**Branch** を `main` ／ `/ (root)` にして Save

ホストの画面は、FCSEEE のサイトから共通部分（`../FCSEEE/shared/`、`../FCSEEE/css/`、`../FCSEEE/vendor/`）を読み込みます。
**FCSEEE も GitHub Pages で公開してください。** 2つのサイトは同じアドレス（xin1zu2zhai1.github.io）の下にあるので、そのまま読み込めます。

公開後にこのページを開き、「共通部分の読み込み」が OK になっていれば準備完了です。

## テスト

ホストの画面の確認は、FCSEEE 側のブラウザテスト（`npm run test:e2e`）でまとめて行います。
FCSEEE と FCSEEE-HOST を同じフォルダの中に並べて置いてください。
