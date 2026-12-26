'use client';

import type { ComponentProps } from 'react';
import AnimeImage from '@/components/AnimeImage';
import styles from './HomeSchedulePoster.module.css';

type ImageSource = ComponentProps<typeof AnimeImage>['image'];

export default function HomeSchedulePoster({
  image, title, englishName, malId,
}: {
  malId?: number | null;
  image?: ImageSource;
  title: string;
  englishName?: string | null;
}) {
  return (
    <span className={styles.poster}>
      <AnimeImage
        malId={malId}
        image={image}
        alt=""
        englishName={englishName ?? undefined}
        className={styles.image}
        sizes="44px"
        quality={60}
        sourcePreference="compact"
        preset="tiny"
      />
      <span className={styles.monogram} aria-hidden="true">{title.trim().charAt(0).toLocaleUpperCase('ru-RU') || 'А'}</span>
    </span>
  );
}
