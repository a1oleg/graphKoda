# Canonical Architecture Graph v0

Второй уровень после Syntax Graph / commonProcess: семь независимых проекций
над синтаксическим/архитектурным графом, объединяемые в
`graphKoda.canonicalArchitecture.v0`.

```text
Syntax Graph
   ├─ Process       execution units / CFG
   ├─ Event         invocation / dispatch / trigger
   ├─ State         input / component / stored state
   ├─ Dependency    call / module / service dependency
   ├─ Effect        semantic externally observable / refined effect
   ├─ Contract      signature / parameters / guarantees
   └─ Lifecycle     creation / activation / invocation / exit
          ↓
Canonical Architecture Graph
          ↓
Business Process Graph (следующий уровень, пока не реализован)
```

## Запуск

```powershell
.\.venv\Scripts\python.exe graph\architecture-extract\architecture_extract.py `
  --language typescript `
  --function src/global/reducers/users.ts:65:7:81:1 `
  --out ..\graphKoda-data\architecture-extract\updateUser.ts.architecture.json

.\.venv\Scripts\python.exe graph\architecture-extract\architecture_extract.py `
  --language swift `
  --function submodules/telegram-ios/submodules/TelegramCore/Sources/UpdatePeers.swift:142:0:222:1 `
  --out ..\graphKoda-data\architecture-extract\updatePeers.swift.architecture.json
```

По умолчанию эффекты используют `process-extract/refinements/update-v1.json`;
без `--mapping` (или если не передать mapping в `extract_architecture`) Effect
проекция возвращает 0 узлов и предупреждение, а не догадки.

## Формат узла/ребра

```json
{
  "id": "arch:effect:swift:persist_user_record",
  "kind": "effect",
  "subtype": "semantic_effect",
  "label": "persist_user_record",
  "properties": {"targets": ["updatePeersInternal"]},
  "evidence": ["<syntax stableId / common process id>"],
  "confidence": "hypothesis",
  "extractor": "effect.v0"
}
```

У каждого ребра есть `from`, `to`, `type`, `evidence`, `confidence`,
`extractor`, `properties`. Это производное представление: source of truth —
Syntax Graph; architecture graph не перезаписывает его.

## Семь v0-проекций

| Extractor | Что даёт в v0 | Граница |
|---|---|---|
| `process.v0` | один `technical_function` узел для выбранного корня + CFG linkage через commonProcess | call graph целиком пока не разворачивается в Architecture Process nodes |
| `event.v0` | один `function_invocation` Event → `TRIGGERS` → Process | UI/queue/domain events пока не извлекаются отдельно |
| `state.v0` | parameters как `input_state`; read/write из `stateAccess` → `READS_STATE`/`WRITES_STATE` | глубокий alias/heap state пока не входит |
| `dependency.v0` | call targets с relation/confidence → `DEPENDS_ON` | module/service aggregation — следующий шаг |
| `effect.v0` | semantic effect classes из refinement map + recursive expansion → `HAS_EFFECT` | mapping — явная гипотеза (`confidence=hypothesis`), не proof |
| `contract.v0` | declared signature, parameters, return type, async/throws; `GOVERNED_BY` | inferred pre/postconditions и invariants пока не выводятся |
| `lifecycle.v0` | наблюдаемые технические фазы callable (`entry`, `return`, `throw`, `callback`) | component/object lifecycle (create/init/activate/destroy) — отдельный будущий extractor |

## Вертикальный срез: TS `updateUser`

`updateUser` (TS):

- nodes: 14, edges: 13;
- kinds: process 1, event 1, state 4 (3 parameters + `users` read), dependency 3,
  effect 3, contract 1, lifecycle 1;
- dependencies: `getUpdatedUser`, `updateContactList`, `replaceUsers`;
- effects: `merge_user_snapshot`, `conditional_contact_update`,
  `persist_user_record`.

## Вертикальный срез: Swift `updatePeers`

`updatePeers` (Swift):

- nodes: 20, edges: 19;
- kinds: process 1, event 1, state 3 (параметры), dependency 8, effect 5,
  contract 1, lifecycle 1;
- effects: те же три core + `reconcile_story_subscriptions`, `update_presence`;
- effect closure: 5 узлов; `updatePeersCustom` разворачивается на уровне v0
  через `process-extract/refinement.py` для effects, но пока не как отдельный
  Architecture Process.

## Важные ограничения v0

- `confidence` не повышается до `proved` без compiler/semantic evidence;
- root event — технический invocation, а не UI/business event;
- Lifecycle v0 — только наблюдённые фазы вызова, не жизненный цикл объекта;
- Contract v0 — declared signature/parameters, без behavioral postconditions;
- Business Process Graph (actors, business objects, outcomes) намеренно не
  строится в этом слое; это следующий уровень над Canonical Architecture Graph.

Тесты: `test_architecture_extract.py` (4 теста): семь kinds на TS, shared/core
effects на Swift, referential closure/evidence, negative control без mapping.
