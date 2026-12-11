# AnimeBox — ТЗ: восстановление главной страницы и разгрузка Supabase на Cloudflare

**Патч:** Catalog DB Hotpaths & Home Feed Recovery  
**Дата:** 12 декабря 2026 года  
**Целевая ветка:** `main`  
**Рабочая ветка:** `fix/cloudflare-catalog-db-hotpaths-2026-12-12`  
**Production host:** Cloudflare Workers  
**Worker, фактически обслуживающий домен:** `animebox-opennext-preview`  
**База:** Supabase project `liwhdayjdiebxmunphma`  
**Ограничение выпуска:** сначала PR и проверка, затем применение SQL-миграции и отдельное подтверждение нового Cloudflare deployment.

---

## 1. Суть проблемы и обязательный результат

На мобильной главной AnimeBox одновременно наблюдались три симптома:

1. Блок «Что посмотреть сегодня?» не мог выбрать уверенную рекомендацию и показывал пустое состояние.
2. Блок «Популярные аниме» показывал ошибку загрузки.
3. Блок «Продолжающиеся» показывал ошибку загрузки.

При этом «Смотреть вместе» и расписание были видны. Это указывает не на общий отказ сайта, CSS или навигации, а на частичный сбой получения каталожных данных.

Цель патча — восстановить надёжную выдачу публичного каталога, устранить доказанный full-scan hot path в локальном поиске и уменьшить повторную нагрузку на Supabase при временных сбоях.

**Ожидаемое поведение после исправления:**

- популярное и онгоинги берутся из сохранённого проверенного каталога, когда основной внешний провайдер недоступен;
- при кратком сбое Supabase возвращается недавняя успешная публичная страница каталога, если она уже была загружена этим Worker isolate;
- ошибка одной секции не должна принудительно обнулять независимую секцию;
- локальный поиск на трёх и более символах использует существующий GIN trigram индекс;
- двухсимвольный ввод не запускает тяжёлые локальные SQL-запросы на каждый keypress; основной авторитетный поиск у провайдера остаётся доступен;
- ранжирование, формат ответа RPC, доступность просмотра, copyright restrictions, порядок провайдеров и пользовательская персонализация не ослабляются.

## 2. Зафиксированная архитектура — источник истины

На момент диагностики доменные Worker Routes Cloudflare для:

- `youranimebox.com/*`
- `www.youranimebox.com/*`

направлены на **`animebox-opennext-preview`**, а не на одноимённый старый Worker `animebox`.

На активном preview Worker:
- последняя опубликованная версия на момент проверки — `308473b1-1368-46e2-9fb7-3b3ad09485cd`;
- deployment был создан 11 декабря 2026 года;
- в bindings присутствует R2 cache bucket `animebox-opennext-preview-cache`;
- Worker Logs включены.

Ветка GitHub `main` на момент подготовки патча указывала на `56d0d460cad3edeb4ecf72dc56cb4dd3b9519bf2`. Развёрнутая версия имела annotation с commit `53109fff`; различие между этими двумя коммитами проверено отдельно, оно не является доказательством причины пустого каталога.

**Запрещено в рамках этого патча:**
- менять DNS records или Worker Routes;
- переключать домен на `animebox`, Railway либо другой сервис;
- менять Cloudflare account, project, production domain или R2 bucket;
- включать/отключать Workers, production routes или Vercel;
- менять Supabase region/compute tier;
- менять секреты, service role key, provider tokens или auth;
- менять Kodik/player endpoints, медиапайплайн, Telegram, платежи и пользовательские данные.

## 3. Диагностические доказательства

### 3.1 Cloudflare Worker Logs

Во время воспроизведения:
- `GET /api/anime?limit=12&page=1&order=ranked` отвечал HTTP 502;
- `GET /api/anime?limit=12&page=1&order=popularity&status=ongoing` отвечал HTTP 502;
- некоторые запросы `/api/anime?catalogSource=saved...` отвечали HTTP 503;
- запросы `/api/recommendations...` отвечали HTTP 502;
- `/api/schedule` в те же минуты возвращал HTTP 200.

