-- Temporäre VRChat-Gruppen-Banns mit Ablauf-Timer (Auftrag VRChat Scout, Digest 16.11.2026).
-- VRChat kennt nur Kick (Instanz) oder permanenten Gruppen-Bann. FurrBox setzt den Bann über den
-- Bot (vrchat_job 'moderate'/ban) und hebt ihn bei Ablauf automatisch wieder auf (vrchat_job unban).
-- Zustand liegt komplett hier in der DB → neustartfest; Ablauf wird im Bridge-Queue-Tick geclaimt
-- (atomar: update … for update skip locked), daher entbannt ein doppelter Tick nur einmal.
-- Zusätzlich wird ein mod_sanction-Eintrag (platform=vrchat, type=group_ban, expires_at) angelegt,
-- damit Standing/Fallakte den Temp-Bann sehen (sanction_id). Keine Parallelstruktur für Standing.
--
-- status:
--   ban_pending        Bann-Job ist eingereiht, Bot hat noch nicht gemeldet
--   ban_failed         Bot/VRChat hat den Bann abgelehnt (Endzustand, kein Unban nötig)
--   active             Bann gesetzt, wartet auf Ablauf (oder auf nächsten Unban-Versuch, next_attempt_at)
--   unbanning          Unban-Job ist eingereiht (geclaimt), Ergebnis steht aus
--   expired_unbanned   automatisch nach Ablauf entbannt (Endzustand)
--   manually_unbanned  vorzeitig manuell entbannt (Endzustand)
--   unban_failed       Unban nach max. Versuchen fehlgeschlagen (Endzustand bis manueller Retry)
create table if not exists vrchat_tempban (
  id               text primary key,
  group_id         text not null,
  target_user_id   text not null,                 -- usr_…
  target_name      text,
  moderator_id     text not null,                 -- furr user_id (UI) oder Discord-ID (Bot)
  moderator_name   text,
  moderator_source text not null default 'furrbox', -- furrbox | bot
  reason           text not null,
  case_id          text,
  preset           text,                          -- 30m | 2h | 24h | 7d | custom
  duration_sec     integer not null,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  status           text not null default 'ban_pending',
  sanction_id      text,                          -- mod_sanction.id (Standing)
  ban_job_id       text,                          -- vrchat_job.id (Bann)
  unban_job_id     text,                          -- vrchat_job.id (aktueller Unban-Versuch)
  unban_kind       text,                          -- auto | manual
  unban_by         text,
  unban_by_name    text,
  unban_reason     text,
  attempts         integer not null default 0,    -- Unban-Versuche
  next_attempt_at  timestamptz,                   -- null = expires_at
  last_attempt_at  timestamptz,
  last_error       text,
  finished_at      timestamptz,
  kick_ack_at      timestamptz,                   -- „ingame gekickt / nicht mehr da“ bestätigt
  kick_ack_by      text,
  updated_at       timestamptz not null default now()
);

-- Fälligkeits-Query des Ticks (nur offene Einträge).
create index if not exists vrchat_tempban_due_idx
  on vrchat_tempban ((coalesce(next_attempt_at, expires_at))) where status = 'active';
create index if not exists vrchat_tempban_open_idx
  on vrchat_tempban (status, created_at desc) where status in ('ban_pending', 'active', 'unbanning');
create index if not exists vrchat_tempban_target_idx on vrchat_tempban (target_user_id, created_at desc);
-- Pro Person und Gruppe höchstens ein offener Temp-Bann (atomar, auch bei Doppelklick / zwei Mods).
create unique index if not exists vrchat_tempban_one_open_idx
  on vrchat_tempban (group_id, target_user_id) where status in ('ban_pending', 'active', 'unbanning');
create index if not exists vrchat_tempban_ban_job_idx on vrchat_tempban (ban_job_id) where status = 'ban_pending';
create index if not exists vrchat_tempban_unban_job_idx on vrchat_tempban (unban_job_id) where status = 'unbanning';

insert into furr_setting (key, value) values
  ('vrchat_tempban_rate_block_until', '')
on conflict (key) do nothing;
