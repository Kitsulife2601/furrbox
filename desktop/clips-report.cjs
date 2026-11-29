// Meldepaket export for VRChat Help Desk tickets (ffmpeg + ZIP). Click-only, no idle cost.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");
const { spawn } = require("node:child_process");

/** Conservative default: Zendesk (platform behind help.vrchat.com) allows 50 MB/file.
 * help.vrchat.com itself does not publish a Help Desk attachment limit (checked 2026-11-09).
 * feedback.vrchat.com bug reports cite ~8 MB – separate product. */
const DEFAULT_REPORT_MAX_MB = 50;
const HINT_DE = "Zuerst In-App melden, dann Ticket mit Beweis einreichen";
const HINT_EN = "Report in-app first, then submit a ticket with evidence";
const FFMPEG_TIMEOUT_MS = 90_000;

function clamp(n, lo, hi, d) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d;
}

function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function findFfmpeg() {
  return new Promise((resolve) => {
    const known = process.platform === "win32"
      ? []
      : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg"];
    for (const cand of known) {
      try {
        if (fs.existsSync(cand)) return resolve(cand);
      } catch {
        /* ignore */
      }
    }
    const isWin = process.platform === "win32";
    const cmd = isWin ? "where.exe" : "sh";
    const args = isWin ? ["ffmpeg"] : ["-c", "command -v ffmpeg || which ffmpeg"];
    try {
      const child = spawn(cmd, args, { windowsHide: true });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.on("close", (code) => {
        if (code !== 0) return resolve(null);
        const line = out
          .split(/\r?\n/)
          .map((s) => s.trim())
          .find(Boolean);
        resolve(line || null);
      });
      child.on("error", () => resolve(null));
    } catch {
      resolve(null);
    }
  });
}

function runProcess(bin, args, timeoutMs = FFMPEG_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    let stdout = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      reject(new Error(`Zeitüberschreitung (${Math.round(timeoutMs / 1000)} s): ${path.basename(bin)}`));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve({ stdout, stderr });
      else reject(new Error((stderr || stdout || `Exit ${code}`).trim().slice(-500)));
    });
  });
}

/** Minimal ZIP (DEFLATE) – no extra dependency; Windows-safe. */
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function zipWrite(outPath, entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name).replace(/\\/g, "/"), "utf8");
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(String(e.data), "utf8");
    const compressed = zlib.deflateRawSync(data, { level: 6 });
    const useStore = compressed.length >= data.length;
    const payload = useStore ? data : compressed;
    const method = useStore ? 0 : 8;
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    const localFull = Buffer.concat([local, name, payload]);
    locals.push(localFull);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(payload.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(Buffer.concat([central, name]));
    offset += localFull.length;
  }
  const centralDir = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralDir.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, Buffer.concat([...locals, centralDir, end]));
  return outPath;
}