Это подтверждает частичный отказ каталожной/рекомендательной цепочки, а не полный отказ Worker.

### 3.2 Supabase/PostgreSQL Logs

В PostgreSQL Logs за тот же период были обнаружены:
- SQLSTATE `57014` — `canceling statement due to statement timeout`;
- сообщения PostgREST `Warp server error: Thread killed by timeout manager`;
- таймауты функции `search_anime_hybrid_lexical_v4`;
- HTTP 500/504 на чтении `anime_saved_playable_catalog`;
- ошибки таймаута на запросах к `anime_search_documents` и отдельных RPC.

Проект Supabase отвечал статусом `ACTIVE_HEALTHY` при проверке. Поэтому нельзя утверждать, что проект был остановлен или paused; доказан именно медленный/отменённый SQL под нагрузкой.

### 3.3 Накопленная статистика PostgreSQL

На момент чтения `pg_stat_statements` (значения накопительные; дата последнего reset не установлена):
- `search_anime_hybrid_lexical_v4`: 5 121 вызов, среднее около 2 348 мс, 501 912 записанных temp blocks по 8 KiB (примерно 3.83 GiB накопительного spill);
- чтение `anime_saved_playable_catalog`: один вариант 19 857 вызовов, среднее около 418 мс;
- чтение `anime_availability`: 133 958 вызовов, среднее около 13,6 мс.

Счётчики накопительные: `pg_stat_database.stats_reset` был 25 августа 2026 года, `pg_stat_statements.stats_reset` — 15 сентября 2026 года. В `pg_stat_database` накоплено около 630 GB временных данных / 209 123 temp files (примерно 5.8 GB в день за период статистики). Это не данные только последних минут и не текущий RPS.

### 3.4 Воспроизведение тяжёлого SQL

На production БД был выполнен read-only `EXPLAIN ANALYZE`:

```sql
select * from public.search_anime_hybrid_lexical_v4('naruto', 20);
```

Результат:
- фактическое время — примерно 3 282 мс;
- план вызова функции не раскрывал внутренние CTE;
- при разборе candidate predicate обнаружено, что выражение вида `LIKE ... OR similarity ... OR word_similarity ...` приводило к последовательному сканированию всех 5 970 документов, несмотря на существующий GIN trigram индекс.

Отдельная проверка показала, что раздельный word-similarity candidate lookup обращается к существующему `anime_search_documents_search_trgm_idx` и возвращает кандидатов примерно за 35 мс в конкретном тестовом запуске. Это время относится только к candidate retrieval, а не ко всему RPC, API, сети или пользовательскому LCP.

### 3.5 Сохранение множества кандидатов

Старый candidate set и новый вариант сравнивались на 20 русских и английских регрессионных запросах из поискового набора, включая:
- `naruto`, `narut`, `naruta`;
- `bleach`, `friren`, `freeren`;
- `one piece`, `one peice`;
- `магичиская битва`, `магическая битва`, `фрирен`, `ван писс`;
- `tokyo revengers`, `kimetsu no yaiba`, `solo leveling`;
- контекстные длинные фразы.

В этой проверке новый candidate set дал **0 удалённых и 0 добавленных ID**. Это выборка текущего каталога, а не математическое доказательство для всех будущих строк. Поэтому после применения миграции обязательна повторная проверка ключевых регрессионных запросов.

## 4. Область изменения

| Область | Изменение | Причина |
|---|---|---|
| SQL RPC v4 | заменить OR/full-scan candidate retrieval на индексные ветки по длине запроса | убрать доказанное последовательное сканирование |
| `search-index-server.ts` | не вызывать локальный fuzzy/instant поиск для менее чем 3 символов | двухсимвольная `LIKE '%xx%'` нагрузка не селективна |
| search suggestions API/UI | не отправлять локальные suggestion запросы для 2 символов | один typed-query не должен порождать тяжёлый SQL на каждый символ |
| saved catalog reader | добавить bounded cache только публичных страниц | при коротком сбое БД вернуть недавнюю успешную страницу |
| saved catalog query | игнорировать отдельные токены короче 3 символов; если значимых токенов нет — не обращаться в БД | не выполнять wildcard scan по двум буквам |
| tests/docs | добавить регрессионные проверки и журнал решения | закрепить SQL-план и ограничения |

