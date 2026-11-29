-- FurrBox Stufen-Moderation + Account-Standing (angelehnt an VRChat Safety Center 2026.4.1).
-- Nur additive Spalten: bestehende Bot-/Server-Pfade (mute|timeout|ban|warn) bleiben gültig.
-- Neue Typen (Text, kein Constraint wegen Bot-Altschema): warn | chat_mute | voice_mute | kick | group_ban
-- (+ Altwerte mute = chat_mute, ban = group_ban, timeout bleibt).
-- Fallakte: mod_sanction wird NIE automatisch gelöscht (nur active=false / lifted_*); case_id
-- verweist auf evidence_case_meta.case_path (Fallakte aus 0019/0020/0023).

alter table mod_sanction add column if not exists created_by_name text;
alter table mod_sanction add column if not exists mod_note text;
alter table mod_sanction add column if not exists evidence_ref text;          -- Clip-/Evidence-Link oder ID (nur Verweis)
alter table mod_sanction add column if not exists lift_reason text;
alter table mod_sanction add column if not exists appeal_status text;         -- null | open | accepted | rejected
alter table mod_sanction add column if not exists appeal_text text;
alter table mod_sanction add column if not exists appeal_opened_at timestamptz;
alter table mod_sanction add column if not exists appeal_decided_by text;
alter table mod_sanction add column if not exists appeal_decided_at timestamptz;

create index if not exists mod_sanction_target_all_idx on mod_sanction (target_id, created_at desc);
create index if not exists mod_sanction_appeal_idx on mod_sanction (appeal_status) where appeal_status = 'open';