function berlinParts(d = new Date()) {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).filter((p) => p.type !== "literal").map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}:${parts.second}`;
}

function utcIso(d = new Date()) {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function playerLine(p) {
  if (!p) return "–";
  const name = p.name || p.displayName || "Unbekannt";
  const id = p.id || p.userId || null;
  return id ? `${name} (${id})` : name;
}

function buildMeldung(incident, extras) {
  const vr = incident.vrchat || {};
  const vote = vr.vote || {};
  const clip = incident.clip || {};
  const trigger = incident.trigger || {};
  const players = Array.isArray(vr.players) ? vr.players : [];
  const created = incident.timestamp ? new Date(incident.timestamp) : new Date();
  const lines = [
    "FurrBox Meldepaket – Meldung",
    "============================",
    HINT_DE,
    HINT_EN,
    "",
    `Erstellt (Europe/Berlin): ${berlinParts(new Date())}`,
    `Erstellt (UTC):           ${utcIso(new Date())}`,
    `Clip-Zeit (Europe/Berlin): ${berlinParts(created)}`,
    `Clip-Zeit (UTC):           ${utcIso(created)}`,
    "",
    `Clip-ID:     ${clip.id || extras.clipId || "–"}`,
    `Datei:       ${clip.name || extras.clipId || "–"}`,
    `Dauer (Schätzung): ${clip.durationEstimateSec != null ? `${clip.durationEstimateSec} s` : "–"}`,
    `Auslöser:    ${trigger.reason || trigger.source || "–"} (${trigger.source || "–"})`,
    "",
    `Welt:        ${vr.worldName || "–"}`,
    `Instanz-ID:  ${vr.location || "–"}`,
    `Beigetreten: ${vr.joinedAt || "–"}`,
    "",
    `Ziel (Vote): ${vote.target || "–"}`,
    `Initiator:   ${vote.initiator || "–"}`,
    `Vote-ID:     ${vote.voteId || "–"}`,
    `Ergebnis:    ${vote.result || "–"}`,
    "",
    "Anwesende (lokal bekannt):",
    ...(players.length ? players.map((p) => `  - ${playerLine(p)}`) : ["  - (keine Spielerliste im Sidecar)"]),
    "",
    `Fallakte (caseId): ${incident.caseId || incident.evidence?.caseId || "–"}`,
    `Fallpfad:          ${incident.evidence?.casePath || "–"}`,
    `Audit-ID:          ${incident.auditId || incident.evidence?.auditId || "–"}`,
    "",
    `SHA-256 Original-Clip:  ${extras.originalSha || clip.sha256 || "–"}`,
    `SHA-256 Export-Video:   ${extras.exportSha || "–"}`,
    `Export-Video:           ${extras.exportName || "–"} (${extras.exportSize != null ? `${extras.exportSize} Bytes` : "–"})`,
    `Video-Status:           ${extras.videoNote || "–"}`,
    `Keyframes:              ${extras.keyframeNote || "–"}`,
    "",
    "Hinweis: Dieses Paket dient als Beweisanhang für ein VRChat-Help-Desk-Ticket.",
    HINT_DE + ".",
  ];
  return lines.join("\r\n") + "\r\n";
}

function buildTicket(incident, extras) {
  const vr = incident.vrchat || {};
  const vote = vr.vote || {};
  const clip = incident.clip || {};
  const trigger = incident.trigger || {};
  const created = incident.timestamp ? new Date(incident.timestamp) : new Date();
  const target = vote.target || "[DISPLAY NAME / usr_…]";
  const initiator = vote.initiator || "[INITIATOR / optional]";
  const world = vr.worldName || "[WORLD NAME]";
  const location = vr.location || "[wrld_…:instance]";
  const caseId = incident.caseId || incident.evidence?.caseId || "[CASE ID if any]";
  const de = [
    "=== Ticket-Vorlage (Deutsch) ===",
    HINT_DE + ".",
    "",
    "Betreff: Moderationsmeldung – Beweisvideo anbei",
    "",
    "Hallo VRChat Trust & Safety,",
    "",
    `ich melde folgenden Vorfall in VRChat:`,
    "",
    `- Zeitpunkt (Europe/Berlin): ${berlinParts(created)}`,
    `- Zeitpunkt (UTC): ${utcIso(created)}`,
    `- Welt: ${world}`,
    `- Instanz: ${location}`,
    `- Gemeldete Person: ${target}`,
    `- Auslöser / Kontext: ${trigger.reason || trigger.source || "[BESCHREIBUNG]"}`,
    `- Initiator (falls Vote): ${initiator}`,
    `- Interne Fallakte: ${caseId}`,
    "",
    "Beschreibung:",
    "[Was ist passiert? Bitte kurz und sachlich ergänzen.]",
    "",
    "Beweis:",
    `- Video: ${extras.exportName || clip.name || "Beweisvideo"}`,
    `- SHA-256 (Export): ${extras.exportSha || "–"}`,
    `- SHA-256 (Original): ${extras.originalSha || clip.sha256 || "–"}`,
    `- Keyframes: siehe PNG/JPG im ZIP`,
    "",
    "Ich habe die Person zuerst in der App gemeldet und reiche hier den Beweis nach.",
    "",
    "Mit freundlichen Grüßen",
    "[DEIN NAME / VRChat-Displayname]",
  ].join("\r\n");

  const en = [
    "",
    "=== Ticket template (English) ===",
    HINT_EN + ".",
    "",
    "Subject: Moderation report – evidence video attached",
    "",
    "Hello VRChat Trust & Safety,",
    "",
    "I am reporting the following incident in VRChat:",
    "",
    `- Time (Europe/Berlin): ${berlinParts(created)}`,
    `- Time (UTC): ${utcIso(created)}`,
    `- World: ${world}`,
    `- Instance: ${location}`,
    `- Reported user: ${target}`,
    `- Trigger / context: ${trigger.reason || trigger.source || "[DESCRIPTION]"}`,
    `- Initiator (if vote): ${initiator}`,
    `- Internal case id: ${caseId}`,
    "",
    "Description:",
    "[What happened? Please add a short factual summary.]",
    "",
    "Evidence:",
    `- Video: ${extras.exportName || clip.name || "evidence video"}`,
    `- SHA-256 (export): ${extras.exportSha || "–"}`,
    `- SHA-256 (original): ${extras.originalSha || clip.sha256 || "–"}`,
    `- Keyframes: see PNG/JPG in the ZIP`,
    "",
    "I reported the user in-app first and am attaching evidence here.",
    "",
    "Kind regards,",
    "[YOUR NAME / VRChat display name]",
  ].join("\r\n");

  return de + "\r\n" + en + "\r\n";
}

function ffprobeBeside(ff) {
  if (!ff) return null;
  const dir = path.dirname(ff);
  const base = path.basename(ff).toLowerCase();
  if (base === "ffprobe" || base === "ffprobe.exe") return ff;
  const cand = path.join(dir, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  try {
    if (fs.existsSync(cand)) return cand;
  } catch {
    /* ignore */
  }
  return null;
}

async function probeDurationSec(ff, filePath) {
  const probe = ffprobeBeside(ff);
  if (probe) {
    try {
      const { stdout } = await runProcess(
        probe,
        ["-v", "error", "-show_entries", "format=duration", "-of", "default=nk=1:nw=1", filePath],
        15_000,
      );
      const n = Number(String(stdout).trim());
      if (Number.isFinite(n) && n > 0) return n;
    } catch {
      /* fall through */
    }
  }
  try {
    await runProcess(ff, ["-hide_banner", "-i", filePath], 15_000);
  } catch (err) {
    const m = String(err.message || "").match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    if (m) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
  }
  return null;
}

async function prepareVideo(ff, srcPath, workDir, maxBytes, durationHint) {
  const base = path.basename(srcPath).replace(/\.[^.]+$/, "");
  const srcSize = fs.statSync(srcPath).size;
  if (!ff) {
    const dest = path.join(workDir, path.basename(srcPath));
    fs.copyFileSync(srcPath, dest);
    return {
      path: dest,
      name: path.basename(dest),
      size: srcSize,
      note: "ffmpeg fehlt – Original unverändert übernommen",
      remuxed: false,
      shrunk: false,
    };
  }

  const duration = (await probeDurationSec(ff, srcPath)) || durationHint || 60;
  const under = srcSize <= maxBytes;

  if (under) {
    const dest = path.join(workDir, `${base}.webm`);
    try {
      await runProcess(ff, ["-y", "-fflags", "+genpts", "-i", srcPath, "-c", "copy", dest], 30_000);
      if (fs.existsSync(dest) && fs.statSync(dest).size > 0) {
        return {
          path: dest,
          name: path.basename(dest),
          size: fs.statSync(dest).size,
          note: `Remux (copy), unter Limit (${maxBytes} Bytes)`,
          remuxed: true,
          shrunk: false,
        };
      }
    } catch {
      /* fall through to copy */
    }
    fs.copyFileSync(srcPath, dest);
    return {
      path: dest,
      name: path.basename(dest),
      size: fs.statSync(dest).size,
      note: "Kopie (Remux fehlgeschlagen), unter Limit",
      remuxed: false,
      shrunk: false,
    };
  }

  // Over limit: re-encode to fit ~90% of maxBytes
  const targetBits = Math.max(80_000, Math.floor(((maxBytes * 0.9) * 8) / Math.max(1, duration)));
  const dest = path.join(workDir, `${base}-ticket.mp4`);
  await runProcess(
    ff,
    [
      "-y",
      "-i",
      srcPath,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-b:v",
      String(targetBits),
      "-maxrate",
      String(Math.floor(targetBits * 1.15)),
      "-bufsize",
      String(Math.floor(targetBits * 2)),
      "-c:a",
      "aac",
      "-b:a",
      "96k",
      "-movflags",
      "+faststart",
      dest,
    ],
    FFMPEG_TIMEOUT_MS,
  );
  if (!fs.existsSync(dest) || fs.statSync(dest).size === 0) {
    throw new Error("Neukodierung für Größenlimit fehlgeschlagen.");
  }
  let size = fs.statSync(dest).size;
  // Second pass if still over
  if (size > maxBytes) {
    const dest2 = path.join(workDir, `${base}-ticket-small.mp4`);
    const bits2 = Math.max(60_000, Math.floor(targetBits * (maxBytes / size) * 0.85));
    await runProcess(
      ff,
      [
        "-y",
        "-i",
        srcPath,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-b:v",
        String(bits2),
        "-maxrate",
        String(Math.floor(bits2 * 1.1)),
        "-bufsize",
        String(Math.floor(bits2 * 2)),
        "-vf",
        "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-c:a",
        "aac",
        "-b:a",
        "64k",
        "-movflags",
        "+faststart",
        dest2,
      ],
      FFMPEG_TIMEOUT_MS,
    );
    if (fs.existsSync(dest2) && fs.statSync(dest2).size > 0) {
      try {
        fs.unlinkSync(dest);
      } catch {
        /* ignore */
      }
      size = fs.statSync(dest2).size;
      return {
        path: dest2,
        name: path.basename(dest2),
        size,
        note: `Neukodiert (2. Pass) auf Ziel ≤ ${maxBytes} Bytes (Ist: ${size})`,
        remuxed: false,
        shrunk: true,
      };
    }
  }
  return {
    path: dest,
    name: path.basename(dest),
    size,
    note: `Neukodiert auf Ziel ≤ ${maxBytes} Bytes (Ist: ${size})`,
    remuxed: false,
    shrunk: true,
  };
}

async function extractKeyframes(ff, videoPath, workDir, incident) {
  if (!ff) return { files: [], note: "ffmpeg fehlt – keine Keyframes" };
  const duration =
    (await probeDurationSec(ff, videoPath)) ||
    Number(incident?.clip?.durationEstimateSec) ||
    30;
  const pre = Number(incident?.clip?.preSeconds);
  const triggerAt = Number.isFinite(pre) && pre > 0 ? Math.min(duration * 0.95, Math.max(0.5, pre)) : duration / 2;
  const times = [
    Math.max(0.2, triggerAt - 3),
    Math.max(0.2, triggerAt),
    Math.min(Math.max(0.2, duration - 0.3), triggerAt + 3),
  ];
  // de-dupe similar times
  const unique = [];
  for (const t of times) {
    if (!unique.some((u) => Math.abs(u - t) < 0.4)) unique.push(t);
  }
  const files = [];
  for (let i = 0; i < unique.length; i += 1) {
    const t = unique[i];
    const name = `keyframe-${i + 1}-${t.toFixed(1)}s.jpg`;
    const out = path.join(workDir, name);
    try {
      await runProcess(
        ff,
        ["-y", "-ss", String(t), "-i", videoPath, "-frames:v", "1", "-q:v", "3", out],
        20_000,
      );
      if (fs.existsSync(out) && fs.statSync(out).size > 0) files.push({ name, path: out });
    } catch {
      /* skip this frame */
    }
  }
  return {
    files,
    note: files.length ? `${files.length} Keyframes bei ~${unique.map((t) => t.toFixed(1)).join("/")} s` : "keine Keyframes extrahiert",
  };
}

/**
 * Build a Meldepaket ZIP for one saved clip.
 * @param {{ clipId: string, clipsDir: string, readIncident: (id: string) => {incident:any, filePath:string, jsonPath:string, name:string}, maxMb?: number }} opts
 */
async function exportMeldePaket(opts) {
  const clipId = String(opts.clipId || "");
  if (!clipId) throw new Error("clipId fehlt.");
  const clipsDir = opts.clipsDir;
  if (!clipsDir) throw new Error("clipsDir fehlt.");
  const maxMb = clamp(opts.maxMb, 8, 200, DEFAULT_REPORT_MAX_MB);
  const maxBytes = maxMb * 1024 * 1024;

  const { incident, filePath, jsonPath, name } = opts.readIncident(clipId);
  if (!fs.existsSync(filePath)) throw new Error("Clip nicht gefunden.");

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const safeId = name.replace(/\.[^.]+$/, "").replace(/[^\w\-]+/g, "_").slice(0, 80);
  const outDir = path.join(clipsDir, "meldepakete");
  const workDir = path.join(outDir, `_tmp_${safeId}_${stamp}`);
  fs.mkdirSync(workDir, { recursive: true });

  const hints = [];
  let ff = null;
  try {
    ff = await findFfmpeg();
    if (!ff) hints.push("ffmpeg wurde nicht gefunden – Originalvideo ohne Zuschnitt/Keyframes.");

    const originalSha = incident?.clip?.sha256 || sha256File(filePath);
    const durationHint = Number(incident?.clip?.durationEstimateSec) || undefined;
    const video = await prepareVideo(ff, filePath, workDir, maxBytes, durationHint);
    if (!ff) hints.push(video.note);
    else if (video.shrunk) hints.push(`Video verkleinert (Limit ${maxMb} MB).`);

    const frames = await extractKeyframes(ff, video.path, workDir, incident);
    if (!ff) hints.push(frames.note);

    const exportSha = sha256File(video.path);
    const extras = {
      clipId: name,
      originalSha,
      exportSha,
      exportName: video.name,
      exportSize: video.size,
      videoNote: video.note,
      keyframeNote: frames.note,
    };

    const meldung = buildMeldung(incident, extras);
    const ticket = buildTicket(incident, extras);
    fs.writeFileSync(path.join(workDir, "Meldung.txt"), meldung, "utf8");
    fs.writeFileSync(path.join(workDir, "Ticket-Vorlage.txt"), ticket, "utf8");

    // sidecar
    let sidecarName = `${name}.json`;
    let sidecarData;
    if (fs.existsSync(jsonPath)) {
      sidecarData = fs.readFileSync(jsonPath);
    } else {
      sidecarData = Buffer.from(JSON.stringify(incident, null, 2), "utf8");
    }

    const zipName = `${safeId}-${stamp}.zip`;
    const zipPath = path.join(outDir, zipName);
    const entries = [
      { name: video.name, data: fs.readFileSync(video.path) },
      { name: "Meldung.txt", data: Buffer.from(meldung, "utf8") },
      { name: "Ticket-Vorlage.txt", data: Buffer.from(ticket, "utf8") },
      { name: sidecarName, data: sidecarData },
      ...frames.files.map((f) => ({ name: f.name, data: fs.readFileSync(f.path) })),
    ];
    zipWrite(zipPath, entries);

    return {
      zipPath,
      zipName,
      dir: outDir,
      maxMb,
      maxBytes,
      originalSha,
      exportSha,
      exportName: video.name,
      exportSize: video.size,
      keyframes: frames.files.map((f) => f.name),
      hints,
      ffmpeg: Boolean(ff),
      hint: HINT_DE,
    };
  } finally {
    try {
      fs.rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

module.exports = {
  exportMeldePaket,
  DEFAULT_REPORT_MAX_MB,
  HINT_DE,
  HINT_EN,
  findFfmpeg,
  zipWrite,
  buildMeldung,
  buildTicket,
  prepareVideo,
  extractKeyframes,
  sha256File,
  clamp,
};