Не требуется изменение структуры таблиц/колонок, RLS, grants, секретов или инфраструктурных сервисов. Разрешены только три additive non-unique B-tree индекса exact slug lookup, подробно описанные в разделах 5.4–5.5.

## 5. SQL: индексный candidate retrieval

### 5.1 Сохранить контракт RPC

Нельзя менять:
- имя `public.search_anime_hybrid_lexical_v4`;
- аргументы `(query_text text, match_count integer default 20)`;
- табличную форму результата;
- поле `similarity_score` и виды совпадений;
- порядок сортировки, shape closeness и пороги финального score;
- `SECURITY INVOKER`;
- `search_path`;
- grants: execute остаётся только у `service_role`.

### 5.2 Новая схема candidate retrieval

Использовать два взаимоисключающих indexed branches:
- ровно 3 нормализованных символа — `search_text LIKE '%query%'`, GIN trigram;
- 4 и более символов — `query <% search_text`, word-similarity GIN trigram.

Двухсимвольный локальный поиск прекращается до вызова RPC в приложении. В SQL двухсимвольный запрос возвращает пустой candidate set как дополнительная защита.

Ветка 4+ символов больше не должна использовать:
- `OR` между разными predicate;
- full-string similarity `search_text % query`, которая на длинном `search_text` не давала уникальных кандидатов в проверенной регрессии;
- `LIKE '%query%'` поверх всей коллекции при длинном запросе, если word-similarity branch уже возвращает тот же candidate set.

ID выбираются отдельно, затем документы соединяются по PK `anime_search_documents_pkey`. Дальнейшее вычисление рейтинга остаётся неизменным.

### 5.3 Проверки после миграции

Для каждой проверки сохранить:
- точный query string;
- число кандидатов;
- число конечных результатов;
- первые 5 `anime_id`;
- `EXPLAIN (ANALYZE, BUFFERS)`;
- подтверждение использования `anime_search_documents_search_trgm_idx`;
- отсутствие Seq Scan по `anime_search_documents` для запросов длиной 4+.

Если индекс не используется либо регрессионные ID изменились, миграцию не считать принятой.

## 5.4 Exact slug lookup indexes

PostgreSQL statement statistics showed roughly 99k exact-slug reads in each of `anime_search_documents` and `anime_catalog`. The former had no B-tree slug index and its `EXPLAIN ANALYZE` showed Seq Scan over 5,970 rows, 1,176 shared buffers and approximately 939 ms in one observed run. Both tables contain duplicate slugs, so use non-unique indexes only:

- `anime_search_documents(slug) INCLUDE (anime_id)`;
- `anime_catalog(slug) INCLUDE (id)`;
- `seo_anime_index(slug) INCLUDE (anime_id)` (migration `20261211194911 / seo_anime_index_slug_lookup_v1`).

The indexes were applied in migration `20261211193752 / catalog_slug_lookup_indexes_v1`. Verification showed Index Only Scan on both tables, zero heap fetches, 3 shared pages (1 hit + 2 read) and approximately 2.6 ms / 2.5 ms respectively. These are single-query observations, not percentile measurements.

## 5.5 SEO slug lookup index

`pg_stat_statements` showed approximately 99,046 exact reads of `seo_anime_index` by `slug`, with a cumulative mean around 100 ms. The table had 9,613 live rows and no B-tree index on `slug`. One observed plan used Seq Scan and read 490 shared buffers (the tested value had no matching row, so all rows were checked).

Production migration `20261211194911 / seo_anime_index_slug_lookup_v1` adds a non-unique covering index:

