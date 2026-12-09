// lib/trainingMode.ts
//
// 学習モードの設定と、「使ってよいか」の判定です。
//
// ■ 使い方
// チャットのURLに ?training=<合言葉> を付けて開くと、学習モードになります。
//   ローカル   … http://localhost:3000/?training=1（TRAINING_KEY 未設定のとき）
//   テスト     … https://test.qlea.jp/…?training=1
//                貼り付け側（aichat.php）が合言葉に置き換えて iframe に渡します
// 付けなければ、お客様と同じ通常のチャットです。
//
// 使ってよいかの判定はサーバーで行います（lib/trainingAuth.ts）。

/** 学習モード中に使う識別IDの接頭辞。ログ画面でこの印で見分けます */
export const TRAINING_ID_PREFIX = 'train-';

/** URLに付ける名前。?training=1 */
export const TRAINING_PARAM = 'training';

/** 質問文が近いとみなすしきい値（0〜1）。参考資料として広く拾うため低めにしています */
export const MATCH_THRESHOLD = 0.3;

/** 本文の言葉の重なりで拾うときの条件。共有する言葉の数と、発話に占める割合 */
export const BODY_MIN_SHARED = 3;
export const BODY_MIN_RATIO = 0.5;

/** 1回の回答で差し込む学習内容の上限件数 */
export const MATCH_LIMIT = 5;
