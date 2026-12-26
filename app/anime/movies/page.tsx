import type { Metadata } from 'next';
import SeoAnimeLanding from '@/components/SeoAnimeLanding';
import { getSavedCatalogPage } from '@/lib/saved-catalog-server';

export const revalidate = 1800;
const path = '/anime/movies';
const title = 'Аниме-фильмы';
const description = 'Полнометражные аниме по рейтингу. Выбери фильм на вечер или открой каталог, чтобы найти аниме по жанру, студии и году выхода.';

export const metadata: Metadata = {
  title: 'Аниме-фильмы — полнометражные аниме по рейтингу',
  description,
  alternates: { canonical: path },
  openGraph: { title, description, url: path, type: 'website' },
};

export default async function MoviesPage() {
  const page = await getSavedCatalogPage({ format: 'MOVIE', order: 'ranked', page: 1, limit: 36 })
    .catch(error => {
      console.warn('[SEO movies] Saved collection unavailable', error);
      return null;
    });
  return (
    <SeoAnimeLanding
      title={title}
      description={description}
      path={path}
      items={page?.anime ?? []}
      collectionStatus={page ? 'ready' : 'unavailable'}
      catalogHref="/search?format=MOVIE"
      breadcrumbs={[
        { label: 'AnimeBox', path: '/' },
        { label: 'Каталог', path: '/search' },
        { label: title, path },
      ]}
    />
  );
}
