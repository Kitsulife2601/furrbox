# API: Stufen-Moderation & Account-Standing

Stand: 02.11.2026 · Migration `0025_sanction_standing.sql` · Nur FurrBox-eigene Daten (`mod_sanction`, `furr_audit`), keine inoffiziellen VRChat-APIs.

## Datenmodell (`mod_sanction`, additiv erweitert)

| Feld (DB) | DTO | Bedeutung |
|---|---|---|
| `id` | `id` | Eintrags-ID |
| `platform` | `platform` | `discord` \| `vrchat` |
| `target_id`, `target_name` | `targetId`, `targetName` | Betroffener User (Discord-ID oder `usr_…`) |
| `type` | `type`, `canonicalType` | `warn`, `chat_mute`, `voice_mute`, `timeout`, `kick`, `group_ban` (Altwerte `mute`→`chat_mute`, `ban`→`group_ban` bleiben gültig) |
| `reason` | `reason` | Grund (≥ 3 Zeichen) |
| `created_by`, `created_by_name` | `createdBy`, `createdByName` | Echter Mod (Bot/`system` wird abgelehnt) |
| `created_at` | `createdAt` | Zeitstempel |
| `expires_at` | `expiresAt`, `permanent` | `null` = permanent (außer `warn`/`kick`, die immer ablaufen) |
| `mod_note` | `modNote` | Interne Mod-Notiz |
| `evidence_ref` | `evidenceRef` | Beweis-Link/ID (Clip, Fallakte) – nur Verweis, Evidence-API unverändert |
| `case_id` | `caseId` | Fallakte (`evidence_case_meta.case_path`) |
| `active`, `lifted_at`, `lifted_by`, `lift_reason` | gleichnamig | Aufhebung |
| `appeal_status`, `appeal_text`, `appeal_opened_at`, `appeal_decided_by`, `appeal_decided_at` | `appeal{status,text,openedAt,decidedBy,decidedAt}` | Einspruch: `open` \| `accepted` \| `rejected` |

Einträge werden **nie automatisch gelöscht** (Fallakte dauerhaft); Ablauf setzt nur `active = false`.

## Standing-Regeln (deterministisch, `src/lib/furr/standing/standing.ts`)

Es zählen nur Einträge, die **nicht aufgehoben**, **nicht abgelaufen** und **nicht per Einspruch angenommen** sind.

- Punkte: `warn` 1 · `chat_mute`/`voice_mute`/`timeout`/`kick` 2 · `group_ban` 3
- Permanente Einträge: +3 Punkte zusätzlich
- Ohne Ablaufdatum: `warn` wirkt 90 Tage, `kick` 30 Tage
- Einträge stapeln sich (Summe)

| Stufe | Bedingung |
|---|---|
| `Gut` | 0 Punkte |
| `Achtung` | 1–2 |
| `Eingeschränkt` | 3–5 |
| `Gefährdet` | ≥ 6 |
| `Gesperrt` | **≥ 3 permanente Einschränkungen** oder permanenter Gruppenbann |

Antwort: `{ targetId, level, levelIndex (0–4), score, activeCount, permanentCount, activeByType, nextChangeAt, reasons[] }`. `nextChangeAt` = frühester Zeitpunkt, an dem sich die Stufe von selbst verbessert.

## Desktop-UI (ServerFns, Session-Auth, Recht `canUseEvidence`)

Modul `@/lib/furr/api/standing-api`:

| Funktion | Methode | Eingabe | Antwort |
|---|---|---|---|
| `createSanctionEntry` | POST | `platform, targetId, targetName?, type, reason, expiresAt? \| durationMs?, caseId?, modNote?, evidenceRef?` | `{ ok, id, auditId, standing }` |
| `listSanctionEntries` | GET | `targetId?, type?, active?, limit?` | `SanctionEntryDto[]` |
| `liftSanctionEntry` | POST | `id, reason?` | `{ ok, lifted, notFound }` |
| `liftSanctionEntriesBulk` | POST | `ids[] (max 100), reason?` | `{ ok, lifted, notFound }` |
| `getStanding` | GET | `targetId` | Standing |
| `updateSanctionAppeal` | POST | `id, status: open\|accepted\|rejected, text?` | `{ ok, id }` (angenommen ⇒ Eintrag aufgehoben) |
| `listAuditLog` (bestehend, erweitert) | GET | zusätzlich `actionPrefix: "sanction."`, `targetId` | Audit-Einträge |

Bestehende `listSanctions`/`upsertSanction`/`liftSanction` bleiben unverändert nutzbar (akzeptieren jetzt auch die neuen Typen).

## Bot-Bridge (`Authorization: Bearer $BOT_BRIDGE_TOKEN`, alles POST)

| Pfad | Body | Antwort |
|---|---|---|
| `/api/bridge/standing` | `{ targetId }` | `{ ok, standing }` |
| `/api/bridge/sanction-entries` | `{ targetId?, type?, active?, limit? }` | `{ ok, entries }` |
| `/api/bridge/sanction-entry` | `{ moderatorId, moderatorName?, …Felder wie createSanctionEntry }` | `{ ok, id, auditId, standing }` |
| `/api/bridge/sanction-lift` | `{ moderatorId, ids[] \| id, reason? }` | `{ ok, lifted, notFound }` |
| `/api/bridge/sanction-appeal` | `{ moderatorId, id, status, text? }` | `{ ok, id }` |

`moderatorId` = Discord-ID des ausführenden Mods (Pflicht für schreibende Aktionen). Fehler: HTTP 400 mit Meldung.

### Beispiel `/standing @user`

```json
POST /api/bridge/standing
{ "targetId": "123456789012345678" }
→ { "ok": true, "standing": { "targetId": "123456789012345678", "level": "Eingeschränkt", "levelIndex": 2,
    "score": 4, "activeCount": 2, "permanentCount": 0, "activeByType": { "warn": 1, "group_ban": 1 },
    "nextChangeAt": "2026-11-09T12:00:00.000Z", "reasons": ["2 aktive Einträge, Punkte 4"] } }
```

### Beispiel Eintrag anlegen

```json
POST /api/bridge/sanction-entry
{ "moderatorId": "111111111111111111", "moderatorName": "Kitsu", "platform": "vrchat",
  "targetId": "usr_abc", "type": "voice_mute", "reason": "Ohrenschmerz-Mikro", "durationMs": 86400000,
  "evidenceRef": "clip:2026-11-02_2141" }
```

## Audit

Jede Aktion schreibt in `furr_audit`: `sanction.<typ>`, `sanction.lift`, `sanction.lift_bulk`, `sanction.appeal_open|accepted|rejected` (mit `meta.sanctionId`).
