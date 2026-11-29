// Account-Standing: pure, deterministische Berechnung (keine Imports, testbar mit node --test).

export type StandingLevel = "Gut" | "Achtung" | "Eingeschränkt" | "Gefährdet" | "Gesperrt";
export const STANDING_LEVELS: StandingLevel[] = ["Gut", "Achtung", "Eingeschränkt", "Gefährdet", "Gesperrt"];

/** Kanonische Typen; Altwerte mute→chat_mute, ban→group_ban, timeout bleibt (temporär wie chat_mute). */
export type StandingType = "warn" | "chat_mute" | "voice_mute" | "timeout" | "kick" | "group_ban";
export const SANCTION_TYPES_ALL = ["warn", "chat_mute", "voice_mute", "timeout", "kick", "group_ban", "mute", "ban"] as const;

export function canonicalType(t: string): StandingType | null {
  if (t === "mute") return "chat_mute";
  if (t === "ban") return "group_ban";
  return (["warn", "chat_mute", "voice_mute", "timeout", "kick", "group_ban"] as string[]).includes(t)
    ? (t as StandingType)
    : null;
}

export type StandingEntry = {
  type: string;
  createdAt: string;
  expiresAt: string | null;
  liftedAt?: string | null;
  appealStatus?: string | null;
};

export const WEIGHT: Record<StandingType, number> = {
  warn: 1,
  chat_mute: 2,
  voice_mute: 2,
  timeout: 2,
  kick: 2,
  group_ban: 3,
};

/** Wirkdauer, wenn kein Ablaufdatum gesetzt ist (Verwarnung/Kick sind nie permanent). */
export const DEFAULT_DECAY_MS: Partial<Record<StandingType, number>> = {
  warn: 90 * 24 * 3600_000,
  kick: 30 * 24 * 3600_000,
};

export const PERMANENT_WEIGHT = 3;
export const PERMANENT_LOCK_COUNT = 3;

export type StandingResult = {
  level: StandingLevel;
  levelIndex: number;
  score: number;
  activeCount: number;
  permanentCount: number;
  activeByType: Partial<Record<StandingType, number>>;
  /** Frühestes Datum, an dem sich das Standing (ohne neue Einträge) verbessert; null = nie/schon Gut. */
  nextChangeAt: string | null;
  reasons: string[];
};

type Eff = { type: StandingType; until: number | null; permanent: boolean };

function effective(e: StandingEntry, now: number): Eff | null {
  const type = canonicalType(e.type);
  if (!type) return null;
  if (e.liftedAt) return null;
  if (e.appealStatus === "accepted") return null;
  const created = Date.parse(e.createdAt);
  let until: number | null = e.expiresAt ? Date.parse(e.expiresAt) : null;
  if (until == null && DEFAULT_DECAY_MS[type] != null) until = (Number.isFinite(created) ? created : now) + DEFAULT_DECAY_MS[type]!;
  if (until != null && until <= now) return null;
  return { type, until, permanent: until == null };
}

export function levelFor(score: number, permanentCount: number, permanentBan: boolean): StandingLevel {
  if (permanentCount >= PERMANENT_LOCK_COUNT || permanentBan) return "Gesperrt";
  if (score <= 0) return "Gut";
  if (score <= 2) return "Achtung";
  if (score <= 5) return "Eingeschränkt";
  return "Gefährdet";
}

export function computeStanding(entries: StandingEntry[], now: Date | number = Date.now()): StandingResult {
  const t = typeof now === "number" ? now : now.getTime();
  const eff = entries.map((e) => effective(e, t)).filter((x): x is Eff => x != null);
  let score = 0;
  let permanentCount = 0;
  let permanentBan = false;
  const activeByType: Partial<Record<StandingType, number>> = {};
  for (const e of eff) {
    activeByType[e.type] = (activeByType[e.type] ?? 0) + 1;
    if (e.permanent) {
      permanentCount++;
      score += PERMANENT_WEIGHT + WEIGHT[e.type];
      if (e.type === "group_ban") permanentBan = true;
    } else {
      score += WEIGHT[e.type];
    }
  }
  const level = levelFor(score, permanentCount, permanentBan);
  const reasons: string[] = [];
  if (permanentCount >= PERMANENT_LOCK_COUNT) reasons.push(`${permanentCount} permanente Einschränkungen (ab ${PERMANENT_LOCK_COUNT} = Gesperrt)`);
  if (permanentBan) reasons.push("Permanenter Gruppenbann aktiv");
  if (eff.length) reasons.push(`${eff.length} aktive Einträge, Punkte ${score}`);

  // Nächster Zeitpunkt mit Verbesserung: kleinstes Ablaufdatum, nach dem das Level sinkt.
  let nextChangeAt: string | null = null;
  const untils = [...new Set(eff.map((e) => e.until).filter((u): u is number => u != null))].sort((a, b) => a - b);
  const idx = STANDING_LEVELS.indexOf(level);
  for (const u of untils) {
    const later = computeLevelOnly(entries, u);
    if (STANDING_LEVELS.indexOf(later) < idx) {
      nextChangeAt = new Date(u).toISOString();
      break;
    }
  }
  return { level, levelIndex: idx, score, activeCount: eff.length, permanentCount, activeByType, nextChangeAt, reasons };
}

function computeLevelOnly(entries: StandingEntry[], t: number): StandingLevel {
  const eff = entries.map((e) => effective(e, t)).filter((x): x is Eff => x != null);
  let score = 0, perm = 0, ban = false;
  for (const e of eff) {
    if (e.permanent) { perm++; score += PERMANENT_WEIGHT + WEIGHT[e.type]; if (e.type === "group_ban") ban = true; }
    else score += WEIGHT[e.type];
  }
  return levelFor(score, perm, ban);
}