```sql
create index if not exists seo_anime_index_slug_lookup_idx
  on public.seo_anime_index using btree (slug) include (anime_id);
```

No duplicate non-null slugs were observed in the production check, but the index remains deliberately non-unique so this performance patch does not introduce a new data-integrity constraint. Post-migration verification used Index Only Scan, zero heap fetches, two shared pages and approximately 3.99 ms for the controlled lookup. This is a single query measurement, not a p95.

## 6. Короткие поисковые запросы

### 6.1 Ограничение локального поиска

Минимальная длина локального fuzzy/instant/suggestions запроса — 3 символа после нормализации. Это применяется в:
- `searchLocalAnimeIndex`;
- `searchInstantLocalIndex`;
- `/api/search/instant`;
- `/api/search/suggestions`;
- клиенте `SearchSuggestions`.

При запросе из 2 символов:
- локальный instant preview возвращает пустой локальный набор без SQL;
- suggestions не обращается в Supabase и не запускает фоновой provider bootstrap;
- основная поисковая форма и авторитетный `/api/anime` не блокируются этим правилом и могут продолжить запрос к провайдеру.

### 6.2 Saved catalog fallback

В сохранённом каталоге слова длиной менее 3 символов не становятся самостоятельными PostgREST `ILIKE '%word%'` фильтрами. Если после нормализации не осталось значимых слов, функция возвращает пустую страницу без SQL. В многословном запросе короткие частицы пропускаются, а значимые токены остаются.

Это касается только резервного локального каталога. Это не должно менять parsing structured queries, provider search и title intent.

## 7. Кэш публичного каталога

### 7.1 Что кэшируется

Только результат `getSavedCatalogPage`, который является общедоступной частью каталога и не содержит пользовательской истории, cookie, авторизации, entitlement или платежных данных.

Ключ должен включать все фильтры и пагинацию:
- `limit`, `page`, `order`, `status`;
- нормализованный `search`;
- `genre`, `genres`, `tags`, `studioNames`;
- `year`, `format`, `season`.

### 7.2 Ограничения кэша

- TTL: 20 секунд;
- stale-if-error: 90 секунд;
- максимум завершённых ключей: 64;
- максимум памяти: 6 MiB;
- кэшировать только непустой успешный результат;
- не кэшировать ошибки и пустые ответы;
- при превышении лимита сохранять текущую bounded eviction политику общего `createPublicResultCache`;
- кэш не общий между Worker isolates и не является заменой CDN/R2 persistent cache.

### 7.3 Поведение при сбое

Если свежая загрузка упала, но в пределах stale-if-error есть предыдущий успешный ответ, вернуть его. Circuit breaker продолжает фиксировать ошибку и ограничивать последующие обращения к БД. Платежи, Auth, пользовательские запросы и записи не используют этот кэш.

## 8. Изменения, которые запрещены

- Увеличивать statement timeout, REST timeout или provider budget только ради исчезновения ошибки.
- Убирать проверку `anime_availability` или помечать неизвестные карточки playable.
- Возвращать результаты, которые не прошли verified availability.
- Отключать RLS или публиковать `service_role`.
- Кэшировать per-user recommendations, session state или пользовательские фильтры.
- Добавлять Redis, отдельный cache server, новый Worker или новую БД в этом патче.
- Делать `ANALYZE`, `VACUUM`, `REINDEX`, менять compute tier или очищать данные без отдельного доказательства необходимости.
- Включать deployment, который меняет production host routing.

## 9. Регрессионные проверки

Обязательные локальные проверки:
1. `catalog-db-hotpaths:check` — статический контракт SQL/cache/min query.
2. `catalog-instant-fastpath.cjs` — 2-символьный запрос не делает read/RPC; поисковая выдача для 3+ символов сохраняет fuzzy fallback.
3. `catalog-recovery-fix.cjs` — повтор одинаковой публичной страницы обслуживается кэшем; схема fallback, RU/EN пагинация и circuit breaker не регрессируют.
4. `search-intelligence:check` — русский/английский search contract, transliteration и structured search.
5. `npx tsc --noEmit`.
6. ESLint затронутых TypeScript файлов.
7. `npm run build` с существующими prebuild guards.

