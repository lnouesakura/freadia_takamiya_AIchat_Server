'use client';

// components/chat/ImageLightbox/ImageLightbox.tsx
// 画像をタップしたときに、画面いっぱいに拡大して見せます。
//
//   PC     … ホイール（トラックパッドのスクロール）で拡大・縮小、ドラッグで移動
//   スマホ … 二本指で拡大・縮小、一本指で移動
//
// 閉じるには、画像の外をタップ・×ボタン・Escキーのどれかを使います。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import styles from './ImageLightbox.module.scss';

interface Props {
  url: string;
  caption?: string;
  onClose: () => void;
}

const MAX_SCALE = 5;

type View = { scale: number; x: number; y: number };
type Point = { x: number; y: number };

export default function ImageLightbox({ url, caption, onClose }: Props) {
  const [view, setView] = useState<View>({ scale: 1, x: 0, y: 0 });
  // スクロールの受け口は後から付けるので、要素は state で持ちます
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement>(null);

  /** いま画面に触れている指（マウス） */
  const pointers = useRef(new Map<number, Point>());
  /** 触り始めてから指が動いたか。動いていたら「タップで閉じる」にしません */
  const moved = useRef(false);
  const downOnImage = useRef(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  /** 画面上の座標を、表示枠の中心からの位置にします */
  const fromCenter = useCallback(
    (clientX: number, clientY: number): Point => {
      const r = stage!.getBoundingClientRect();
      return { x: clientX - r.left - r.width / 2, y: clientY - r.top - r.height / 2 };
    },
    [stage],
  );

  /** 画像が画面の外へ行ってしまわないようにします */
  const clamp = useCallback(
    (v: View): View => {
      const img = imgRef.current;
      const scale = Math.min(MAX_SCALE, Math.max(1, v.scale));
      if (!img || !stage || scale === 1) return { scale, x: 0, y: 0 };
      const maxX = Math.max(0, (img.offsetWidth * scale - stage.clientWidth) / 2);
      const maxY = Math.max(0, (img.offsetHeight * scale - stage.clientHeight) / 2);
      return {
        scale,
        x: Math.min(maxX, Math.max(-maxX, v.x)),
        y: Math.min(maxY, Math.max(-maxY, v.y)),
      };
    },
    [stage],
  );

  /** from の位置にあった点を to へ動かしながら、factor 倍にします */
  const zoomAt = useCallback(
    (from: Point, to: Point, factor: number) => {
      setView((v) => {
        const scale = Math.min(MAX_SCALE, Math.max(1, v.scale * factor));
        const k = scale / v.scale;
        return clamp({ scale, x: to.x - (from.x - v.x) * k, y: to.y - (from.y - v.y) * k });
      });
    },
    [clamp],
  );

  // ホイールは preventDefault が要るので、React の onWheel ではなく直接付けます
  useEffect(() => {
    if (!stage) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const p = fromCenter(e.clientX, e.clientY);
      // トラックパッドのピンチは ctrlKey 付きで細かい値が届くため、強めに効かせます
      const speed = e.ctrlKey ? 0.01 : 0.002;
      zoomAt(p, p, Math.exp(-e.deltaY * speed));
    };
    // iOS Safari がページ全体を拡大してしまうのを止めます
    const stop = (e: Event) => e.preventDefault();
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('gesturestart', stop);
    return () => {
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('gesturestart', stop);
    };
  }, [stage, fromCenter, zoomAt]);

  const handlePointerDown = (e: React.PointerEvent) => {
    if (pointers.current.size === 0) {
      moved.current = false;
      downOnImage.current = e.target === imgRef.current;
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent) => {
    const prev = pointers.current.get(e.pointerId);
    if (!prev) return;
    const next = { x: e.clientX, y: e.clientY };
    if (Math.hypot(next.x - prev.x, next.y - prev.y) < 1) return;

    const other = Array.from(pointers.current).find(([id]) => id !== e.pointerId)?.[1];
    pointers.current.set(e.pointerId, next);
    moved.current = true;

    if (other) {
      // 二本指：指の間隔の変化で拡大し、中点の移動で画像を動かします
      const before = Math.hypot(prev.x - other.x, prev.y - other.y);
      const after = Math.hypot(next.x - other.x, next.y - other.y);
      if (before === 0) return;
      zoomAt(
        fromCenter((prev.x + other.x) / 2, (prev.y + other.y) / 2),
        fromCenter((next.x + other.x) / 2, (next.y + other.y) / 2),
        after / before,
      );
    } else {
      setView((v) => clamp({ ...v, x: v.x + next.x - prev.x, y: v.y + next.y - prev.y }));
    }
  };

  const handlePointerEnd = (e: React.PointerEvent) => {
    pointers.current.delete(e.pointerId);
  };

  const handleClick = () => {
    if (!moved.current && !downOnImage.current) onClose();
  };

  // 会話欄の中に置くと、その枠に閉じ込められるので body の直下に出します
  return createPortal(
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="画像の拡大表示">
      <div
        ref={setStage}
        className={styles.stage}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
        onClick={handleClick}
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          ref={imgRef}
          src={url}
          alt={caption || ''}
          draggable={false}
          className={`${styles.image} ${view.scale > 1 ? styles.imageZoomed : ''}`}
          style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
        />
      </div>
      {caption && <p className={styles.caption}>{caption}</p>}
      <button type="button" className={styles.close} onClick={onClose} aria-label="閉じる">
        ×
      </button>
    </div>,
    document.body,
  );
}
