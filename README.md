# drop-zone
DROP ZONE CS2 Website

---

## О платформе (`DEMO_MODE=true`)

Современная веб-платформа открытия кейсов и апгрейда скинов **CS2**, построенная на **Next.js 15 App Router**, **TypeScript**, **Tailwind CSS**, **Framer Motion** и **Prisma + PostgreSQL**.

> **Важно:** платформа работает строго в режиме `DEMO_MODE=true`. Реальные денежные операции, платежи, депозиты, выводы и торговля предметами полностью отключены и заблокированы на уровне сервера — все механики используют исключительно виртуальные демо-кредиты **DZ**.

## Стек технологий

- **Framework:** Next.js 15 (App Router)
- **Язык:** TypeScript (`strict: true`)
- **Стилизация:** Tailwind CSS
- **Анимации:** Framer Motion (живая лента дропов, рулетка кейсов, колесо апгрейда)
- **ORM и БД:** Prisma 7 + PostgreSQL (`@prisma/adapter-pg`, поддержка внешнего PostgreSQL и локального персистентного PGlite-демона)
- **Безопасность:** `HttpOnly` HMAC-SHA256 демо-сессии с отзывом и TTL, доверенная цепочка прокси (`TRUST_PROXY` / `TRUSTED_PROXY_HOPS`), CSRF `Origin`-проверка (`APP_ORIGIN` / `ALLOWED_ORIGINS`), CSP `frame-ancestors`, лимит размера тела запросов (`413`), серверный rate limiting до чтения тела/БД, PostgreSQL транзакционные блокировки и `Idempotency-Key` с 24ч TTL
- **Режим работы:** `DEMO_MODE=true` (принудительный, без возможности отключения)

## Архитектура проекта

```text
drop-zone/
├── prisma/
│   ├── migrations/          # SQL-миграции PostgreSQL
│   ├── schema.prisma        # Модели PostgreSQL (User, DemoSession, IdempotencyRecord, Case, Skin, CaseItem, InventoryItem, DropLog, UpgradeLog)
│   └── seed.ts              # Наполнение БД стартовым демо-каталогом
├── scripts/
│   ├── ensure-prisma-engine.mjs # Установка WASM SchemaEngine в изолированных средах
│   ├── migrate.ts           # Проверка контрольных сумм и применение SQL-миграций
│   ├── pg-daemon.mjs        # Локальный персистентный демон PostgreSQL (PGlite на 127.0.0.1:5432)
│   └── prisma-wasm-engine.mjs   # JSON-RPC мост официального @prisma/schema-engine-wasm
├── src/
│   ├── app/
│   │   ├── api/
│   │   │   ├── cases/              # GET /api/cases, POST /api/cases/[slug]/open
│   │   │   ├── demo/               # POST /api/demo/refill, POST /api/demo/reset
│   │   │   ├── drops/live/         # GET /api/drops/live
│   │   │   ├── health/             # GET /api/health
│   │   │   ├── inventory/sell/     # POST /api/inventory/sell
│   │   │   ├── session/            # GET /api/session, DELETE /api/session (отзыв сессии)
│   │   │   └── upgrade/            # POST /api/upgrade
│   │   ├── cases/[slug]/    # Интерактивная страница открытия кейса
│   │   ├── inventory/       # Виртуальный демо-инвентарь пользователя
│   │   ├── upgrade/         # Лаборатория демо-апгрейда скинов
│   │   ├── globals.css
│   │   ├── layout.tsx
│   │   └── page.tsx         # Главная страница DROP ZONE
│   ├── components/
│   │   ├── cases/           # HeroBanner, CaseCard, CaseCatalog, CaseOpeningArena
│   │   ├── layout/          # LiveDropsTicker, Navbar, Footer
│   │   └── ui/              # Векторные иллюстрации скинов и кейсов CS2
│   ├── context/
│   │   └── DemoStateContext.tsx # Клиентская синхронизация с серверной сессией PostgreSQL
│   ├── instrumentation.ts   # Стартовая проверка DEMO_MODE=true и криптостойкости SESSION_SECRET
│   ├── lib/
│   │   ├── repositories/    # Чтение каталога кейсов и скинов из PostgreSQL
│   │   ├── auth-session.ts  # Подписанные HttpOnly-сессии, проверка срока действия и отзыв
│   │   ├── case-engine.ts   # Клиентские утилиты отображения
│   │   ├── config.ts        # Конфигурация приложения, принудительный DEMO_MODE и редкости CS2
│   │   ├── demo-data.ts     # Базовый каталог кейсов и скинов для сидирования
│   │   ├── prisma.ts        # Пул соединений PostgreSQL и транзакционные блокировки
│   │   ├── security.ts      # Валидация SESSION_SECRET, CSRF Origin-защита и rate limiting
│   │   ├── serializers.ts   # Сериализация серверных DTO
│   │   └── server-game-engine.ts # Серверный CSPRNG и идемпотентность транзакций
│   └── types/
│       └── index.ts         # Доменные типы TypeScript
├── tests/                   # Модульные и интеграционные тесты безопасности и конкурентности
├── prisma.config.ts         # Конфигурация Prisma 7 для PostgreSQL
└── .env.example             # Шаблон переменных окружения (без предзаполненных секретов)
```

## Быстрый старт

1. Скопируйте `.env.example` в `.env` и сгенерируйте индивидуальный криптостойкий `SESSION_SECRET` (минимум 32 символа высокой энтропии — сервер откажется запускаться с пустым или слабым секретом):
   ```bash
   cp .env.example .env
   # Сгенерируйте уникальный секрет и запишите его в SESSION_SECRET в файле .env:
   openssl rand -hex 32
   ```
2. Установите зависимости:
   ```bash
   npm install
   ```
3. При локальном запуске без внешнего сервера PostgreSQL запустите встроенный демон БД (данные сохраняются на диск в `.pgdata/` и привязаны к `127.0.0.1:5432`):
   ```bash
   npm run pg:daemon
   ```
4. Сгенерируйте Prisma Client, примените миграции и начальный сид:
   ```bash
   npm run db:setup
   ```
5. Запустите dev-сервер:
   ```bash
   npm run dev
   ```

## Команды проверки

- `npm run db:validate` — реальная валидация схемы Prisma (`prisma validate`)
- `npm run db:generate` — генерация типизированного Prisma Client (`prisma generate`)
- `npm run db:migrate:deploy` — применение SQL-миграций Prisma (`prisma migrate deploy`)
- `npm run db:migrate:status` — проверка статуса миграций БД (`prisma migrate status`)
- `npm run db:seed` — наполнение каталога кейсов и скинов в PostgreSQL
- `npm run typecheck` — проверка типов TypeScript (`tsc --noEmit`)
- `npm run lint` — проверка ESLint
- `npm test` — модульные и интеграционные тесты (безопасность, CSRF, сессии, идемпотентность, гонки)
- `npm run build` — production-сборка Next.js 14
