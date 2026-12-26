# Swift thin-slice pilot: `updatePeers` ↔ web `updateUser`

Цель пилота — проверить, переносится ли общая модель function-flow графа graphKoda
на Swift-код Telegram macOS, не строя полноценный Swift-экстрактор.

Пилот намеренно тонкий: только структурный срез вокруг одной функции.

## Что извлекается

Swift → канонический словарь graphKoda (подмножество):

| Сущность | Как представлена |
|---|---|
| Функция | `Fn` + `Declaration` + `FunctionImplementation` (и `Method` для методов типа) |
| Параметр | `Parameter`; ребро `HAS_PARAMETER` от `Fn` |
| Вызов | `Call`; ребро `ENCLOSED_BY` к объемлющей `Fn`; `CALLS` к разрешённой `Fn` |
| Ветвление | `Branch` для `if` / `guard` / `switch`; `ENCLOSED_BY` к `Fn` |
| Цикл | `Loop` для `for` / `while`; `ENCLOSED_BY` к `Fn` |

`CALLS` строится только при однозначном разрешении. Для вызовов, чья цель не
попала в срез, на `Call` остаётся `targetStableId`; для неразрешённых —
`resolutionStatus` и `resolutionReason`.

Это **не** полный Swift-граф: нет value/data-flow, чтений/записей, аннотаций,
runtime-следа и вычисления выражений.

## Соответствие функций

| Web (`telegram-tt`) | Telegram macOS (`telegram-ios` / `TelegramCore`) |
|---|---|
| `updateUser` — редьюсер одного пользователя | `updatePeers` — точка входа для накопленных обновлений пользователей и чатов |
| `getUpdatedUser` — слияние частичного обновления, фильтр `min`, чистка undefined | `TelegramUser.merge` — слияние min/full-копий пользователя |
| `updateContactList` — поддержание списка контактов | `_internal_updatePeerIsContact` — побочные эффекты контактов/историй |
| `replaceUsers` — замена записи в `global.users.byId` | `updatePeersCustom` → `transaction.updatePeersInternal` + побочные эффекты |
| `apiUpdater.case 'updateUser'` — дополнительные действия (fullInfo, story visibility) | `updatePeerPresences` и соседние вызовы |

Соответствие не 1:1: web-редьюсер разбит по сущностям, а macOS-ядро обновляет
`AccumulatedPeers` (пользователи + чаты + presence) одной более крупной
функцией. Поэтому для сравнения выбран одинаковый принцип среза: root + прямые
разрешённые callees на глубину 1.

## Запуск

Нужны Node.js 22+, Python с `duckdb` из `.venv` graphKoda и локальный
`C:\GitHub\telegram-macos` с инициализированным `submodules/telegram-ios`.

```powershell
cd C:\GitHub\graphKoda\dev\swiftPilot
npm ci
npm run extract:update-peers

cd C:\GitHub\graphKoda
.\.venv\Scripts\python.exe dev\swiftPilot\compareWithWeb.py
node dev\swiftPilot\validateThinSlice.mjs dev\swiftPilot\out\update-peers-thin.json
```

`compareWithWeb.py` читает существующую DuckDB **read-only** и не пишет в Neo4j.
Swift-артефакты лежат только в `dev/swiftPilot/out/`.

Абстрактный экстрактор не привязан к Telegram: `thinSliceSwift.mjs` принимает
`--repo`, `--file`, `--fn`, repeatable `--search-root`, `--callee-depth`,
`--max-functions`, `--out`. Для проверки перегрузок есть `--start-line`.

## Что получилось

Источники:

- web: существующий канонический граф из
  `C:/GitHub/graphKoda-data/cache/function-flow.duckdb`,
  `telegram-tt@28ffcf710b15571e5a2f7bb3bdce3fc90fc8ec80`;
- Swift: `telegram-macos` root `46a3378ec`, submodule
  `telegram-ios@4334a025cfdfcbf10ed5d98d5f07914797e7c19f`.

Swift-срез: `updatePeers` (UpdatePeers.swift:142–222) + 7 прямых callees:
`TelegramUser.merge`, `_internal_updatePeerIsContact`, `updatePeersCustom`,
`updatePeerPresences`, `cachedPinnedMessageIdUpdate`, `cachedChannelData`,
`channelApplyingLocalInNews`.

