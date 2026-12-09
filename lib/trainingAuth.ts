// lib/trainingAuth.ts
//
// 学習モードを「使ってよいか」の判定です。サーバーでだけ使います。
// 合言葉を画面側のプログラムに含めないよう、lib/trainingMode.ts とは分けています。
//
// ■ 合言葉
// 環境変数 TRAINING_KEY に、長いランダムな半角英数字を設定します。
// URLの ?training= の値が一致したときだけ、学習モードになります。
// テストサイトの aichat.php だけがこの値を持ち、本番サイトは渡しません。
//
// TRAINING_KEY が未設定のとき
//   開発中（npm run dev） … ?training=1 で使えます
//   公開サーバー          … 学習モードは使えません
import { timingSafeEqual } from 'crypto';

export function isTrainingKeyValid(value: string | null | undefined): boolean {
  if (!value) return false;
  const key = process.env.TRAINING_KEY?.trim();
  if (!key) return process.env.NODE_ENV === 'development' && value === '1';

  const a = Buffer.from(value);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}