SQL validation:
- parity query для regression corpus;
- `EXPLAIN ANALYZE` на 3-, 4- и 6+-символьных запросах;
- подтверждение GIN index path;
- повторный прямой вызов RPC, сравнение результата и latency;
- никаких принудительных нагрузочных тестов на production.

## 10. Приёмка

### SQL/БД
- 4+ символа: план использует GIN trigram, не Seq Scan на `anime_search_documents`;
- candidate IDs для регрессионного корпуса не меняются;
- нет новых таблиц/колонок/grants; добавляются только три неуникальных B-tree индекса exact slug lookup, описанные в ТЗ;
- нет роста числа fallback-ветвей или дополнительных запросов при ошибке.

### API
- `/api/anime` возвращает 200 при доступном провайдере или при успешном saved fallback;
- краткий сбой Supabase не обнуляет уже закэшированную непустую страницу;
- `/api/recommendations` использует существующие bounded public candidate cache и saved fallback без нового fan-out;
- `/api/schedule` остаётся независимым и продолжает отвечать 200;
- HTTP 502/503 не маскируются пустым успешным ответом при реальном отказе всех источников.

### UX
- популярное и онгоинги показывают карточки при наличии проверенного snapshot;
- рекомендации не называют fallback персональной рекомендацией;
- короткий локальный запрос не создаёт перегрузку Supabase;
- проверка доступности просмотра не обходится.

### Performance targets
Это цели для controlled production verification, а не обещание до замеров:
- warm local lexical RPC p95: ≤ 500 мс;
- saved catalog page p95: ≤ 500 мс в обычном состоянии БД;
- отсутствие повторяющихся SQLSTATE 57014 от поискового RPC в controlled test;
- снижение количества повторных одинаковых saved-catalog reads за счёт bounded cache.

Пороговые значения пересматриваются по фактическим p50/p95/p99 после публикации, а не по синтетическому тесту одного запроса.

## 11. План выпуска

1. Проверить изменения в отдельной GitHub ветке и создать PR в `main`.
2. Прогнать тесты, TypeScript, lint и production build.
3. Сверить SQL migration с фактической функцией на Supabase.
4. Применить SQL-функцию и три неуникальных B-tree индекса exact slug lookup; никаких table rewrite или миграции пользовательских данных.
5. Перепроверить production RPC и GIN plan.
6. После merge убедиться, что Cloudflare GitHub integration собирает нужный `main` commit именно в `animebox-opennext-preview`.
7. Проверить Worker deployment, HTTP API и логи.
8. Оставить доменные routes на текущем preview Worker без изменений.

## 12. Откат

- SQL rollback: восстановить тело `search_anime_hybrid_lexical_v4` из предшествующей миграции `20261006113022_indexed_lexical_search_v4.sql` без изменения grants.
- При необходимости откатить только индексную часть: `DROP INDEX IF EXISTS public.anime_search_documents_slug_lookup_idx;`, `DROP INDEX IF EXISTS public.anime_catalog_slug_lookup_idx;`, `DROP INDEX IF EXISTS public.seo_anime_index_slug_lookup_idx;`. Эти индексы не меняют строки данных; удаление может вернуть прежнюю нагрузку на exact slug reads.
- Код rollback: revert PR commit(s) либо возврат предыдущих версий файлов.
- Процессный cache очищается естественно при рестарте Worker; для экстренного отката не требуется удалять данные.
- Не делать rollback всей Supabase миграционной истории и не менять domain routes.

## 13. Что этот патч не доказывает

- Один замер SQL не доказывает стабильный p95 на весь день.
- Worker Logs не доказывают, что все пользователи видели ровно те же API ответы.
- Успех сборки не доказывает, что новый Worker deployment активен.
- GIN candidate plan не доказывает снижение LCP без браузерного измерения.
- Process cache не является durable кэшем между Cloudflare isolates.

