// lib/repairImageRefs.ts
// 保存済みの会話にある画像の参照を、いまの登録画像に合わせて直します。
//
// 会話ログには画像が ![説明](/api/image/xxxx) の形で残ります。
// 開き直したときに画像が出ない原因は、主に次の2つでした。
//
//   1. 保存するときの個人情報の伏せ字で、IDの数字の並びが電話番号と間違われ、
//      /api/image/cmvytfm5h***-****-****ftdh1dcqw3 のように壊れていた
//      （保存側は lib/maskPii.ts で直しましたが、直す前に保存されたぶんは壊れたままです）
//   2. 管理画面で画像を登録し直し、IDが変わっていた
//
// 壊れた参照は、会話を読み出すときに直します。保存済みのデータは書き換えません。
//   - 伏せ字の部分を「何でも当てはまる」として、いまのIDと照らして探す
//   - 見つからなければ、説明（キャプション）が同じ画像に差し替える
//   - それでも無ければ、画像の記述だけを取り除く（壊れた画像の枠を出さない）

export type ImageRef = { id: string; title: string; caption: string | null };

/** ![説明](/api/image/ID) */
const IMAGE_MD = /!\[([^\]]*)\]\(\/api\/image\/([^)\s]*)\)/g;

/** 伏せ字（lib/maskPii.ts が電話番号の置き換えに使うもの） */
const MASK = /\*+(?:-\*+)*/g;

const norm = (s: string) => (s || '').replace(/[\s　]/g, '');
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function findReplacement(id: string, caption: string, images: ImageRef[]): ImageRef | null {
  // 伏せ字が入っているなら、そこを任意の文字に見立てて、いまのIDから探す
  if (id.includes('*')) {
    const pattern = id
      .split(MASK)
      .map(escapeRe)
      .join('[A-Za-z0-9_-]{1,12}');
    const re = new RegExp(`^${pattern}$`);
    const hits = images.filter((img) => re.test(img.id));
    if (hits.length === 1) return hits[0];
  }
  // 説明が同じ画像（キャプション、なければ題名）
  const key = norm(caption);
  if (key) {
    const byCaption = images.filter((img) => norm(img.caption || '') === key || norm(img.title) === key);
    if (byCaption.length === 1) return byCaption[0];
  }
  return null;
}

/**
 * 本文の中の、いまは存在しない画像の参照を直します。
 * 正しい参照は1文字も変えません。
 */
export function repairImageRefs(content: string, images: ImageRef[]): string {
  if (!content || !content.includes('/api/image/')) return content;
  const valid = new Set(images.map((i) => i.id));

  const out = content.replace(IMAGE_MD, (whole, caption: string, id: string) => {
    if (valid.has(id)) return whole;
    const hit = findReplacement(id, caption, images);
    if (hit) return `![${caption}](/api/image/${hit.id})`;
    return ''; // 直せないものは、壊れた枠を出さないよう取り除きます
  });

  // 取り除いたあとに残る余分な空行だけ整えます
  return out === content ? content : out.replace(/\n{3,}/g, '\n\n').trim();
}
