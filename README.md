# Campus Now

日本大学文理学部周辺で、承認したフレンド同士が最後に取得した位置を共有するWebアプリです。HTML、CSS、JavaScript、Leaflet、OpenStreetMap、Supabase を使用します。ビルドは不要です。

| ファイル | 内容 |
| --- | --- |
| public/index.html | 日本語のログイン、マップ、フレンド、プロフィール画面 |
| public/style.css | スマートフォンと PC 向けのレイアウト |
| public/app.mjs | Auth、フレンド操作、マップ、GPS、Realtime、画像 |
| public/geo.mjs | 多角形判定、位置の公開期限、取得時刻の表示 |
| supabase/setup.sql | 既存テーブルへの追加設定、関数、RLS、Storage、Realtime |
| netlify.toml | Netlify の公開ディレクトリと HTTP ヘッダー |

## Supabase の設定

1. SQL Editor で既存テーブルの列・初期値・ポリシーを確認します。提示された列に加え、profiles.friend_code と friendships.id の自動生成、フレンドの組を順序不問で一意にするインデックスを前提とします。既存の Auth トリガーでプロフィールを作成する場合は username メタデータとの互換性も確認してください。
2. [supabase/setup.sql](supabase/setup.sql) を確認して SQL Editor で一度実行します。トランザクション内で3テーブルの既存 RLS ポリシーと API ロールのテーブル権限を置き換え、既存の共有状態を OFF に戻します。テーブルとプロフィール・フレンド・最終取得位置の行は保持します。ほかのアプリが同じテーブルを利用する場合は適用前に影響を確認してください。
3. Auth の Email プロバイダーを有効にします。URL Configuration の Site URL と Redirect URLs に公開先 HTTPS URL を設定し、ローカル確認用に http://localhost:8000/ も許可します。メール確認を有効にした場合は確認リンクを開いて登録を完了します。複数の宛先で確認メールを使う場合はプロジェクトの SMTP 設定を確認してください。
4. SQL で非公開の campus-avatars バケットと private Broadcast の受信ポリシーを作成します。Realtime が有効であること、既存の Storage と realtime.messages に広範な許可ポリシーがないことを確認します。更新はプライベートなユーザー別トピックへ空の通知を送り、座標は RLS を通した別のリクエストで取得します。Postgres Changes の publication にテーブルを追加する必要はありません。権限変更後も画面が更新されるよう、30秒間隔とタブ復帰時にも照会します。
5. 提供された Project URL と Publishable Key は public/app.mjs に設定済みです。別プロジェクトに切り替える場合は public/index.html の CSP にある HTTPS/WSS ホストも変更します。管理者キーは使用しません。

仮の共有エリアは SQL の campus_area() で管理します。座標順は緯度、経度です。日本大学文理学部、桜上水駅、下高井戸駅を含むように設定しました。境界を変更する場合は campus_area() の定義だけを SQL Editor で更新し、ページを再読み込みしてください。ブラウザはこの値を取得し、エリア外の座標を送信する前に共有を停止します。サーバーも範囲、取得時刻、同意セッションを検査します。GPS の真正性はブラウザの測位に依存します。

## ローカル起動と公開

プロジェクトフォルダで以下を実行して http://localhost:8000/ を開きます。

```powershell
python -m http.server 8000 --bind 127.0.0.1 --directory public
```

Netlify ではこのリポジトリをインポートすると netlify.toml が public を公開します。Vercel では Framework Preset を Other、Output Directory を public に設定します。実機の GPS を確認するときは HTTPS の公開 URL を使います。地図は OpenStreetMap の標準タイルをオンデマンドで表示します。配信サービスの負荷に応じて [OpenStreetMap のタイル利用ポリシー](https://operations.osmfoundation.org/policies/tiles/) を確認してください。

## 動作確認

1. 異なるブラウザプロファイルで A、B、C の3アカウントを作成します。プロフィール、固有のコード、再起動後のログイン保持を確認します。
2. A が B のコードを検索して申請します。B が拒否、A が送信取り消しをそれぞれ試した後、再申請して B が承認します。
3. 開発者ツールの位置変更機能で A をエリア内（例 35.6630, 139.6340）に設定して明示的に共有を ON にし、GPS を許可します。B に最終取得時刻、経過時間、誤差範囲が出て、C からは閲覧できないことを確認します。申請中も閲覧できないことを確認します。
4. A の手動 OFF、エリア外（例 35.6800, 139.7600）への移動、フレンド解除を個別に試し、B のマーカーが消えることを確認します。エリア外の座標が RPC に送信されていないことを Network パネルで確認します。3時間経過の確認はテスト環境で、管理者がテスト用共有行の updated_at を3時間より古く変更して行います。
5. A が画像を保存し B に表示されること、C からは非公開バケットの画像を取得できないことを確認します。測位権限拒否、タブ復帰、オフラインでの共有停止と再接続も試します。

アプリを閉じるか非表示にすると継続測位を終了し、サーバーで最後に共有した位置は取得時刻から最大3時間で非公開になります。通信が切れた状態の停止要求は再接続後に再試行し、それまでは最後の位置が公開期限まで見える場合があります。継続測位では送信を30秒に1回までに抑えます。Student SSO や在籍確認はありません。対象は文理学部の学生で、登録はメールアドレスとパスワードで行います。
