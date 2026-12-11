'use client';

// components/chat/ChatWidget/ChatWidget.tsx
// AIチャット本体。ストリーミング表示・履歴復元・音声読み上げ（任意）を担当します。
//
// ■ 見た目について
// Figma「F656_フリーディア大楠」コーディング用（node 1027:18）に合わせています。
//   ・閉じた状態　… 右下に「AI チャットサポート」のタブだけ（node 1027:19）
//   ・通常表示　　… 389 × 464 のパネル（node 1027:91）
//   ・拡大表示　　… 画面いっぱい。会話欄が中央に寄ります（node 1027:302）
//   ・画像つき回答… 拡大表示のとき、左に画像、右に会話欄（node 1027:202）
//
// ■ 2通りの置き方
//   floating … ページの上に浮かせます（トップページ app/page.tsx はこちら）
//   それ以外 … 与えられた枠いっぱいに広がります（/chat をiframeで貼るときはこちら）
import { useState, useEffect, useRef, useCallback } from 'react';
import ChatPanelHeader from '@/components/chat/ChatPanelHeader/ChatPanelHeader';
import ChatMessages, { Message } from '@/components/chat/ChatMessages/ChatMessages';
import ChatInput from '@/components/chat/ChatInput/ChatInput';
import QuickQuestions, { SuggestionSection } from '@/components/chat/QuickQuestions/QuickQuestions';
import MediaPane from '@/components/chat/MediaPane/MediaPane';
import ConsentGate from '@/components/chat/ConsentGate/ConsentGate';

import { CHARACTERS, CharacterId } from '@/lib/characters';
import { useSpeech } from '@/hooks/useSpeech';
import { classifyResponse } from '@/lib/analyzeQuestion';
import { getPropertyTitle } from '@/lib/getPropertyTitle';
import { splitMedia } from '@/lib/chatMedia';
import { CONSENT_KEY } from '@/lib/consent';
import { TRAINING_ID_PREFIX, TRAINING_PARAM } from '@/lib/trainingMode';
import styles from './ChatWidget.module.scss';

// 2回目以降の質問候補を、自動で見える位置まで送るまでの時間
const FOLLOWUP_SCROLL_DELAY_MS = 20000;

