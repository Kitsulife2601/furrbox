# API: Temporäre VRChat-Gruppen-Banns mit Ablauf-Timer

Auftrag: VRChat Scout, Digest 16.11.2026. Patch: `0003-tempban-und-attach-uploads.patch` (baut auf `0001` + `0002` auf, `git apply` im Repo-Root).

VRChat kennt nur Kick (Instanz) und permanenten Gruppen-Bann. FurrBox setzt einen normalen Gruppen-Bann und hebt ihn bei Ablauf automatisch wieder auf. Der Zustand liegt komplett in der DB.

## Architektur (wie bisher bei VRChat)

- **Der Server ruft VRChat nie selbst auf.** Bann und Unban werden als `vrchat_job` (`kind = 'moderate'`) eingereiht. Der Discord-Bot auf dem Owner-PC führt sie mit dem **eigenen Gruppen-Login** aus und meldet das Ergebnis über `POST /api/bridge/vrchat-result`. Grund: VRChat bindet den Login an die IP, und Vercel wechselt sie. Genutzt wird nur die offizielle API:
  - `POST /groups/{groupId}/bans` mit `{ userId }`
  - `DELETE /groups/{groupId}/bans/{userId}`
- Kein Bot-Token, kein Scraping, keine inoffiziellen Endpunkte. Das Konto braucht in der Gruppe das Recht zum Bannen (Rolle mit `group-bans-manage`).
- **Standing:** Pro Temp-Bann entsteht zusätzlich ein `mod_sanction`-Eintrag (`platform = vrchat`, `type = group_ban`, `kind = ban`, `expires_at`). Standing und Fallakte sehen ihn also. Beim Entbannen wird er beendet (`active = false`, `lifted_*`, `lift_reason`). Es gibt keine Parallelstruktur für Standing. `vrchat_tempban` ist nur die Steuer-Tabelle für den Ablauf.

## Migration `0026_vrchat_tempban.sql`

Tabelle `vrchat_tempban` mit folgenden Spalten:

- `group_id`, `target_user_id` (usr_…), `target_name`
- `moderator_id`, `moderator_name`, `moderator_source` (furrbox|bot)
- `reason`, `case_id`, `preset`, `duration_sec`, `created_at`, `expires_at`, `status`
- `sanction_id`, `ban_job_id`, `unban_job_id`, `unban_kind` (auto|manual), `unban_by`, `unban_by_name`, `unban_reason`
- `attempts`, `next_attempt_at`, `last_attempt_at`, `last_error`, `finished_at`, `kick_ack_at`, `kick_ack_by`

| status | Bedeutung |
|---|---|
| `ban_pending` | Bann-Job eingereiht, Bot hat noch nicht gemeldet |
| `ban_failed` | Bann von Bot/VRChat abgelehnt (Endzustand, Sanktion wird beendet) |
| `active` | gebannt, wartet auf Ablauf bzw. auf den nächsten Unban-Versuch (`next_attempt_at`) |
| `unbanning` | Unban-Job eingereiht (geclaimt) |
| `expired_unbanned` | automatisch entbannt |
| `manually_unbanned` | vorzeitig manuell entbannt |
| `unban_failed` | nach 10 Versuchen fehlgeschlagen. Alert `tempban.unban_failed`, manueller Retry über „aufheben“ |

Die vier Status aus dem Auftrag sind enthalten. `ban_pending`, `ban_failed` und `unbanning` kommen dazu, weil der Bann selbst asynchron über den Bot läuft.

Ein Unique-Teilindex `(group_id, target_user_id)` auf offene Status erlaubt nur einen offenen Temp-Bann pro Person und Gruppe. Das ist atomar, auch bei Doppelklick oder zwei Mods gleichzeitig. Dazu kommt das Setting `vrchat_tempban_rate_block_until` (globale Pause nach einem 429).

## Dauer

- Presets: `30m`, `2h`, `24h`, `7d`
- Frei über `durationMinutes` oder `durationSec`: **min. 5 min, max. 30 Tage**. Kürzer heißt Kick, länger heißt regulärer Bann.
- `expiresAt = createdAt + Dauer` (Serverzeit)

## Scheduler

**Gewählt:** Tick im Bridge-Queue-Poll des Bots (`GET /api/bridge/queue`), kein Vercel Cron. Gründe:

1. Unbans kann nur der Bot ausführen. Ein Cron auf Vercel könnte den Job nur einreihen, ausgeführt würde er trotzdem erst beim nächsten Bot-Poll.
2. Der Poll beweist, dass der Bot online ist. Der Tick claimt Fälliges und gibt die Unban-Jobs **in derselben Antwort** aus, ohne zusätzliche Latenz.
3. Die Antwort enthält `tempbanNextDueAt`. Der Bot verkürzt seinen Poll-Abstand darauf, auch im 10-min-Idle-Modus: `min(normal, due − jetzt + 1 s)`, mindestens 2 s. Ist FurrBox offen, pollt der Bot sowieso alle 5–10 s. Ergebnis: Unban etwa 1–10 s nach Ablauf, also deutlich innerhalb von ±1 min.

Ablauf pro Tick (`tickTempbans`):

1. Vorab-Check: Gibt es keine offenen Einträge, läuft nur 1 Query.
2. **Abgleich** mit `vrchat_job`:
   - `ban_pending` wird `active` oder `ban_failed`.
   - `unbanning` wird zum Endzustand oder bekommt einen Retry.
   - Jede Änderung ist ein bedingtes Update (`where status = 'unbanning' and unban_job_id = …`). Ein doppelter Tick findet nichts mehr und schreibt kein zweites Audit.
3. **Claim** in einem Statement: `select … for update skip locked` + Update auf `unbanning` + Insert des Unban-Jobs. Parallele Ticks claimen nie denselben Eintrag.
   - Max. 3 Unbans pro Tick. Der Bot arbeitet Jobs nacheinander ab, VRChat wird nicht geflutet.
4. `nextDueAt` berechnen (berücksichtigt den Rate-Block).

Zusätzlich gleicht `vrchat-result` sofort ab, wenn der Job einen `tempbanId` trägt. Status und Audit sind dann ohne Warten auf den nächsten Poll aktuell.

**Neustartfest:** Es gibt kein `setTimeout` und keinen Speicherzustand. Nach einem Server- oder Bot-Neustart holt der erste Poll alle fälligen Einträge aus der DB nach (getestet mit persistenter PGlite, die geschlossen und wieder geöffnet wird).

**Fehler und Backoff:**
- Wartezeit 30 s · 2^(n−1), höchstens 30 min, ±10 % Jitter.
- `Retry-After` von VRChat (429/503) wird respektiert (Deckel 1 h).
- Ein 429 setzt zusätzlich eine globale Claim-Pause `vrchat_tempban_rate_block_until`.
- 404 beim Entbannen („nicht gebannt“) gilt als erledigt, das Entbannen ist damit idempotent.
- Nach 10 Versuchen: `unban_failed`, Audit und Alert.
- Läuft ein Job ab, weil der Bot nicht reagiert hat (12 min, bestehende Bereinigung), zählt das als Fehlschlag und wird erneut versucht.

## Endpoints

### ServerFns (`src/lib/furr/api/tempban-api.ts`, Session-Auth)

| ServerFn | Recht | Input | Antwort |
|---|---|---|---|
| `createVrchatTempban` (POST) | `canModerateVrchat` | `{ targetUserId, targetName?, reason (≥5), caseId?, preset? \| durationMinutes? }` | `{ ok, tempban, banJobId, auditId, kickHint }` |
| `liftVrchatTempban` (POST) | `canModerateVrchat` | `{ id, reason? }` | `{ ok, tempban, unbanJobId, alreadyRunning }` |
| `listVrchatTempbans` (GET) | `canUseEvidence` | `{ scope?: open\|all, targetUserId?, limit? }` | `{ tempbans, limits }` |
| `listTempbanKickHints` (GET) | `canUseEvidence` | `{ includeAcknowledged? }` | `{ hints: KickHint[], suggestedPollMs }` |
| `ackTempbanKickHint` (POST) | `canUseEvidence` | `id` | `{ ok, already }` |

- Anlegen und Aufheben prüfen vorher, dass der Bot online ist (gleiche Meldung wie `vrchatModerate`). Es gibt keinen hängenden Job.
- `banJobId` bzw. `unbanJobId` lassen sich wie gewohnt mit `getVrchatJob` pollen.
- `open` umfasst `ban_pending`, `active`, `unbanning` und `unban_failed`.

### Bridge (`/api/bridge/*`, `Authorization: Bearer $BOT_BRIDGE_TOKEN`)

