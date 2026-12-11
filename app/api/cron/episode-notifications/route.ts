
import { createSupabaseAdmin } from '@/lib/supabase/admin';
import { checkKodikEpisodeAvailability } from '@/lib/kodik-episode-availability';
import {
  escapeTelegramHtml,
  sendTelegramMessage,
  recordNotificationServiceHealth,
  NotificationError,
} from '@/lib/notifications-server';

import { beginOperationalJob } from '@/lib/operational-job-server';
import { getCronAuthorizationDiagnostics, isCronAuthorized } from '@/lib/server-request-auth';
import { createSystemJobObserver } from '@/lib/system-observability-server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const ANILIST_API_URL = 'https://graphql.anilist.co';
const LOOKBACK_SECONDS = 48 * 60 * 60;
const FUTURE_GRACE_SECONDS = 60;
const MAX_PAGES = 8;
const RETRY_AFTER_MS = 10 * 60 * 1000;

function unauthorizedCronResponse(request: Request) {
  console.warn('[Episode notifications] cron request rejected', {
    method: request.method,
    ...getCronAuthorizationDiagnostics(request),
  });
  return Response.json(
    { ok: false, error: 'unauthorized' },
    { status: 401, headers: { 'Cache-Control': 'no-store' } },
  );
}

const AIRING_QUERY = `
  query EpisodeNotificationSchedule(
    $page: Int
    $perPage: Int
    $from: Int
    $to: Int
  ) {
    Page(page: $page, perPage: $perPage) {
      pageInfo {
        hasNextPage
      }
      airingSchedules(
        airingAt_greater: $from
        airingAt_lesser: $to
        sort: TIME
      ) {
        id
        airingAt
        episode
        media {
          id
          idMal
          title {
            romaji
            english
            native
          }
        }
      }
    }
  }
`;

type AiringItem = {
  id: number;
  airingAt: number;
  episode: number;
  media?: {
    id: number;
    idMal?: number | null;
    title?: {
      romaji?: string | null;
      english?: string | null;
      native?: string | null;
    } | null;
  } | null;
};

type AiringResponse = {
  data?: {
    Page?: {
      pageInfo?: {
        hasNextPage?: boolean | null;
      } | null;
      airingSchedules?: Array<AiringItem | null> | null;
    } | null;
  };
  errors?: Array<{ message?: string }>;
};

type SubscriptionRow = {
  user_id: string;
  anime_id: number;
  anime_slug: string;
  anime_title: string;
  min_episode: number;
  enabled: boolean;
};

type DeliveryRow = {
  id: number;
  status: 'pending' | 'sent' | 'failed';
  attempts: number;
  attempted_at: string | null;
};

type WorkerStats = {
  ok: true;
  checked: number;
  matched: number;
  sent: number;
  failed: number;
  skipped?: number;
  playerAvailable?: number;
  waitingForPlayer?: number;
  availabilityUnknown?: number;
  budgetExhausted?: boolean;
  durationMs?: number;
};

async function successResponse(
  stats: WorkerStats,
  observer: ReturnType<typeof createSystemJobObserver>,
) {
  await recordNotificationServiceHealth({
    status:
      (stats.failed ?? 0) > 0 ||
      (stats.availabilityUnknown ?? 0) > 0 ||
      stats.budgetExhausted === true
        ? 'degraded'
        : 'ok',
    checked: stats.checked,
    matched: stats.matched,
    sent: stats.sent,
    failed: stats.failed,
    skipped: stats.skipped,
    playerAvailable: stats.playerAvailable,
    waitingForPlayer: stats.waitingForPlayer,
    availabilityUnknown: stats.availabilityUnknown,
    durationMs: stats.durationMs,
  });

  if (
    (stats.failed ?? 0) > 0 ||
    (stats.availabilityUnknown ?? 0) > 0 ||
    stats.budgetExhausted === true
  ) {
    await observer.degraded(
      stats.budgetExhausted
        ? 'notification_budget_exhausted'
        : 'notification_delivery_degraded',
      stats,
    );
  } else {
    await observer.success(stats);
  }

  return Response.json(stats, {
    headers: { 'Cache-Control': 'no-store' },
  });
}