/** 会話をまとめる印を作ります。randomUUID が無い古い環境でも動くようにしています */
function newSessionKey(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch {
    /* 下の代わりの作り方を使います */
  }
  return `s-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}
/** 画像つきの回答のとき。画像が候補を押し出すので、早めに候補まで送る */
const FOLLOWUP_SCROLL_DELAY_IMAGE_MS = 3000;

const BROWSER_ID_KEY = 'ai_chat_browser_id';
const SENTENCE_END = /[。！？\n]/;

// 音声読み上げが有効かどうか（.env.local の NEXT_PUBLIC_ENABLE_VOICE で切り替え）
const VOICE_ENABLED = process.env.NEXT_PUBLIC_ENABLE_VOICE === 'true';

// 埋め込み先の物件サイトのURL。設定しておくと、そのサイトにだけ通知します。
// 例）NEXT_PUBLIC_EMBED_ORIGIN=https://freadia-takamiya.example.jp
const EMBED_ORIGIN = process.env.NEXT_PUBLIC_EMBED_ORIGIN || '*';

// 読み上げ用にURLや装飾記号を落とす（画面表示には影響しません）
const stripForSpeech = (s: string) =>
  s
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/[^\s　）)」』]+/g, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/【([^】]+)】/g, '$1')
    .replace(/\*/g, '')
    .trim();

interface Props {
  /** ページの上に浮かせるか。トップページは true、/chat は false */
  floating?: boolean;
  /** 最初からパネルを開いた状態にするか */
  defaultOpen?: boolean;
  /** 新しい利用者として会話を始める（過去の会話を引き継がない） */
  newSession?: boolean;
}

/**
 * チャットを出しているページのURLを返します。
 *
 * ページごとに違う「よくあるご質問」を出すために使います。
 * 窓（iframe）の中からは親ページのURLを直接読めないので、
 * 貼り付け側（aichat.php）が ?page= に入れて渡します。
 * 入っていないときは、参照元（referrer）で代用します。
 */
function hostPage(): string {
  if (typeof window === 'undefined') return '';
  try {
    const p = new URLSearchParams(window.location.search).get('page');
    if (p) return p;
    if (window.self !== window.top && document.referrer) return document.referrer;
    return window.location.pathname;
  } catch {
    return '';
  }
}

export default function ChatWidget({
  floating = false,
  defaultOpen = true,
  newSession = false,
}: Props) {
  // 担当キャラクターは1人だけです（個別の名前はありません。lib/characters.ts）
  const characterId: CharacterId = 'aoi';
  const character = CHARACTERS[characterId];

  const [propertyTitle, setPropertyTitle] = useState('AIコンシェルジュ');
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [isLoading, setIsLoading] = useState(false);

  /** いま出している質問候補 */
  const [suggestions, setSuggestions] = useState<SuggestionSection[]>([]);
  /** すでに出した・聞かれた質問。同じものを出し続けないために覚えます */
  const askedRef = useRef<string[]>([]);

  // ── 表示の状態 ──
  const [expanded, setExpanded] = useState(false);      // 拡大表示中か
  const [open, setOpen] = useState(defaultOpen);        // 閉じていないか
  const [embedded, setEmbedded] = useState(false);      // iframe で貼られているか
  const [narrow, setNarrow] = useState(false);          // スマホなど幅の狭い画面か
  // 同意の画面を出すかどうか。
  // 画面がちらつかないよう、確かめるまでは null（まだ分からない）にしておきます。
  const [consented, setConsented] = useState<boolean | null>(null);

  // ── 学習モード ──
  // URLに ?training=… が付いて開かれたときだけ入ります（lib/trainingMode.ts）。
  // 販売員がお客様役で質問し、AIの回答を直して覚えさせるモードです。
  const [trainingKey, setTrainingKey] = useState('');
  const [trainingMatrices, setTrainingMatrices] = useState<{ code: string; title: string }[]>([]);
  const [trainingToast, setTrainingToast] = useState('');
  const isTraining = trainingKey !== '';

  const browserIdRef = useRef<string>('');
  // このページを開いてから閉じるまでの会話を、管理画面のログで1つにまとめるための印。
  // 最初に送るときに作り、以降の送信で同じものを渡します。
  const sessionKeyRef = useRef<string>('');
  const startTimeRef = useRef<number>(Date.now());

  const { voiceEnabled, isSpeaking, enqueue, stop, toggleVoice, playFile } = useSpeech(characterId);

  // 親ページ（物件サイト）へ知らせる
  const notifyHost = useCallback((action: 'expand' | 'collapse' | 'close' | 'open') => {
    if (typeof window === 'undefined' || window.parent === window) return;
    window.parent.postMessage({ type: 'freadia-chat', action }, EMBED_ORIGIN);
  }, []);

  // 冒頭の挨拶メッセージ
  const buildGreeting = (title: string): Message => ({
    role: 'assistant',
    content: `${title}専属のコンシェルジュAIでございます。\n\n間取りや価格、周辺環境など、気になることを何でもお聞かせください。`,
  });

  // browserId に紐づく過去の会話を復元
  const loadHistory = async (bid: string): Promise<Message[]> => {
    if (!bid) return [];
    try {
      const r = await fetch(`/api/history?browserId=${encodeURIComponent(bid)}`);
      const d = await r.json();
      return (d.messages || []) as Message[];
    } catch {
      return [];
    }
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const inFrame = window.parent !== window;
    setEmbedded(inFrame);

    // iframe で貼られているときは、窓の中の文書が動かないようにします。
    // 窓は楕円ボタンぶん（53px）しかないことがあり、少しでもずれると
    // ボタンの上が切れて見えます。中身は会話欄だけがスクロールします。
    if (inFrame) {
      document.documentElement.style.overflow = 'hidden';
      document.body.style.overflow = 'hidden';

      // 会話欄の端まで来たあと、そのまま後ろのサイトが動いてしまうのを止めます。
      //
      // ブラウザは「この要素でこれ以上スクロールできない」と分かると、
      // 1つ外側へ送ります。窓の中の文書も動けないので、最後は窓の外＝
      // 貼り付け先のサイトへ届き、ページごと動いてしまいます。
      document.documentElement.style.overscrollBehavior = 'none';
      document.body.style.overscrollBehavior = 'none';
    }

    // ただし overscroll-behavior だけでは足りません。
    //
    // ヘッダーの帯や入力欄のように「そもそもスクロールできない場所」の上で
    // 回したときは、ブラウザがその場で窓の外へ送ってしまい、
    // overscroll-behavior は効きません（実測で確認済み）。
    // そこで、中にスクロールできる場所が無いときだけ、ここで打ち切ります。
    //
    // 中にスクロールできる場所があるときは何もしません。
    // そちらは overscroll-behavior: contain が端で止めてくれます。
    const canScrollInside = (start: EventTarget | null): boolean => {
      let n = start instanceof Element ? start : null;
      while (n && n !== document.body && n !== document.documentElement) {
        const oy = getComputedStyle(n).overflowY;
        if ((oy === 'auto' || oy === 'scroll') && n.scrollHeight > n.clientHeight) return true;
        n = n.parentElement;
      }
      return false;
    };
    const keepInside = (e: Event) => {
      if (!canScrollInside(e.target)) e.preventDefault();
    };
    if (inFrame) {
      document.addEventListener('wheel', keepInside, { passive: false });
      document.addEventListener('touchmove', keepInside, { passive: false });
    }

    // 同意済みかどうか。
    // Safari は別サイトの iframe からの localStorage を遮断するため、
    // 読めないときは「まだ同意していない」として毎回お見せします。
    // 法的な確認なので、分からないときは出すほうを選んでいます。
    try {
      setConsented(localStorage.getItem(CONSENT_KEY) === '1');
    } catch {
      setConsented(false);
    }

    // 幅の狭い画面では、左に画像を出す2段組みにしません（styles の $bp-sm と同じ値）
    const mq = window.matchMedia('(max-width: 640px)');
    const syncNarrow = () => setNarrow(mq.matches);
    syncNarrow();
    mq.addEventListener('change', syncNarrow);

    // 学習モードかどうか。URLの ?training= の値が正しいかは、サーバーに確かめます。
    // 貼り付け側（aichat.php）が、合言葉を iframe のURLに渡します。
    const checkTraining = async (): Promise<string> => {
      try {
        const v = new URLSearchParams(window.location.search).get(TRAINING_PARAM);
        if (!v) return '';
        const r = await fetch('/api/training', { headers: { 'x-training-key': v } });
        const d = await r.json();
        if (!d?.enabled) return '';
        setTrainingMatrices(Array.isArray(d.matrices) ? d.matrices : []);
        return v;
      } catch {
        return ''; // 確かめられなければ通常モード
      }
    };

    const startConversation = (tKey: string) => {
      if (tKey) setTrainingKey(tKey);

      // 会話ログを束ねる識別ID。
      // newSession のときは新しく発行し直し、前回の続きを引き継ぎません。
      //
      // ※ 物件サイトに iframe で貼ると、Safari は別サイト扱いで localStorage を
      //    遮断します。そのとき localStorage に触るだけで例外が出るため、
      //    読み書きの両方を try で囲っています。
      //    使えない場合は毎回新しい会話として始まります（履歴は引き継ぎません）。
      let id: string | null = null;
      if (!newSession && !tKey) {
        try {
          id = localStorage.getItem(BROWSER_ID_KEY);
        } catch {
          /* localStorage が使えない環境では毎回新規あつかい */
        }
      }
      if (!id) {
        if (tKey) {
          // 学習モードは別の識別IDで会話します。お客様としての履歴には混ざらず、
          // 管理画面のログでも train- の印で見分けられます。
          id = `${TRAINING_ID_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
        } else {
          id = `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
          try {
            localStorage.setItem(BROWSER_ID_KEY, id);
          } catch {
            /* localStorage が使えない環境では何もしない */
          }
        }
      }
      browserIdRef.current = id;
      startTimeRef.current = Date.now();

      Promise.all([getPropertyTitle(), newSession || tKey ? [] : loadHistory(id)]).then(([title, history]) => {
        setPropertyTitle(title);
        setMessages([buildGreeting(title), ...history]);
      });
    };

    void checkTraining().then(startConversation);

    return () => {
      mq.removeEventListener('change', syncNarrow);
      document.removeEventListener('wheel', keepInside);
      document.removeEventListener('touchmove', keepInside);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 親ページ（物件サイト）側のボタンからの指示を受け取る
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      const data = e.data;
      if (!data || data.type !== 'freadia-chat-host') return;
      if (data.action === 'expand') { setOpen(true); setExpanded(true); }
      if (data.action === 'collapse') { setOpen(true); setExpanded(false); }
      if (data.action === 'close') { setOpen(false); }
      if (data.action === 'open') { setOpen(true); }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  // 音声ONにした瞬間にウェルカムボイスを再生
  const prevVoiceEnabled = useRef(false);
  useEffect(() => {
    if (voiceEnabled && !prevVoiceEnabled.current) {
      playFile('/first_voice_aoi.mp3');
    }
    prevVoiceEnabled.current = voiceEnabled;
  }, [voiceEnabled, playFile, characterId]);

  // 同意が済んだら、そのページ向けの「よくあるご質問」を取りに行きます。
  // 同意前に出しても押せないので、済んでからにしています。
  // お客様が最初の質問を送ったあと（2回目以降）は、候補を会話の下に置く。
  // 冒頭のあいさつ文だけの間は、従来どおり入力欄の上に出す
  const followUp = messages.some((m) => m.role === 'user');
  const scrollRef = useRef<HTMLDivElement>(null);

  // 回答が終わって候補が出たら、少し待って自動で下まで送って候補を見せる。
  // 文章だけの回答は20秒（読み終わるまで待つ）。
  // 画像つきの回答は、画像が大きくて候補が画面の外に出てしまうので、短く待ちます。
  // 画像はあとから読み込まれて高さが変わるため、読み込みが終わるたびに送り直します。
  // お客様が自分でスクロールし始めたら、自動送りはやめます。
  const lastReplyHasImage = (() => {
    const last = [...messages].reverse().find((m) => m.role === 'assistant');
    return !!last && splitMedia(last.content).images.length > 0;
  })();
  useEffect(() => {
    const el = scrollRef.current;
    if (!followUp || isLoading || !el || !suggestions.some((s) => s.questions.length)) return;

    let stopped = false;
    let armed = false; // 一度送ったあとだけ、画像の読み込みに合わせて送り直す
    const toBottom = () => el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    const cancel = () => {
      stopped = true;
      window.clearTimeout(timer);
    };
    const onImageLoad = () => {
      if (!stopped && armed) toBottom();
    };
    const timer = window.setTimeout(
      () => {
        if (stopped) return;
        toBottom();
        armed = true;
      },
      lastReplyHasImage ? FOLLOWUP_SCROLL_DELAY_IMAGE_MS : FOLLOWUP_SCROLL_DELAY_MS,
    );
    el.addEventListener('wheel', cancel, { passive: true });
    el.addEventListener('touchmove', cancel, { passive: true });
    // load は泡立たないので、捕まえる側（capture）で受けます
    el.addEventListener('load', onImageLoad, true);
    return () => {
      cancel();
      el.removeEventListener('wheel', cancel);
      el.removeEventListener('touchmove', cancel);
      el.removeEventListener('load', onImageLoad, true);
    };
  }, [followUp, isLoading, suggestions, lastReplyHasImage]);

  const loadedSuggestions = useRef(false);
  useEffect(() => {
    if (consented !== true || loadedSuggestions.current) return;
    loadedSuggestions.current = true;
    void loadSuggestions('');
    // loadSuggestions は毎回作り直されますが、呼ぶのは1回だけなので追いません
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [consented]);

  // ── ストリーミング中に、文が完成したそばから読み上げキューへ送る ──
  const streamBufferRef = useRef('');
  const sentPosRef = useRef(0);

  const flushSentences = useCallback(
    (text: string, force = false) => {
      if (!voiceEnabled) return;
      const unsent = text.slice(sentPosRef.current);
      let cursor = 0;
      while (cursor < unsent.length) {
        const match = SENTENCE_END.exec(unsent.slice(cursor));
        if (!match) break;
        const endIndex = cursor + match.index + 1;
        const sentence = unsent.slice(cursor, endIndex).trim();
        cursor = endIndex;
        const spoken = stripForSpeech(sentence);
        if (spoken.length >= 2) enqueue(spoken, characterId);
      }
      sentPosRef.current += cursor;
      if (force) {
        const rest = stripForSpeech(text.slice(sentPosRef.current).trim());
        if (rest.length >= 2) enqueue(rest, characterId);
        sentPosRef.current = text.length;
      }
    },
    [voiceEnabled, enqueue, characterId],
  );

  /**
   * 質問候補を取りに行きます。
   *
   * lastUserText が空なら冒頭の候補、入っていれば
   * その話題に沿った候補が返ります。
   * 失敗しても何もしません（ボタンが出ないだけで、会話は続けられます）。
   */
  const loadSuggestions = async (lastUserText = '') => {
    try {
      const res = await fetch('/api/suggestions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pageUrl: hostPage(), lastUserText, asked: askedRef.current }),
      });
      if (!res.ok) return;
      const d = await res.json();
      const sections: SuggestionSection[] = Array.isArray(d?.sections) ? d.sections : [];
      setSuggestions(sections);
    } catch {
      /* 候補が出ないだけなので、何もしません */
    }
  };

  const handleSend = async (content?: string) => {
    const text = content ?? input.trim();
    if (!text || isLoading) return;

    // 実際に聞かれたことだけを覚えます。
    // 画面に出しただけの候補は消しません（押されなかった質問は残します）。
    askedRef.current = [...askedRef.current, text].slice(-60);

    const userMessage: Message = { role: 'user', content: text };
    const updatedMessages = [...messages, userMessage];
    setMessages(updatedMessages);
    setInput('');
    setIsLoading(true);
    stop();

    streamBufferRef.current = '';
    sentPosRef.current = 0;

    // 空のアシスタント吹き出しを先に出す（ドットアニメーション）
    setMessages((prev) => [...prev, { role: 'assistant', content: '' }]);

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: updatedMessages.map(({ role, content }) => ({ role, content })),
          characterId,
          browserId: browserIdRef.current || undefined,
          sessionKey: (sessionKeyRef.current ||= newSessionKey()),
          staySeconds: Math.floor((Date.now() - startTimeRef.current) / 1000),
        }),
      });

      if (!res.ok || !res.body) {
        // サーバー側のエラー内容をそのまま画面に出す（設定ミスの切り分け用）
        const info = await res.json().catch(() => null);
        throw new Error(info?.detail || info?.error || `HTTP ${res.status}`);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();

      while (true) {
        const { done, value } = await reader.read();

        if (done) {
          flushSentences(streamBufferRef.current, true);
          const finalText = streamBufferRef.current;
          setMessages((prev) => {
            const next = [...prev];
            next[next.length - 1] = {
              role: 'assistant',
              content: finalText,
              status: classifyResponse(finalText),
            };
            return next;
          });
          break;
        }

        streamBufferRef.current += decoder.decode(value, { stream: true });
        const currentText = streamBufferRef.current;
        flushSentences(currentText);
        setMessages((prev) => {
          const next = [...prev];
          next[next.length - 1] = { role: 'assistant', content: currentText };
          return next;
        });
      }
    } catch (e) {
      const detail = e instanceof Error ? e.message : '';
      setMessages((prev) => {
        const next = [...prev];
        next[next.length - 1] = {
          role: 'assistant',
          content:
            '申し訳ございません。一時的な通信エラーが発生いたしました。しばらく経ってから再度お試しください。' +
            (process.env.NODE_ENV === 'development' && detail ? `\n\n[開発用] ${detail}` : ''),
        };
        return next;
      });
    } finally {
      setIsLoading(false);
      // 返答が終わってから、いま聞かれたことに沿った候補を出します
      void loadSuggestions(text);
    }
  };

  // 直近のAI回答に画像が含まれていれば、拡大表示のとき左の枠に出します
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const mediaImages = lastAssistant ? splitMedia(lastAssistant.content).images : [];
  const showMedia = expanded && !narrow && mediaImages.length > 0;

  const toggleExpand = () => {
    const next = !expanded;
    setExpanded(next);
    notifyHost(next ? 'expand' : 'collapse');
  };

  const handleClose = () => {
    stop();
    setOpen(false);
    notifyHost('close');
  };

  const handleOpen = () => {
    setOpen(true);
    notifyHost('open');
  };

  const handleAgree = () => {
    setConsented(true);
    try {
      localStorage.setItem(CONSENT_KEY, '1');
    } catch {
      // 保存できない環境では、次に開いたときにもう一度お見せします
    }
  };

  const rootClass = [
    styles.root,
    floating ? styles.rootFloating : '',
    expanded ? styles.rootWide : '',
    embedded ? '' : styles.rootStandalone,
    open ? '' : styles.rootClosed,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={rootClass}>
      {/*
        閉じるボタンを押してもパネルは画面に残したまま、
        透明度と大きさだけを変えています。
        入れ替えてしまうとアニメーションが途切れるためです。
        閉じているあいだは visibility: hidden になるので、
        キーボード操作でも触れません。
      */}
      <button
        type="button"
        className={styles.launcher}
        onClick={handleOpen}
        tabIndex={open ? -1 : 0}
        aria-hidden={open}
      >
        <img src="/image/chat/icon-chat.svg" alt="" width={29} height={22.8948} />
        <span>AI チャットサポート</span>
      </button>

      <div className={styles.panel} aria-hidden={!open}>
        <ChatPanelHeader
          expanded={expanded}
          onToggleExpand={toggleExpand}
          onClose={handleClose}
          voice={
            VOICE_ENABLED
              ? {
                  enabled: voiceEnabled,
                  isSpeaking,
                  onToggle: toggleVoice,
                  onStop: stop,
                }
              : undefined
          }
        />

        {consented === false ? (
          <ConsentGate onAgree={handleAgree} />
        ) : (
        <div className={styles.body}>
          {showMedia && <MediaPane images={mediaImages} />}

          <div
            className={`${styles.column} ${showMedia ? styles.columnMedia : ''} ${
              expanded && !showMedia ? styles.columnCentered : ''
            }`}
          >
            <div className={styles.inner}>
              {isTraining && (
                <div className={styles.trainingBar}>
                  <strong>学習モード</strong>
                  <span>お客様役で質問し、回答の下のボタンで教えてください</span>
                </div>
              )}
              {trainingToast && <div className={styles.trainingToast}>{trainingToast}</div>}
              <div className={styles.scroll} ref={scrollRef}>
                <div className={styles.scrollMessages}>
                  <ChatMessages
                    messages={messages}
                    isLoading={isLoading}
                    character={character}
                    isSpeaking={isSpeaking}
                    onStopSpeech={stop}
                    hideInlineMedia={showMedia}
                    training={
                      isTraining
                        ? {
                            matrices: trainingMatrices,
                            browserId: browserIdRef.current,
                            trainingKey,
                            onSaved: (verdict) => {
                              setTrainingToast(
                                verdict === 'ok'
                                  ? 'この受け答えを参考資料として記録しました'
                                  : '記録しました。次の回答から、この内容を踏まえて答えます',
                              );
                              window.setTimeout(() => setTrainingToast(''), 3000);
                            },
                          }
                        : undefined
                    }
                  />
                </div>

                {/*
                  2回目以降の質問候補は、回答が読みづらくならないよう
                  会話の下（スクロールすると出てくる位置）に置きます。
                  回答から20秒ほどたつと、自動で下まで送ります。
                */}
                {followUp && (
                  <div className={styles.followUp}>
                    <QuickQuestions
                      onSelect={(q) => handleSend(q)}
                      disabled={isLoading}
                      wide={expanded && !showMedia}
                      sections={suggestions}
                      hidden={isLoading}
                    />
                  </div>
                )}
              </div>

              {/*
                お客様が話しかけたら隠します。消さずに畳んでいるのは、
                すっと閉じる動きをつけるためです。
                常に出しておきたい場合は hidden の指定を外してください。
              */}
              {!followUp && (
                <QuickQuestions
                  onSelect={(q) => handleSend(q)}
                  disabled={isLoading}
                  wide={expanded && !showMedia}
                  sections={suggestions}
                  hidden={isLoading}
                />
              )}

              <ChatInput
                value={input}
                onChange={setInput}
                onSend={handleSend}
                onStopSpeech={stop}
                disabled={isLoading}
                showMic={VOICE_ENABLED}
              />
            </div>
          </div>
        </div>
        )}
      </div>
    </div>
  );
}