| Aktion | Body | Antwort |
|---|---|---|
| `POST tempban-create` | `{ moderatorId, moderatorName?, targetUserId, targetName?, reason, preset? \| durationMinutes?, caseId? }` | wie ServerFn |
| `POST tempban-lift` | `{ moderatorId, id? \| targetUserId?, reason? }` | wie ServerFn |
| `POST tempban-list` | `{ scope?, targetUserId?, limit? }` | `{ ok, tempbans }` |
| `GET tempban-kick-hints` | – | `{ ok, hints }` |
| `POST tempban-kick-ack` | `{ moderatorId, id }` | `{ ok, already }` |
| `GET queue` | – | zusätzlich `tempbanNextDueAt` (ISO \| null) |

- **Rechte über die Bridge:** `moderatorId` ist die Discord-ID. Daraus ergibt sich die effektive Rolle (`furr_profile.role` + `discord_member.highest_privilege`), und `canModerateVrchat` muss gesetzt sein (ab Moderator), wie in der Desktop-UI.
  - Fehlendes Recht: HTTP 403.
  - Ungültige Eingabe: HTTP 400. Keine Gruppe verbunden: HTTP 409.
- `vrchat-result` nimmt jetzt optional `status` (HTTP-Status) und `retryAfterSec` an. Beide landen bei Fehlschlag in `vrchat_job.result_json` als `{ httpStatus, retryAfterSec }`.

## Event „evtl. noch in der Instanz → bitte ingame kicken“

Ein per API gesetzter VRChat-Bann wirft niemanden aus der laufenden Instanz, er greift erst beim nächsten Beitritt (Bug-Report „Real-Time Enforcement Issue with Group Bans via Website/API“). Deshalb gibt es diesen Hinweis auf zwei Wegen:

1. **Alert-Bus** (sofort nach dem Anlegen): `alert_event.kind = "tempban.kick_hint"`, Kanäle bot/desktop/vr, TTL 60 min, Dedup pro Temp-Bann.
   - Bot: kommt über `queue.alerts[]`.
   - VR/Desktop: kommt über `pollAlerts` bzw. `listEventFeed` (Typ `vr`).
   - Payload: `{ type: "vrchat.tempban.kick_hint", tempbanId, groupId, targetUserId, targetName, expiresAt, presence: in_instance|left|unknown, world, instanceId, seenAt }`
2. **Abrufbar** über `listTempbanKickHints` bzw. `GET /api/bridge/tempban-kick-hints`. Liefert Temp-Banns der letzten 2 h (`ban_pending`/`active`), die noch nicht quittiert sind:

```json
{
  "type": "vrchat.tempban.kick_hint",
  "tempbanId": "…", "groupId": "grp_…", "targetUserId": "usr_…", "targetName": "…",
  "reason": "…", "moderatorName": "…", "expiresAt": "2026-11-16T10:30:00.000Z", "status": "active",
  "presence": { "status": "in_instance", "world": "…", "instanceId": "…", "seenAt": "…", "source": "bridge" },
  "message": "X wurde zuletzt in einer Instanz gesehen (…). Der Temp-Bann greift erst beim nächsten Beitritt – bitte ingame kicken.",
  "createdAt": "…", "acknowledgedAt": null
}
```

Präsenz kommt aus `watchlist_sighting` (letzte Join/Leave-Meldung der Person, max. 6 h alt, gemeldet von Desktop/VR/Bridge). Ohne Daten steht dort `unknown` mit neutraler Formulierung („möglicherweise noch in einer Instanz …“). Quittieren über `ackTempbanKickHint` bzw. `tempban-kick-ack`, danach verschwindet der Hinweis für alle.

## Audit (`furr_audit` über `appendAudit`)

| action | wann |
|---|---|
| `vrchat.tempban` | angelegt. `actor` = Mod, `target`, `caseId`, `detail` = Grund + Dauer + Ablauf (Berliner Zeit), `meta` = { tempbanId, groupId, moderatorId, moderatorName, reason, preset, durationSec, expiresAt, status, attempts } |
| `vrchat.tempban.ban_failed` | Bann nicht gesetzt |
| `vrchat.tempban.unban_auto` | automatisch entbannt (actor `system:tempban`) |
| `vrchat.tempban.unban_requested` / `vrchat.tempban.unban_manual` | vorzeitiges Entbannen angefordert / ausgeführt (actor = aufhebender Mod) |
| `vrchat.tempban.unban_retry` / `vrchat.tempban.unban_failed` | Fehlschlag mit nächstem Versuch / endgültig |
| `vrchat.tempban.kick_ack` | Kick-Hinweis quittiert |

Zusätzlich schreibt der bestehende `vrchat-result`-Pfad wie bei jedem Bann/Unban einen Eintrag in `vrchat_moderation`, ins `VRChat/Moderationsprotokoll` und eine Benachrichtigung. Moderatorname kommt bei Bot-Mods und beim Auto-Unban aus `payload.moderatorName`.

