// lib/suggestionStats.ts
// 実際の会話の記録（週次レポートと同じ question_logs）から、
// 質問候補の出し方に反映する数字を作ります。
//
// ■ 何を数えるか
//   会話ごとに質問を時間順に並べ、それぞれの質問を話題（情報マトリクス）に当てます。
//
//   続いた質問     … そのあとにも質問が続いた質問
//                     → その話題は「会話が広がる」ので、候補で優先します
//   終わった質問   … 会話の最後の質問
//     答えられずに終わった … 登録情報になし・担当者へ相談など（週次レポートの離脱質問）
//                     → その話題は候補にしても答えられないので、後ろへ回します
//     答えて終わった         … 満足して終わったとみなし、特に何もしません
//   次に聞かれる話題 … ある話題の質問のあと、続けて聞かれた話題
//                     → 「こんなこともお聞きいただけます」で優先します
//
// AIは使いません。同じ記録なら、何度数えても同じ結果になります。
// 候補は会話のたびに作られるので、数え直しは一定時間ごとにまとめます。
import { prisma } from '@/lib/prisma';
import { matchTopics, type TopicDoc } from '@/lib/topicMatch';
import { toSessions, ANSWERED, type LogRow } from '@/lib/questionRoute';

/** 何日分の記録を見るか */
const DAYS = 90;
/** 一度に見る記録の上限（多いときは新しいものから） */
const MAX_ROWS = 20000;
/** 数え直す間隔。管理画面で設定を変えてもすぐ反映されなくてよい程度にしています */
const CACHE_MS = 10 * 60 * 1000;
/**
 * 話題の判定に使う点の下限。
 * topicMatch の既定（0.2）と同じです。当たらなければその質問は数えません。
 */
const TOPIC_THRESHOLD = 0.2;

/**
 * この件数に届くまでは、数字を使いません。
 * 少ない記録で並びを変えると、たまたまの偏りで候補が入れ替わるためです。
 */
export const MIN_ROWS = 30;
/** 「次に聞かれる話題」として数える最低の回数 */
export const MIN_TRANSITIONS = 2;

export type TopicStat = {
  /** その話題の質問が聞かれた回数 */
  asked: number;
  /** そのあとにも質問が続いた回数 */
  continued: number;
  /** 答えられないまま会話が終わった回数 */
  droppedUnanswered: number;
};

export type SuggestionStats = {
  /** 数えた質問の数。MIN_ROWS 未満なら反映しません */
  rows: number;
  byTopic: Record<string, TopicStat>;
  /** from の話題のあとに、to の話題が続けて聞かれた回数 */
  next: Record<string, Record<string, number>>;
};

export const EMPTY_STATS: SuggestionStats = { rows: 0, byTopic: {}, next: {} };

let cache: { at: number; key: string; stats: SuggestionStats } | null = null;

/**
 * 数字を作ります。
 * docs は buildSuggestions と同じ「話題ごとの言葉」で、
 * 記録の質問をどの話題に当てるかに使います。
 */
export async function loadSuggestionStats(docs: TopicDoc[]): Promise<SuggestionStats> {
  // 話題の定義が変わったら数え直します
  const key = docs.map((d) => `${d.code}:${d.terms.length}`).join(',');
  if (cache && cache.key === key && Date.now() - cache.at < CACHE_MS) return cache.stats;

  let stats = EMPTY_STATS;
  try {
    const since = new Date(Date.now() - DAYS * 24 * 60 * 60 * 1000);
    const rows = await prisma.questionLog.findMany({
      where: { createdAt: { gte: since } },
      orderBy: { createdAt: 'desc' },
      take: MAX_ROWS,
      select: {
        id: true, sessionId: true, question: true, category: true,
        answerable: true, status: true, createdAt: true,
      },
    });
    stats = computeStats(rows, docs);
  } catch (e) {
    // 数えられなくても、候補そのものは出せます（反映しないだけ）
    console.error('[suggestionStats]', e instanceof Error ? e.message : e);
  }

  cache = { at: Date.now(), key, stats };
  return stats;
}

/** 記録から数字を作ります（DBに触らないので、そのまま確かめられます） */
export function computeStats(rows: LogRow[], docs: TopicDoc[]): SuggestionStats {
  const byTopic: Record<string, TopicStat> = Object.create(null);
  const next: Record<string, Record<string, number>> = Object.create(null);

  const stat = (code: string): TopicStat => {
    if (!byTopic[code]) byTopic[code] = { asked: 0, continued: 0, droppedUnanswered: 0 };
    return byTopic[code];
  };

  // 同じ質問文は何度も出るので、当てた結果を覚えておきます
  const topicOf = new Map<string, string | null>();
  const topic = (q: string): string | null => {
    if (topicOf.has(q)) return topicOf.get(q) ?? null;
    const hit = matchTopics(docs, q, TOPIC_THRESHOLD, 1)[0];
    const code = hit ? hit.code : null;
    topicOf.set(q, code);
    return code;
  };

  let counted = 0;
  for (const session of toSessions(rows)) {
    const codes = session.map((r) => topic(r.question));
    session.forEach((r, i) => {
      const code = codes[i];
      if (!code) return;
      counted += 1;
      const s = stat(code);
      s.asked += 1;

      const isLast = i === session.length - 1;
      if (!isLast) {
        s.continued += 1;
        // 次に聞かれた話題。同じ話題のまま続いた場合は、数えても役に立たないので除きます
        const to = codes[i + 1];
        if (to && to !== code) {
          if (!next[code]) next[code] = Object.create(null);
          next[code][to] = (next[code][to] || 0) + 1;
        }
      } else if (r.status !== ANSWERED || r.answerable === false) {
        // 週次レポートの「離脱質問」と同じ条件です
        s.droppedUnanswered += 1;
      }
    });
  }

  return { rows: counted, byTopic, next };
}

/** 数字を使ってよいだけの記録があるか */
export const hasEnough = (s: SuggestionStats) => s.rows >= MIN_ROWS;

/**
 * 話題ごとの「候補にしたときの手応え」。大きいほど優先します。
 *
 *   続いた割合 − 答えられずに終わった割合
 *
 * 件数が少ない話題が極端な値にならないよう、
 * 割合は「聞かれた回数 + 3」で割ってなだらかにしています。
 */
export function topicScore(stats: SuggestionStats, code: string): number {
  const s = stats.byTopic[code];
  if (!s) return 0;
  const d = s.asked + 3;
  return (s.continued - s.droppedUnanswered * 2) / d;
}

/** 複数の話題にひもづく質問は、いちばん良い点を使います。点が無ければ 0（中立） */
export function faqScore(stats: SuggestionStats, codes: string[]): number {
  const scores = codes.filter((c) => stats.byTopic[c]).map((c) => topicScore(stats, c));
  return scores.length ? Math.max(...scores) : 0;
}

/**
 * 答えられずに終わることが多すぎて、候補にしないほうがよい話題か。
 * 3回以上聞かれて、半分以上が答えられないまま終わっているものだけです。
 */
export function isDeadEnd(stats: SuggestionStats, code: string): boolean {
  const s = stats.byTopic[code];
  return !!s && s.asked >= 3 && s.droppedUnanswered / s.asked >= 0.5;
}

/** from の話題のあとに続けて聞かれた回数（to ごと） */
export function followCount(stats: SuggestionStats, from: string[], to: string): number {
  return from.reduce((n, f) => n + (stats.next[f]?.[to] || 0), 0);
}