async function fetchRecentAiringItems(nowSeconds: number) {
  const from = nowSeconds - LOOKBACK_SECONDS;
  const to = nowSeconds + FUTURE_GRACE_SECONDS;
  const items: AiringItem[] = [];

  let page = 1;
  let hasNextPage = true;

  while (hasNextPage && page <= MAX_PAGES) {
    const response = await fetch(ANILIST_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      cache: 'no-store',
      body: JSON.stringify({
        query: AIRING_QUERY,
        variables: {
          page,
          perPage: 50,
          from,
          to,
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`AniList HTTP ${response.status}`);
    }

    const payload = (await response.json()) as AiringResponse;

    if (payload.errors?.length) {
      throw new Error(payload.errors[0]?.message ?? 'AniList GraphQL error');
    }

    const pageData = payload.data?.Page;

    for (const item of pageData?.airingSchedules ?? []) {
      if (
        item?.media?.id &&
        Number.isSafeInteger(item.episode) &&
        item.episode > 0 &&
        item.airingAt <= nowSeconds
      ) {
        items.push(item);
      }
    }

    hasNextPage = pageData?.pageInfo?.hasNextPage === true;
    page += 1;
  }

  return Array.from(
    new Map(items.map((item) => [`${item.media!.id}:${item.episode}`, item])).values(),
  );
}

function scheduleTitle(item: AiringItem) {
  return (
    item.media?.title?.english?.trim() ||
    item.media?.title?.romaji?.trim() ||
    item.media?.title?.native?.trim() ||
    ''
  );
}

export async function POST(request: Request) {
  if (!isCronAuthorized(request)) return unauthorizedCronResponse(request);

  const startedAt = Date.now();
  const observer = createSystemJobObserver('episode-notifications');
  const permit = await beginOperationalJob('episode-notifications', {
    budgetMs: 50_000,
    leaseTtlSeconds: 90,
  });

  if (!permit.allowed) {
    await observer.skipped(permit.reason, { degraded: permit.degraded });
    return Response.json(
      { ok: true, skipped: true, reason: permit.reason },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const admin = createSupabaseAdmin();
  const nowSeconds = Math.floor(Date.now() / 1000);

  try {
    const airingItems = await fetchRecentAiringItems(nowSeconds);

    if (!airingItems.length) {
      return successResponse({
        ok: true,
        checked: 0,
        matched: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        durationMs: Date.now() - startedAt,
      }, observer);
    }

    const animeIds = [...new Set(airingItems.map((item) => item.media!.id))];

    const { data: subscriptionsData, error: subscriptionsError } = await admin
      .from('anime_notification_subscriptions')
      .select('user_id, anime_id, anime_slug, anime_title, min_episode, enabled')
      .eq('enabled', true)
      .in('anime_id', animeIds);

    if (subscriptionsError) throw subscriptionsError;

    const subscriptions = (subscriptionsData ?? []) as SubscriptionRow[];

    if (!subscriptions.length) {
      return successResponse({
        ok: true,
        checked: airingItems.length,
        matched: 0,
        sent: 0,
        failed: 0,
        skipped: 0,
        durationMs: Date.now() - startedAt,
      }, observer);
    }

    const userIds = [...new Set(subscriptions.map((item) => item.user_id))];

    const [profilesResult, settingsResult] = await Promise.all([
      admin
        .from('profiles')
        .select('id, telegram_id')
        .in('id', userIds),
      admin
        .from('notification_settings')
        .select('user_id, telegram_enabled, telegram_verified_at')
        .eq('telegram_enabled', true)
        .in('user_id', userIds),
    ]);

    if (profilesResult.error) throw profilesResult.error;
    if (settingsResult.error) throw settingsResult.error;

    const telegramByUser = new Map<string, string>();
    for (const row of profilesResult.data ?? []) {
      if (row.telegram_id != null) {
        telegramByUser.set(row.id, String(row.telegram_id));
      }
    }

    const enabledUsers = new Set(
      (settingsResult.data ?? [])
        .filter((row) => row.telegram_enabled && row.telegram_verified_at)
        .map((row) => row.user_id),
    );

    /*
     * AniList only tells us when an episode is scheduled to air. AnimeBox
     * must not notify until the episode is actually present in the primary
     * player provider. Check each anime/episode once per cron run, then reuse
     * that result for every subscribed user.
     */
    const subscribedAnimeIds = new Set(
      subscriptions.map((item) => item.anime_id),
    );
    const relevantSchedules = airingItems.filter((item) =>
      subscribedAnimeIds.has(item.media!.id),
    );
    const availabilityBySchedule = new Map<
      string,
      'available' | 'unavailable' | 'unknown'
    >();

    let playerAvailable = 0;
    let waitingForPlayer = 0;
    let availabilityUnknown = 0;
    let budgetExhausted = false;

    for (const schedule of relevantSchedules) {
      if (permit.shouldStop(8_000)) {
        budgetExhausted = true;
        break;
      }
      const animeId = schedule.media!.id;
      const key = `${animeId}:${schedule.episode}`;

      if (availabilityBySchedule.has(key)) continue;

      const availability = await checkKodikEpisodeAvailability(
        schedule.media?.idMal ?? null,
        schedule.episode,
        { verifyPlayerUrl: true },
      );

      availabilityBySchedule.set(key, availability.status);

      if (availability.status === 'available') {
        playerAvailable += 1;
      } else if (availability.status === 'unavailable') {
        waitingForPlayer += 1;
      } else {
        availabilityUnknown += 1;
        console.warn('[Episode notifications] Kodik availability unknown:', {
          animeId,
          shikimoriId: schedule.media?.idMal ?? null,
          episode: schedule.episode,
          reason: availability.reason,
          verifiedPlayerUrl: availability.verifiedPlayerUrl,
        });
      }
    }

    const schedulesByAnime = new Map<number, AiringItem[]>();
    for (const item of relevantSchedules) {
      const animeId = item.media!.id;
      const key = `${animeId}:${item.episode}`;

      if (availabilityBySchedule.get(key) !== 'available') {
        continue;
      }

      const bucket = schedulesByAnime.get(animeId) ?? [];
      bucket.push(item);
      schedulesByAnime.set(animeId, bucket);
    }

    let matched = 0;
    let sent = 0;
    let failed = 0;
    let skipped = 0;

    for (const subscription of subscriptions) {
      if (permit.shouldStop(8_000)) {
        budgetExhausted = true;
        break;
      }

      if (!enabledUsers.has(subscription.user_id)) continue;

      const chatId = telegramByUser.get(subscription.user_id);
      if (!chatId) continue;

      const schedules = schedulesByAnime.get(subscription.anime_id) ?? [];

      for (const schedule of schedules) {
        if (schedule.episode < Math.max(1, subscription.min_episode)) continue;

        matched += 1;

        const { data: existingData, error: existingError } = await admin
          .from('notification_deliveries')
          .select('id, status, attempts, attempted_at')
          .eq('user_id', subscription.user_id)
          .eq('anime_id', subscription.anime_id)
          .eq('episode', schedule.episode)
          .eq('channel', 'telegram')
          .maybeSingle();

        if (existingError) throw existingError;

        const existing = existingData as DeliveryRow | null;

        if (existing?.status === 'sent') {
          skipped += 1;
          continue;
        }

        if (
          existing?.status === 'pending' &&
          existing.attempted_at &&
          Date.now() - Date.parse(existing.attempted_at) < RETRY_AFTER_MS
        ) {
          skipped += 1;
          continue;
        }

        if (
          existing?.status === 'failed' &&
          existing.attempted_at &&
          Date.now() - Date.parse(existing.attempted_at) < RETRY_AFTER_MS
        ) {
          skipped += 1;
          continue;
        }

        const attemptedAt = new Date().toISOString();
        const nextAttempts = (existing?.attempts ?? 0) + 1;

        let deliveryId = existing?.id ?? null;

        if (deliveryId) {
          const { error } = await admin
            .from('notification_deliveries')
            .update({
              status: 'pending',
              attempts: nextAttempts,
              attempted_at: attemptedAt,
              error_code: null,
            })
            .eq('id', deliveryId);

          if (error) throw error;
        } else {
          const { data, error } = await admin
            .from('notification_deliveries')
            .insert({
              user_id: subscription.user_id,
              anime_id: subscription.anime_id,
              episode: schedule.episode,
              channel: 'telegram',
              status: 'pending',
              attempts: nextAttempts,
              attempted_at: attemptedAt,
            })
            .select('id')
            .single();

          if (error) {
            if ((error as { code?: string }).code === '23505') {
              skipped += 1;
              continue;
            }
            throw error;
          }

          deliveryId = data.id;
        }

        const title = subscription.anime_title || scheduleTitle(schedule) || 'Аниме';
        const siteUrl = (process.env.NEXT_PUBLIC_SITE_URL ?? 'https://youranimebox.com').replace(/\/$/, '');
        const watchUrl = `${siteUrl}/anime/${encodeURIComponent(subscription.anime_slug)}/episode/${schedule.episode}`;

        try {
          const telegram = await sendTelegramMessage({
            chatId,
            text:
              `🔔 <b>${escapeTelegramHtml(title)}</b>\n\n` +
              `<b>${schedule.episode}-я серия</b> уже появилась в плеере AnimeBox.\n` +
              'Можно смотреть прямо сейчас.',
            webAppUrl: watchUrl,
            buttonText: `▶ Смотреть ${schedule.episode} серию`,
          });

          // Telegram has accepted the message at this point. Count the external
          // delivery before persisting it, and never turn a DB write failure into
          // a Telegram send failure (which could cause a duplicate on the next run).
          sent += 1;
          const { error: deliveryPersistError } = await admin
            .from('notification_deliveries')
            .update({
              status: 'sent',
              telegram_message_id: telegram.messageId,
              sent_at: new Date().toISOString(),
              error_code: null,
            })
            .eq('id', deliveryId);

          if (deliveryPersistError) {
            failed += 1;
            console.error('[Episode notifications] Telegram accepted but delivery state could not be saved:', {
              userId: subscription.user_id,
              animeId: subscription.anime_id,
              episode: schedule.episode,
              code: 'delivery_state_persist_failed',
            });
          }
        } catch (error) {
          failed += 1;

          const code =
            error instanceof NotificationError
              ? error.code
              : 'telegram_send_failed';

          // A timeout/network failure may happen after Telegram accepted the send.
          // Keep it pending for the existing cooldown to avoid an immediate duplicate.
          await admin
            .from('notification_deliveries')
            .update(code === 'telegram_timeout' || code === 'telegram_network_error'
              ? { error_code: code }
              : { status: 'failed', error_code: code })
            .eq('id', deliveryId);

          if (code === 'telegram_write_access_required') {
            await admin
              .from('notification_settings')
              .update({
                telegram_enabled: false,
                telegram_verified_at: null,
                updated_at: new Date().toISOString(),
              })
              .eq('user_id', subscription.user_id);
          }

          console.warn('[Episode notifications] Telegram delivery failed:', {
            userId: subscription.user_id,
            animeId: subscription.anime_id,
            episode: schedule.episode,
            code,
          });
        }
      }
    }

    return successResponse({
      ok: true,
      checked: airingItems.length,
      matched,
      sent,
      failed,
      skipped,
      playerAvailable,
      waitingForPlayer,
      availabilityUnknown,
      budgetExhausted,
      durationMs: Date.now() - startedAt,
    }, observer);
  } catch (error) {
    await observer.failed(error, { durationMs: Date.now() - startedAt });
    console.error('[Episode notifications] cron failed:', error);

    await recordNotificationServiceHealth({
      status: 'failed',
      durationMs: Date.now() - startedAt,
      errorCode:
        error instanceof NotificationError
          ? error.code
          : error instanceof Error
            ? error.message.slice(0, 120)
            : 'cron_failed',
    });

    return Response.json(
      {
        ok: false,
        error: 'cron_failed',
        durationMs: Date.now() - startedAt,
      },
      {
        status: 500,
        headers: { 'Cache-Control': 'no-store' },
      },
    );
  } finally {
    await permit.release();
  }
}

export async function GET(request: Request) {
  if (isCronAuthorized(request)) {
    return POST(request);
  }

  return Response.json(
    {
      ok: true,
      service: 'animebox-episode-notifications',
      scheduler: 'supabase-cron',
      method: 'POST',
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}