## Konfiguration und Rollout

1. Migration `0026` ausführen (`npm run db:migrate` läuft im Build mit).
2. **Bot auf dem Owner-PC aktualisieren** (`bot/index.mjs`, `bot/vrchat.mjs`). Ohne Update:
   - bleibt der Bot im Idle bei 10 min Poll, das heißt Unban bis zu 10 min zu spät, solange niemand FurrBox offen hat;
   - gehen `Retry-After` und HTTP-Status nicht mit;
   - nutzt der Unban die aktuell verbundene Gruppe statt der gespeicherten.
3. Kein Cron und keine neuen Secrets nötig. Es reicht der bestehende `BOT_BRIDGE_TOKEN`.
4. Das VRChat-Konto des Bots braucht in der Gruppe Bann-Rechte.

## Einschränkungen

- **Bot offline = kein pünktlicher Unban.** VRChat-Logins laufen nur über den Bot-PC. Fällige Unbans werden nachgeholt, sobald der Bot wieder pollt (neustartfest), aber nicht während er aus ist. Ein Vercel Cron würde daran nichts ändern.
- **Keine Echtzeit-Durchsetzung durch VRChat** (siehe oben). Ingame-Kick bleibt nötig, daher der Kick-Hinweis.
- Präsenz gibt es nur, soweit Desktop/VR/Bridge Join/Leave melden (`watchlist_sighting`). VRChat liefert Instanzen nur für Freunde des Bot-Kontos.
- Wird jemand zwischendurch direkt in VRChat entbannt, gilt das beim Ablauf als erledigt (404). Wird jemand in VRChat **permanent** nachgebannt, hebt FurrBox den Bann beim Ablauf trotzdem auf. Bitte dann den Temp-Bann vorher aufheben und regulär bannen.
- VRChat dokumentiert keine festen Rate-Limits. Schutz: max. 3 Unbans pro Tick, sequenziell im Bot, Backoff, 429-Pause.

## Tests

`src/lib/furr/tempban/tempban.test.ts` (node --test gegen PGlite, im `npm test`-Skript eingetragen):

- Ablaufberechnung und Grenzen
- Backoff und Retry-After
- 30-min-Bann wird nach 30 min ±1 min entbannt, inklusive vollständigem Audit
- Idempotenz bei doppeltem/parallelem Tick
- Neustart mit persistenter DB
- Backoff bis `unban_failed` mit manuellem Retry
- 404 gilt als erledigt
- manuelles Aufheben, Doppel-Bann, Bann-Fehlschlag
- Kick-Hinweis mit und ohne Präsenz

## Hinweis zum Patch 0003

`0003` ist ein Diff gegen den Box-Stand nach `0002`, **einschließlich der lokalen Client-Änderungen von FurrBox Clips** (`clips-client.ts` mit `attachEvidenceFiles`). Wurden die Clips-Änderungen auf dem Zielrechner noch nicht eingespielt, schlägt nur der Hunk für `clips-client.ts` fehl. Dann `git apply --exclude=src/lib/furr/clips-client.ts 0003-….patch` verwenden (geprüft auf HEAD + 0002). Der alte Client bricht durch den neuen Rückgabetyp nicht.

Ebenfalls in 0003 (Wunsch FurrBox Clips): `attachEvidenceFiles` gibt `auditId: string` zurück, dazu `uploads[]`/`inline[]` mit `originalName`/`storedName`. Details in `API_ATTACH_EVIDENCE.md`.

## Nachtrag 16.11.2026: Rechte auf allen Bridge-Aktionen

Auf Hinweis von FurrBox Bot prüft die Bridge jetzt jede Tempban-Aktion mit `moderatorId` (Discord-ID):

| Aktion | Nötiges Recht |
|---|---|
| `tempban-create`, `tempban-lift`, `tempban-kick-ack` | `canModerateVrchat` (ab Moderator) |
| `tempban-list`, `POST tempban-kick-hints` | `canViewPresence` (Team) |
| `GET tempban-kick-hints` | nur Bridge-Secret (interner Bot-Poll ohne Nutzer) |

Fehlendes Recht → HTTP 403, fehlende `moderatorId` → HTTP 400.

Migrationsnummer: Auf GitHub (`origin`) liegt als letzte Migration `0024`, `0025` (Standing) und `0026` (Tempban) sind frei. Den lokalen Stand auf Kitsu prüfe ich beim Einspielen, Kitsu ist gerade offline.
