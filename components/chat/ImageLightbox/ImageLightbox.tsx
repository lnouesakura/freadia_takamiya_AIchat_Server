'use client';

// components/chat/ImageLightbox/ImageLightbox.tsx
// 画像をタップしたときに、画面いっぱいに拡大して見せます。
// 背景・×ボタン・Escキーのどれかで閉じます。
import { useEffect } from 'react';
import styles from './ImageLightbox.module.scss';

interface Props {
  url: string;
  caption?: string;
  onClose: () => void;
}

export default function ImageLightbox({ url, caption, onClose }: Props) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <div className={styles.overlay} role="dialog" aria-modal="true" aria-label="画像の拡大表示" onClick={onClose}>
      <button type="button" className={styles.close} onClick={onClose} aria-label="閉じる">
        ×
      </button>
      <figure className={styles.figure} onClick={(e) => e.stopPropagation()}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={url} alt={caption || ''} className={styles.image} />
        {caption && <figcaption className={styles.caption}>{caption}</figcaption>}
      </figure>
    </div>
  );
}
