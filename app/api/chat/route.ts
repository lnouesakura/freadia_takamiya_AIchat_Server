// app/api/chat/route.ts
// Anthropic API へ問い合わせ、応答をストリーミングで返します。
// 応答完了後に会話ログをDBへ保存します（DBが無くてもチャット自体は動きます）。
import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { categorizeQuestion, extractKeywords, classifyResponse } from '@/lib/analyzeQuestion';
import { maskPii } from '@/lib/maskPii';
import { getChatPrompt, getDocsBlock } from '@/lib/buildChatPrompt';
import { loadActiveTraining, buildTrainingBlock } from '@/lib/training';

// 使用するモデル。切り替えたい場合はここを変更してください。
const MODEL = 'claude-sonnet-4-6';
const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';

/** 会話の印が届かないとき、この時間内の直近の会話を続きとみなす */
const SAME_CONVERSATION_MS = 30 * 60 * 1000;

export interface Message {
  role: 'user' | 'assistant';
  content: string;
}


// ── 過去の会話サマリーを付け足す ────────────────────────────
//
// この部分だけはお客様ごとに違います。
// 共通の指示と混ぜてしまうと、Anthropic側で前回の読み込み結果を
// 使い回せなくなる（お客様ごとに別物になる）ため、別のブロックにして返します。
async function pastContext(browserId?: string): Promise<string> {
  if (!browserId) return '';
  try {
    const pastSessions = await prisma.chatSession.findMany({
      where: { browserId, summary: { not: null } },
      orderBy: { createdAt: 'desc' },
      take: 5,
      select: { summary: true, createdAt: true },
    });
    if (!pastSessions.length) return '';

    const historyText = pastSessions
      .reverse()
      .map((s) => `・${new Date(s.createdAt).toLocaleDateString('ja-JP')}：${s.summary}`)
      .join('\n');

    return `

【このお客様の過去の会話履歴】
以下はこのお客様（同じブラウザ）の過去の会話サマリーです。この文脈を踏まえて自然に会話を続けてください。
${historyText}`;
  } catch {
    return '';
  }
}