| Метрика | Web: `updateUser` | Swift: `updatePeers` |
|---|---:|---:|
| Функции в срезе | 4 | 8 |
| Узлы | 39 | 284 |
| `Function` | 4 | 8 |
| `Parameter` | 10 | 20 |
| `Call` | 14 | 156 |
| `Branch` | 11 | 96 |
| `Loop` | 0 | 4 |
| Связи | 38 | 283 |
| `HAS_PARAMETER` | 10 | 20 |
| `ENCLOSED_BY` | 25 | 256 |
| `CALLS` | 3 | 7 |
| Разрешено вызовов | 8 / 14 (57.1%) | 18 / 156 (11.5%) |
| Цель в срезе / вне среза | 3 / 5 | 7 / 11 |

Индекс Swift по `TelegramCore/Sources`: 843 `.swift`-файла, 806 с `func`
разобрано, 7261 объявление функции, 17 файлов с синтаксическими ошибками
грамматики tree-sitter. Все 4 файла, из которых взяты функции среза, разобраны
без ошибок. 17 проблемных файлов не входят в срез.

## Вывод

1. **Верхнеуровневая модель близка.** Те же классы сущностей (`Fn`, `Parameter`,
   `Call`, `Branch`, `Loop`) и те же три связи (`HAS_PARAMETER`, `ENCLOSED_BY`,
   `CALLS`) покрывают осмысленный срез Swift-кода без введения новых типов.
   Jaccard по фактически встреченным типам связей — 1.0, по видам узлов — 0.8:
   разница только в `Loop`, которого нет в web-срезе, потому что web выражает
   итерации через `forEach`/`filter`; в каноническом словаре graphKoda `Loop`
   есть. Значит, общий словарь и форма хранения подходят и для Swift.
2. **Один-в-один функции не совпадают.** Web `updateUser` — маленький редьюсер
   (3 вызова). macOS-аналог — группа из 8 функций и 156 call sites: `updatePeers`
   шире по области действия (users + chats + presence), а слияние, запись в
   Postbox и побочные эффекты разнесены по `TelegramUser.merge`,
   `updatePeersCustom`, `updatePeerPresences`. Это вопрос границ извлекаемой
   функциональности, а не другой модели графа.
3. **Сырые счётчики не сравнимы напрямую.** 96 `Branch` в Swift против 11 в web
   — это разница синтаксиса (`switch`, `guard`, вложенные условия) и размера
   выбранной группы, а не разница схемы. Для продуктовых метрик понадобится
   нормализация: например, считать `switch` за одну точку ветвления с ветвями,
   а `forEach`/`filter` — за итерацию.
4. **Главный разрыв — не модель, а разрешение имён.** Существующий web-граф
   type-aware: 57% вызовов имеют `CALLS`. Тонкий Swift-резолвер без компилятора
   разрешил 18 из 156 (11.5%); 93 вызова — методы на переменных-доменных типах
   (`transaction.*`), 38 — внешние/неиндексированные (`CFAbsoluteTime…`,
   конструкторы, stdlib), 7 — не видны по простому имени. При этом 7 вызовов
   указывают внутрь среза — этого уже достаточно, чтобы получить скелет
   `updatePeers → merge / updatePeersCustom / updatePeerPresences / …`.
   Для сопоставимой полноты нужен SwiftSyntax/SourceKit или вывод типов
   параметров/локальных переменных; это следующий слой, а не смена модели.
5. **Для локального пайплайна.** Существующие DuckDB web и Neo4j не тронуты.
   Пилот подтверждает, что можно оставить общий graphKoda и добавить отдельный
   Swift-адаптер/инстанс с отдельными `dataRoot` и Neo4j database. Но тонкий
   JSON — ещё не контракт импорта: до записи в Neo4j нужно материализовать
   канонические Parquet/DuckDB, добавить provenance и проверить importer.

## Ограничения

- только синтаксическая структура; нет data-flow и выражений;
- member-calls разрешаются только если receiver — известный тип из индекса,
  `self` или имя в той же области; локальные типы переменных не выводятся;
- конструкторы, операторы, property accessors, generics-параметризация и
  trailing-closure overloads не моделируются как отдельные сущности;
- nested functions не становятся отдельными `Fn`; их вызовы приписаны объемлющей
  функции;
- индексация ограничена переданным `--search-root` (здесь
  `TelegramCore/Sources`), а не всем Swift-монорепозиторием;
- артефакт не загружался в Neo4j и не менял существующие web-данные.

## Файлы

- `thinSliceSwift.mjs` — абстрактный CLI-экстрактор Swift-среза.
- `compareWithWeb.py` — read-only проекция web-среза из DuckDB и сравнение.
- `validateThinSlice.mjs` — проверка целостности/структуры артефакта.
- `out/update-peers-thin.json` — Swift-срез.
- `out/update-user-web-slice.json` — нормализованный web-срез.
- `out/update-peers-comparison.json` — метрики и интерпретация.
