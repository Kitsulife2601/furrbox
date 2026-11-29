import { test } from "node:test";
import assert from "node:assert/strict";
import { computeStanding, canonicalType } from "./standing.ts";

const NOW = Date.parse("2026-11-02T12:00:00Z");
const d = (days: number) => new Date(NOW + days * 86400_000).toISOString();

test("leer = Gut", () => {
  assert.equal(computeStanding([], NOW).level, "Gut");
});

test("eine Verwarnung = Achtung, läuft nach 90 Tagen ab → Gut", () => {
  const e = [{ type: "warn", createdAt: d(-10), expiresAt: null }];
  const r = computeStanding(e, NOW);
  assert.equal(r.level, "Achtung");
  assert.equal(r.nextChangeAt, d(80));
  assert.equal(computeStanding(e, NOW + 81 * 86400_000).level, "Gut");
});

test("temporäre Einschränkung mit Ablauf erholt sich", () => {
  const e = [{ type: "chat_mute", createdAt: d(-1), expiresAt: d(1) }];
  assert.equal(computeStanding(e, NOW).level, "Achtung");
  assert.equal(computeStanding(e, NOW + 2 * 86400_000).level, "Gut");
});

test("Stapelung: Warn + Voice-Mute + Temp-Bann = Gefährdet", () => {
  const e = [
    { type: "warn", createdAt: d(-1), expiresAt: null },
    { type: "voice_mute", createdAt: d(-1), expiresAt: d(3) },
    { type: "group_ban", createdAt: d(-1), expiresAt: d(7) },
  ];
  const r = computeStanding(e, NOW);
  assert.equal(r.score, 6);
  assert.equal(r.level, "Gefährdet");
  // nach Voice-Mute-Ablauf: 4 Punkte → Eingeschränkt
  assert.equal(computeStanding(e, NOW + 4 * 86400_000).level, "Eingeschränkt");
});

test("Stapelung zweier Warns = Achtung, drei = Eingeschränkt", () => {
  const w = { type: "warn", createdAt: d(-1), expiresAt: null };
  assert.equal(computeStanding([w, w], NOW).level, "Achtung");
  assert.equal(computeStanding([w, w, w], NOW).level, "Eingeschränkt");
});

test("3+ permanente Einschränkungen = Gesperrt", () => {
  const p = { type: "chat_mute", createdAt: d(-1), expiresAt: null };
  const two = computeStanding([p, p], NOW);
  assert.notEqual(two.level, "Gesperrt");
  const three = computeStanding([p, { ...p, type: "voice_mute" }, p], NOW);
  assert.equal(three.level, "Gesperrt");
  assert.equal(three.permanentCount, 3);
  assert.equal(three.nextChangeAt, null);
});

test("permanenter Gruppenbann (auch Altwert ban) = Gesperrt", () => {
  assert.equal(computeStanding([{ type: "ban", createdAt: d(-1), expiresAt: null }], NOW).level, "Gesperrt");
});

test("aufgehoben oder Einspruch angenommen zählt nicht", () => {
  const p = { type: "chat_mute", createdAt: d(-1), expiresAt: null };
  const r = computeStanding([p, p, { ...p, liftedAt: d(0) }, { ...p, appealStatus: "accepted" }], NOW);
  assert.equal(r.permanentCount, 2);
  assert.notEqual(r.level, "Gesperrt");
  assert.equal(computeStanding([{ ...p, appealStatus: "open" }], NOW).activeCount, 1);
});

test("Kick ohne Ablauf wirkt 30 Tage, unbekannte Typen ignoriert", () => {
  const e = [{ type: "kick", createdAt: d(-29), expiresAt: null }, { type: "foo", createdAt: d(-1), expiresAt: null }];
  assert.equal(computeStanding(e, NOW).level, "Achtung");
  assert.equal(computeStanding(e, NOW + 2 * 86400_000).level, "Gut");
  assert.equal(canonicalType("mute"), "chat_mute");
});