// ── ストリーミングレスポンス ────────────────────────────────
export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  try {
    const {
      messages,
      sessionKey,
      characterId,
      browserId,
      staySeconds,
    }: {
      messages: Message[];
      sessionKey?: string;
      characterId?: string;
      browserId?: string;
      staySeconds?: number;
    } = await req.json();

    if (!messages || !Array.isArray(messages)) {
      return NextResponse.json({ error: 'Invalid request' }, { status: 400 });
    }

    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      // .env が読めていない／キーが未設定。開発サーバーの再起動忘れもよくある原因です。
      console.error('[chat] ANTHROPIC_API_KEY が読み込めていません。.env を確認し、開発サーバーを再起動してください。');
      return NextResponse.json(
        { error: 'ANTHROPIC_API_KEY が設定されていません（.env を確認し、開発サーバーを再起動してください）' },
        { status: 500 },
      );
    }

    // 共通の指示と、このお客様だけの履歴。
    // 互いに関係がないので同時に取りに行きます。
    //
    // 学習モードで記録した内容も、ここで読みます。質問ごとに使う資料が変わるため、
    // 共通の指示（キャッシュ対象）には混ぜず、別のブロックにします。
    // 保存してすぐ次の質問から反映されるよう、30秒キャッシュにも通しません。
    const userText = [...messages].reverse().find((m) => m.role === 'user')?.content ?? '';
    // 取り込んだ資料は全件を渡さず、いまの質問に関係する部分だけを選びます。
    // 全件（約49万字）を毎回読み込むと、返答が始まるまでに10秒以上かかっていました。
    const recentUserTexts = messages
      .filter((m) => m.role === 'user')
      .map((m) => m.content)
      .reverse();
    const [sharedPrompt, docsBlock, personal, trainingBlock] = await Promise.all([
      getChatPrompt(characterId),
      getDocsBlock(recentUserTexts),
      pastContext(browserId),
      loadActiveTraining().then((entries) => buildTrainingBlock(entries, userText)),
    ]);

    // システムプロンプトを2つに分けて渡します。
    //
    // 1つ目は全員に共通の指示で、数万文字あります。
    // これまでは毎回まるごと送り直していたため、Anthropic側が毎回
    // 読み込み直していました。返事の1文字目が出るまでの待ち時間は、
    // ほとんどがこの読み込みです。
    //
    // cache_control を付けると、読み込んだ結果が向こうに残り、
    // 次からはそれを使い回します（既定で5分間、使うたびに延長）。
    // 会話が続いているあいだは、2通目以降がはっきり速くなります。
    //
    // 2つ目のお客様ごとの履歴は、人によって違うので使い回せません。
    // 混ぜると1つ目まで使い回せなくなるため、後ろに分けてあります。
    const system: { type: 'text'; text: string; cache_control?: { type: 'ephemeral'; ttl?: '5m' | '1h' } }[] = [
      // ttl 1h … 読み込み結果を覚えておく時間を1時間にします（既定は5分）。
      // 5分以上あくと、次の1通目が読み込み直しで遅くなるためです。
      { type: 'text', text: sharedPrompt, cache_control: { type: 'ephemeral', ttl: '1h' } },
    ];
    // 質問に関係する資料。質問ごとに変わるので、覚えさせる対象には入れません
    if (docsBlock) system.push({ type: 'text', text: docsBlock });
    if (personal) system.push({ type: 'text', text: personal });
    if (trainingBlock) system.push({ type: 'text', text: trainingBlock });

    const anthropicRes = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        stream: true,
        system,
        messages,
      }),
    });

    if (!anthropicRes.ok || !anthropicRes.body) {
      // Anthropic から返ってきたエラーをそのままログとレスポンスに出す（原因の切り分け用）
      const detail = await anthropicRes.text().catch(() => '');
      console.error(`[chat] Anthropic API error ${anthropicRes.status}:`, detail);
      return NextResponse.json(
        {
          error: `AIへの問い合わせに失敗しました（HTTP ${anthropicRes.status}）`,
          detail: process.env.NODE_ENV === 'development' ? detail : undefined,
        },
        { status: 500 },
      );
    }

    let fullText = '';

    const stream = new ReadableStream({
      async start(controller) {
        const reader = anthropicRes.body!.getReader();
        const decoder = new TextDecoder();

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;

            for (const line of decoder.decode(value, { stream: true }).split('\n')) {
              if (!line.startsWith('data: ')) continue;
              const data = line.slice(6).trim();
              if (data === '[DONE]' || !data) continue;
              try {
                const parsed = JSON.parse(data);

                // 読み込み結果を使い回せたかどうかを出しておきます。
                //   cache_read  … 使い回せた文字数（大きいほど速い）
                //   cache_write … 今回ぶんを覚えさせた文字数（初回はこちら）
                if (parsed.type === 'message_start') {
                  const u = parsed.message?.usage || {};
                  const read = u.cache_read_input_tokens ?? 0;
                  const write = u.cache_creation_input_tokens ?? 0;
                  console.log(
                    `[chat] 指示の読み込み: 使い回し ${read} / 新しく覚えた ${write} / そのまま ${u.input_tokens ?? 0}`
                    + `　（1文字目まで ${Date.now() - startedAt}ms）`,
                  );
                }

                if (parsed.type === 'content_block_delta' && parsed.delta?.type === 'text_delta') {
                  fullText += parsed.delta.text;
                  controller.enqueue(new TextEncoder().encode(parsed.delta.text));
                }
              } catch {
                /* パースできない行は無視 */
              }
            }
          }
        } finally {
          // ストリームを閉じる「前」に保存を終わらせる。
          // Vercel などのサーバーレス環境では、レスポンスが完了した時点で
          // 関数の実行が打ち切られることがある。「後で保存」にすると、
          // セッション行だけ作られてメッセージが残らない、という状態になる。
          try {
            await saveChatLog(messages, fullText, sessionKey, req, browserId, staySeconds);
          } catch (e) {
            console.error('[chat] ログ保存に失敗しました:', e);
          }
          controller.close();
        }
      },
    });

    return new Response(stream, {
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Transfer-Encoding': 'chunked',
        'X-Accel-Buffering': 'no', // リバースプロキシのバッファリング無効化
      },
    });
  } catch (error) {
    console.error('Chat API error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

// ── 会話ログの保存 ──────────────────────────────────────────
async function saveChatLog(
  messages: Message[],
  assistantResponse: string,
  sessionKey: string | undefined,
  req: NextRequest,
  browserId?: string,
  staySeconds?: number,
) {
  try {
    // 同じ会話は、同じ1件のログにまとめます。
    //   ・画面から会話の印（sessionKey）が届けば、それで探します
    //   ・届かない（古い画面など）ときは、同じブラウザの直近30分以内の会話を続きとみなします
    // 印が他の人の会話のものだった場合は、混ざらないよう使いません。
    let session = null as Awaited<ReturnType<typeof prisma.chatSession.findUnique>>;
    if (sessionKey) {
      session = await prisma.chatSession.findUnique({ where: { sessionKey } });
      if (session && browserId && session.browserId && session.browserId !== browserId) {
        session = null;
        sessionKey = undefined;
      }
    } else if (browserId) {
      session = await prisma.chatSession.findFirst({
        where: { browserId, updatedAt: { gte: new Date(Date.now() - SAME_CONVERSATION_MS) } },
        orderBy: { updatedAt: 'desc' },
      });
    }

    if (!session) {
      session = await prisma.chatSession.create({
        data: {
          sessionKey: sessionKey || crypto.randomUUID(),
          browserId: browserId || null,
          userAgent: req.headers.get('user-agent') || undefined,
          ipAddress: req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || undefined,
          staySeconds: staySeconds ?? null,
        },
      });
    } else {
      // 更新日時も動くので、「直近の会話」の判定に使えます
      await prisma.chatSession.update({
        where: { id: session.id },
        data: { staySeconds: staySeconds || undefined, browserId: browserId || undefined },
      });
    }

    const lastUserMessage = [...messages].reverse().find((m) => m.role === 'user');
    if (lastUserMessage) {
      // 個人情報をマスキングしてから保存
      const apiKey = process.env.ANTHROPIC_API_KEY || '';
      const [maskedUserContent, maskedAssistantContent] = await Promise.all([
        maskPii(lastUserMessage.content, apiKey),
        maskPii(assistantResponse, apiKey),
      ]);

      // ご質問と回答に、わざと1ミリ秒ずらした時刻を入れます。
      //
      // createMany は2件を1つの命令で入れるため、createdAt の既定値（now()）が
      // 両方まったく同じ時刻になります。
      // 読み出すとき createdAt だけで並べ替えると、同じ時刻どうしの順番は
      // データベースが決めるので、回答が先に出ることがありました。
      // （ページを閉じて開き直したとき、質問と回答が逆に見える原因です）
      const at = Date.now();
      await prisma.chatMessage.createMany({
        data: [
          {
            sessionId: session.id, role: 'user',
            content: maskedUserContent, createdAt: new Date(at),
          },
          {
            sessionId: session.id, role: 'assistant',
            content: maskedAssistantContent, createdAt: new Date(at + 1),
          },
        ],
      });

      const status = classifyResponse(assistantResponse);
      await prisma.questionLog.create({
        data: {
          sessionId: session.id,
          question: maskedUserContent,
          category: categorizeQuestion(lastUserMessage.content),
          keywords: extractKeywords(lastUserMessage.content),
          answerable: status === 'answered',
          status,
        },
      });
    }

    // 3往復以上になったら要約を作成（次回来訪時の文脈に使う）
    if (messages.length + 2 >= 6 && browserId) {
      // これも「後で」にすると実行前に関数が終了するため、ここで待つ
      await generateAndSaveSummary(session.id, messages, assistantResponse).catch(console.error);
    }
  } catch (error) {
    console.error('Failed to save chat log:', error);
  }
}

// ── 会話サマリーの生成・保存 ────────────────────────────────
async function generateAndSaveSummary(sessionId: string, messages: Message[], lastAssistantMessage: string) {
  try {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) return;

    const conversationText = [
      ...messages.map((m) => `${m.role === 'user' ? 'お客様' : 'AI'}：${m.content}`),
      `AI：${lastAssistantMessage}`,
    ].join('\n');

    const response = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 300,
        messages: [
          {
            role: 'user',
            content: `以下の接客チャットの会話を、次回の会話でAIが文脈を理解できるよう100文字以内で要約してください。お客様が何を聞いたか・何を重視しているか・どんな回答をしたかを簡潔にまとめてください。\n\n${conversationText}`,
          },
        ],
      }),
    });

    if (!response.ok) return;
    const data = await response.json();
    const summary = data.content?.[0]?.text || '';
    if (summary) {
      await prisma.chatSession.update({ where: { id: sessionId }, data: { summary } });
    }
  } catch (error) {
    console.error('Failed to generate summary:', error);
  }
}