После выпуска повторно собирать SQL logs, Worker status codes и реальные homepage responses. Только эти данные подтверждают восстановление production.


---

## 14. Фактический статус реализации — 12 декабря 2026

### Выполнено

- Применены три production-миграции: `20261211193136 / search_v4_indexed_candidates_v1`, `20261211193752 / catalog_slug_lookup_indexes_v1` и `20261211194911 / seo_anime_index_slug_lookup_v1`.

- Подтверждён действующий Worker: `animebox-opennext-preview`; доменные Worker Routes не менялись.
- В отдельной ветке подготовлены изменения короткого поиска, кэша публичных сохранённых страниц, тестовые контракты и данное ТЗ.
- SQL-функция `search_anime_hybrid_lexical_v4(text, integer)` заменена миграцией `20261211193136_search_v4_indexed_candidates_v1`. Именно эту версию Supabase записал в migration history; файл репозитория использует тот же префикс версии.
- После применения подтверждено: функция остаётся `SECURITY INVOKER`; `anon` и `authenticated` не имеют EXECUTE; `service_role` имеет EXECUTE.
- Проверочный `EXPLAIN ANALYZE` candidate retrieval использует `anime_search_documents_search_trgm_idx` и PK lookup, время конкретного запуска — около 36 мс.
- Exact slug lookups после индексных миграций используют Index Only Scan с 0 heap fetches; контрольные планы — около 2.6 мс для `anime_search_documents`, 2.5 мс для `anime_catalog` и 3.99 мс для `seo_anime_index`.
- Повторная проверка 20 русских и английских запросов: 0 удалённых и 0 добавленных candidate IDs относительно старого предиката.
- `EXPLAIN ANALYZE` полного RPC после применения: первый запуск около 2,13 с, повторный контрольный запуск около 463 мс. Это отдельные наблюдения при меняющейся нагрузке, не p95 и не гарантия скорости каждого запроса.
- Проверочный вызов вернул 20 Naruto результатов с прежними полями и типами совпадения; точный «Наруто» остался первым с score 1.000.

### Остаточный дорогой путь

После добавления slug-индексов отдельно измерена полная страница `anime_saved_playable_catalog`: контрольный `EXPLAIN ANALYZE` с сортировкой и LIMIT 13 занял около 764 мс, обработав 4 288 строк до сортировки. План по-прежнему читает `anime_search_documents` последовательно и join-ит проверенные availability rows. Это не тот exact-slug lookup, который только что исправлен, и новый индекс slug не должен искусственно менять этот план. На первом этапе повторные чтения должны сократиться за счёт bounded stale cache после deployment. Если в реальных Worker logs после публикации остаются 57014/504 на saved catalog, нужен отдельный профиль view/порядка сортировки и, возможно, пересмотр публичного snapshot-представления. До этого нельзя менять таймауты или строить materialized view вслепую.

### Ещё не завершено

- Изменения TypeScript/UI пока находятся в отдельной ветке и не опубликованы в Cloudflare Worker.
- Из-за отсутствия сетевого доступа к GitHub из локального контейнера не удалось выполнить локальные Node/TypeScript/ESLint/build команды. Они включены в PR/CI-план; до их фактического результата нельзя объявлять сборку пройденной.
- Кэш saved catalog и guard на коротких запросах вступят в силу только после merge и deployment актуального `main` в `animebox-opennext-preview`.
- Не выполнено браузерное подтверждение главной страницы после deployment; только Worker/API логи и реальные SQL-проверки могут закрыть этот пункт.

### Решение по rollout

SQL-функция уже исправлена и проверена отдельно. Кодовая часть должна пройти GitHub checks до merge. После merge необходимо подтвердить, что Cloudflare опубликовал новый commit именно в `animebox-opennext-preview`, не меняя routes, затем проверить `/api/anime`, `/api/recommendations`, популярное и онгоинги на реальном мобильном браузере.
