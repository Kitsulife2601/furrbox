// German UI for FurrBox Desktop Clips (ring buffer / on-demand evidence capture).
import { useCallback, useEffect, useMemo, useState } from "react";
import { create } from "zustand";
import { Copy, Film, FolderOpen, Trash2, Video } from "lucide-react";
import {
  attachClipToCase,
  clipsConfig,
  clipsDelete,
  clipsList,
  clipsMarkIn,
  clipsMarkOut,
  clipsOpenFolder,
  clipsExportReport,
  clipsSetConfig,
  clipsStatus,
  hasDesktopClips,
  listAttachableCases,
  onClipSaved,
  requestClip,
  type ClipInfo,
  type ClipsConfig,
  type ClipsStatus,
} from "@/lib/furr/clips-client";
import { setClipEvidenceDraft } from "@/lib/furr/clip-draft";
import { formatSize } from "@/lib/furr/paths";
import { errorMessage } from "@/lib/furr/client";
import { useDesktop } from "@/store/desktop";
import { useNotifications } from "@/store/notifications";
import type { EvidenceCase } from "@/lib/furr/types";
import { Btn, ErrorText, Field, TextInput } from "./ui";

const QUALITY_LABEL: Record<ClipsConfig["quality"], string> = {
  low: "Niedrig (sparsam)",
  medium: "Mittel (empfohlen)",
  high: "Hoch",
};

export function ClipSettings() {
  const available = hasDesktopClips();
  const [status, setStatus] = useState<ClipsStatus | null>(null);
  const [config, setConfig] = useState<ClipsConfig | null>(null);
  const [clips, setClips] = useState<ClipInfo[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reportBusyId, setReportBusyId] = useState<string | null>(null);
  const [reportHint, setReportHint] = useState("");
  const openApp = useDesktop((s) => s.openApp);

  const refresh = useCallback(async () => {
    if (!hasDesktopClips()) return;
    try {
      const [st, cfg, list] = await Promise.all([clipsStatus(), clipsConfig(), clipsList()]);
      setStatus(st);
      setConfig(cfg);
      setClips(list);
      setError("");
    } catch (e) {
      setError(errorMessage(e));
    }
  }, []);

  useEffect(() => {
    void refresh();
    const t = window.setInterval(() => void refresh(), 5000);
    return () => window.clearInterval(t);
  }, [refresh]);

  if (!available) {
    return (
      <p className="text-[13px] text-muted">
        Beweis-Clips sind nur in der <b>FurrBox Desktop-App</b> verfügbar (Bildschirm-/Fensteraufnahme).
      </p>
    );
  }

  async function patch(partial: Partial<ClipsConfig>) {
    setBusy(true);
    try {
      const next = await clipsSetConfig(partial);
      setConfig(next);
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveManual() {
    setBusy(true);
    try {
      const res = await requestClip({ source: "desktop", reason: "manual", meta: { source: "settings" } });
      if (!res.ok) throw new Error(res.error);
      useNotifications.getState().notify({
        version: "Clips",
        title: "Beweis bereit",
        description: res.value.name,
      });
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleMark() {
    setBusy(true);
    try {
      if (status?.markInAt) {
        const res = await clipsMarkOut({ source: "settings" });
        if (!res.ok) throw new Error(res.error);
        useNotifications.getState().notify({ version: "Clips", title: "Beweis bereit", description: res.value.name });
      } else {
        const res = await clipsMarkIn();
        if (!res.ok) throw new Error(res.error);
        useNotifications.getState().notify({
          version: "Clips",
          title: "Mark-In",
          description: "Aufnahme markiert – erneut für Mark-Out.",
        });
      }
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    setBusy(true);
    try {
      const res = await clipsDelete(id);
      if (!res.ok) throw new Error(res.error || "Löschen fehlgeschlagen.");
      await refresh();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }


  async function makeReport(clip: ClipInfo) {
    setReportBusyId(clip.id);
    setReportHint("Meldepaket wird erstellt…");
    setError("");
    try {
      const res = await clipsExportReport(clip.id, { maxMb: config?.reportMaxMb });
      if (!res.ok) throw new Error(res.error);
      const hints = res.value.hints?.filter(Boolean) ?? [];
      setReportHint(
        hints.length
          ? `${res.value.zipName} · ${hints.join(" · ")}`
          : `${res.value.zipName} bereit (${res.value.exportName})`,
      );
      useNotifications.getState().notify({
        version: "Clips",
        title: "Meldepaket erstellt",
        tone: "success",
        description: `${res.value.zipName} – ${res.value.hint}`,
        actionLabel: "Ordner öffnen",
        onClick: () => {
          void clipsOpenFolder();
        },
      });
    } catch (e) {
      setError(errorMessage(e));
      setReportHint("");
    } finally {
      setReportBusyId(null);
    }
  }

  function prepareDraft(clip: ClipInfo) {
    setClipEvidenceDraft({
      clipId: clip.id,
      clipName: clip.name,
      targetDisplayName: clip.meta?.target ?? null,
      reason: clip.reason,
      notes:
        clip.reason === "votekick" && clip.meta?.target
          ? `Automatischer Clip bei Votekick gegen ${clip.meta.target}${clip.meta.initiator ? ` (von ${clip.meta.initiator})` : ""}.${clip.sha256 ? `\nSHA-256: ${clip.sha256}` : ""}`
          : `Desktop-Clip: ${clip.name}${clip.sha256 ? `\nSHA-256: ${clip.sha256}` : ""}`,
    });
    openApp("evidence");
  }

  async function copySha(sha: string) {
    try {
      await navigator.clipboard.writeText(sha);
      useNotifications.getState().notify({ version: "Clips", title: "SHA-256 kopiert", description: sha.slice(0, 16) + "…" });
    } catch {
      setError("Zwischenablage nicht verfügbar.");
    }
  }

  return (
    <div className="grid gap-4">
      {!listenerMounted && <ClipCasePicker onDone={() => void refresh()} />}
      <ErrorText>{error}</ErrorText>
      <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
        <span>
          Status:{" "}
          <b className="text-fg">
            {!config?.enabled
              ? "Aus"
              : status?.active
                ? "Puffer aktiv"
                : status?.inInstance
                  ? config?.mode === "nurTrigger"
                    ? "Bereit (nur Trigger)"
                    : "Startet…"
                  : "Pausiert (keine Instanz)"}
          </b>
        </span>
      </div>
      <Field label="Speicherort" hint="Lokale Clips + Incident-JSON (Sidecar). Kein Upload ohne deinen Klick.">
        <div className="flex flex-wrap items-center gap-2">
          <code className="max-w-full truncate rounded bg-fg/8 px-2 py-1 text-[11px] text-fg">{status?.clipsDir || "…"}</code>
          <Btn disabled={busy} onClick={() => void clipsOpenFolder()}>
            <FolderOpen className="size-3.5" /> Ordner öffnen
          </Btn>
        </div>
      </Field>

      <Field label="Clips aktiv">
        <label className="flex items-center gap-2 text-[13px] text-fg">
          <input
            type="checkbox"
            checked={Boolean(config?.enabled)}
            disabled={busy || !config}
            onChange={(e) => void patch({ enabled: e.target.checked })}
          />
          Kurzclips bei Events speichern
        </label>
      </Field>

      <Field
        label="Modus"
        hint="Instanz: niedriger Dauer-Puffer in der Instanz (echter Pre-Buffer). Nur-Trigger: Pipeline schläft, startet erst bei Vote/Hotkey (weniger Last, kaum Vorgeschichte)."
      >
        <select
          className="h-9 w-full rounded-md border border-border bg-bg/60 px-3 text-[13px] text-fg"
          disabled={busy || !config}
          value={config?.mode ?? "instanz"}
          onChange={(e) => void patch({ mode: e.target.value === "nurTrigger" ? "nurTrigger" : "instanz" })}
        >
          <option value="instanz">Instanz-Puffer (Pre-Buffer, empfohlen)</option>
          <option value="nurTrigger">Nur bei Trigger / Vote (sparsam)</option>
        </select>
      </Field>

      <Field label="Quelle" hint="VRChat-Fenster wenn gefunden, sonst Primärmonitor.">
        <select
          className="h-9 w-full rounded-md border border-border bg-bg/60 px-3 text-[13px] text-fg"
          disabled={busy || !config}
          value={config?.source ?? "vrchat"}
          onChange={(e) => void patch({ source: e.target.value === "screen" ? "screen" : "vrchat" })}
        >
          <option value="vrchat">VRChat-Fenster (Fallback: Bildschirm)</option>
          <option value="screen">Primärmonitor</option>
        </select>
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={`Pre-Buffer: ${config?.preSeconds ?? 20}s`}>
          <input
            type="range"
            min={0}
            max={60}
            step={5}
            disabled={busy || !config}
            value={config?.preSeconds ?? 20}
            onChange={(e) => void patch({ preSeconds: Number(e.target.value), bufferSeconds: Math.max(Number(e.target.value), config?.bufferSeconds ?? 30) })}
            className="w-full"
          />
        </Field>
        <Field label={`Nachlauf: ${config?.postSeconds ?? 5}s`}>
          <input
            type="range"
            min={0}
            max={15}
            step={1}
            disabled={busy || !config}
            value={config?.postSeconds ?? 5}
            onChange={(e) => void patch({ postSeconds: Number(e.target.value) })}
            className="w-full"
          />
        </Field>
      </div>

      <Field label={`Ringpuffer-Länge: ${config?.bufferSeconds ?? 30}s`} hint="Max. gehaltene Segmente im Speicher (10–60).">
        <input
          type="range"
          min={10}
          max={60}
          step={5}
          disabled={busy || !config}
          value={config?.bufferSeconds ?? 30}
          onChange={(e) => void patch({ bufferSeconds: Number(e.target.value) })}
          className="w-full"
        />
      </Field>

      <Field label="Qualität">
        <select
          className="h-9 w-full rounded-md border border-border bg-bg/60 px-3 text-[13px] text-fg"
          disabled={busy || !config}
          value={config?.quality ?? "medium"}
          onChange={(e) => void patch({ quality: e.target.value as ClipsConfig["quality"] })}
        >
          {(Object.keys(QUALITY_LABEL) as ClipsConfig["quality"][]).map((q) => (
            <option key={q} value={q}>
              {QUALITY_LABEL[q]}
            </option>
          ))}
        </select>
      </Field>

      <Field label="Abgelehnter Votekick">
        <label className="flex items-center gap-2 text-[13px] text-fg">
          <input
            type="checkbox"
            checked={config?.keepOnFailedVote !== false}
            disabled={busy || !config}
            onChange={(e) => void patch({ keepOnFailedVote: e.target.checked })}
          />
          Clip behalten, auch wenn Vote fehlschlägt (Standard: an)
        </label>
      </Field>

      <div className="grid gap-3 sm:grid-cols-2">
        <Field label={`Aufbewahrung: ${config?.keepCount ?? 40} Clips`}>
          <input
            type="range"
            min={5}
            max={100}
            step={5}
            disabled={busy || !config}
            value={config?.keepCount ?? 40}
            onChange={(e) => void patch({ keepCount: Number(e.target.value) })}
            className="w-full"
          />
        </Field>
        <Field label={`Max. Speicher: ${config?.maxTotalMb ?? 800} MB`}>
          <input
            type="range"
            min={100}
            max={2000}
            step={50}
            disabled={busy || !config}
            value={config?.maxTotalMb ?? 800}
            onChange={(e) => void patch({ maxTotalMb: Number(e.target.value) })}
            className="w-full"
          />
        </Field>
      </div>


      <Field
        label={`Meldepaket-Video max.: ${config?.reportMaxMb ?? 50} MB`}
        hint="Zielgröße für das Ticket-Video. help.vrchat.com nennt kein Limit; Zendesk (Help-Desk-Plattform) erlaubt üblich 50 MB/Datei. feedback.vrchat.com-Bugreports: ca. 8 MB."
      >
        <input
          type="range"
          min={8}
          max={100}
          step={1}
          disabled={busy || !config}
          value={config?.reportMaxMb ?? 50}
          onChange={(e) => void patch({ reportMaxMb: Number(e.target.value) })}
          className="w-full"
        />
      </Field>

      <p className="rounded-md border border-border/70 bg-bg/40 px-2 py-1.5 text-[12px] text-muted">
        <b className="text-fg">Zuerst In-App melden, dann Ticket mit Beweis einreichen.</b> „Meldepaket erstellen“ legt ein ZIP
        unter clips/meldepakete/ ab (Video, Keyframes, Meldung, Ticket-Vorlage, Sidecar) – nur nach Klick, offline.
      </p>

      <p className="text-[12px] text-muted">
        Hotkeys: <kbd className="rounded bg-fg/10 px-1.5 py-0.5 text-[11px]">Strg+Umschalt+C</kbd> speichern ·{" "}
        <kbd className="rounded bg-fg/10 px-1.5 py-0.5 text-[11px]">Strg+Umschalt+M</kbd> Mark In/Out. Im Leerlauf ohne
        Instanz: Recorder komplett abgebaut.
      </p>

      <div className="flex flex-wrap gap-2">
        <Btn variant="primary" disabled={busy} onClick={() => void saveManual()}>
          <Video className="size-3.5" /> Jetzt Clip speichern
        </Btn>
        <Btn disabled={busy} onClick={() => void toggleMark()}>
          {status?.markInAt ? "Mark-Out (Clip)" : "Mark-In"}
        </Btn>
        <Btn disabled={busy} onClick={() => void refresh()}>
          Aktualisieren
        </Btn>
      </div>

      {reportHint && (
        <p className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
          <span>{reportHint}</span>
          <Btn variant="ghost" className="h-7 px-2" onClick={() => void clipsOpenFolder()}>
            <FolderOpen className="size-3.5" /> Ordner öffnen
          </Btn>
        </p>
      )}

      <div>
        <h4 className="mb-2 flex items-center gap-2 text-[13px] font-semibold">
          <Film className="size-4 text-accent" /> Gespeicherte Clips
        </h4>
        {!clips.length ? (
          <p className="text-[12px] text-muted">Noch keine Clips.</p>
        ) : (
          <ul className="grid max-h-72 gap-1 overflow-auto">
            {clips.map((c) => (
              <li key={c.id} className="flex flex-col gap-1 rounded-md border border-border/70 bg-bg/40 px-2 py-1.5 text-[12px]">
                <div className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate font-medium text-fg">{c.name}</div>
                    <div className="text-muted">
                      {formatSize(c.size)}
                      {c.reason ? ` · ${c.reason}` : ""}
                      {c.meta?.target ? ` · ${c.meta.target}` : ""}
                      {c.caseId ? ` · Fall ${c.caseId}` : " · nicht angehängt"}
                    </div>
                    {c.sha256 && (
                      <div className="mt-0.5 flex items-center gap-1 font-mono text-[10px] text-subtle">
                        <span className="truncate">SHA-256: {c.sha256}</span>
                        <button type="button" className="shrink-0 text-accent" onClick={() => void copySha(c.sha256!)} title="Kopieren">
                          <Copy className="size-3" />
                        </button>
                      </div>
                    )}
                  </div>
                  <Btn
                    variant="ghost"
                    className="h-7 px-2"
                    disabled={busy || reportBusyId === c.id}
                    onClick={() => void makeReport(c)}
                    title="Meldepaket (ZIP) für VRChat-Ticket"
                  >
                    {reportBusyId === c.id ? "…" : "Meldepaket erstellen"}
                  </Btn>
                  <Btn variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => openCasePicker(c)}>
                    An Fallakte hängen
                  </Btn>
                  <Btn variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => prepareDraft(c)}>
                    Evidence
                  </Btn>
                  <Btn variant="ghost" className="h-7 px-2" disabled={busy} onClick={() => void remove(c.id)} title="Löschen">
                    <Trash2 className="size-3.5" />
                  </Btn>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function ClipSavedListener() {
  useEffect(() => {
    listenerMounted = true;
    return () => {
      listenerMounted = false;
    };
  }, []);
  useEffect(() => {
    if (!hasDesktopClips()) return;
    return onClipSaved((info) => {
      useNotifications.getState().notify({
        id: `clip-${info.id}`,
        version: "Clips",
        title: "Beweis bereit",
        description: info.meta?.target
          ? `${info.name} · Ziel: ${info.meta.target} – Klick: an Fallakte hängen`
          : `${info.name} – Klick: an Fallakte hängen (kein Auto-Upload)`,
        actionLabel: "An Fallakte hängen",
        onClick: () => openCasePicker(info),
      });
    });
  }, []);
  return <ClipCasePicker />;
}

export function ClipCaptureButton({ className }: { className?: string }) {
  const [busy, setBusy] = useState(false);
  if (!hasDesktopClips()) return null;
  return (
    <Btn
      className={className}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void requestClip({ source: "desktop", reason: "manual", meta: { source: "ui" } })
          .then((res) => {
            if (!res.ok) throw new Error(res.error);
            useNotifications.getState().notify({
              version: "Clips",
              title: "Beweis bereit",
              description: res.value.name,
            });
          })
          .catch((e) =>
            useNotifications.getState().notify({
              version: "Clips",
              title: "Clip fehlgeschlagen",
              description: errorMessage(e),
            }),
          )
          .finally(() => setBusy(false));
      }}
    >
      <Video className="size-3.5" /> Clip
    </Btn>
  );
}

// ---- „An Fallakte hängen“: shared picker (clip list + toast „Beweis bereit“) ----

let listenerMounted = false;

const usePicker = create<{ clip: ClipInfo | null; open: (clip: ClipInfo) => void; close: () => void }>((set) => ({
  clip: null,
  open: (clip) => set({ clip }),
  close: () => set({ clip: null }),
}));

export function openCasePicker(clip: ClipInfo) {
  usePicker.getState().open(clip);
}

const STATUS_LABEL: Record<string, string> = { open: "Offen", working: "In Arbeit", waiting: "Wartet" };

function clipNotes(clip: ClipInfo) {
  return clip.reason === "votekick" && clip.meta?.target
    ? `Automatischer Clip bei Votekick gegen ${clip.meta.target}${clip.meta.initiator ? ` (von ${clip.meta.initiator})` : ""}.`
    : `Desktop-Clip: ${clip.name}`;
}

function ClipCasePicker({ onDone }: { onDone?: () => void }) {
  const clip = usePicker((s) => s.clip);
  const close = usePicker((s) => s.close);
  const [cases, setCases] = useState<EvidenceCase[] | null>(null);
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");

  useEffect(() => {
    if (!clip) return;
    setCases(null);
    setError("");
    setProgress("");
    setQuery(clip.meta?.target ?? "");
    listAttachableCases()
      .then(setCases)
      .catch((e) => {
        setCases([]);
        setError(errorMessage(e));
      });
  }, [clip]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = cases ?? [];
    if (!q) return list;
    return list.filter((c) =>
      [c.targetName, c.caseId, c.category, c.description, c.targetId].some((v) => v && v.toLowerCase().includes(q)),
    );
  }, [cases, query]);

  if (!clip) return null;

  async function attachTo(target: EvidenceCase | "new") {
    if (!clip) return;
    setBusy(true);
    setError("");
    try {
      const res = await attachClipToCase(clip.id, target === "new" ? "new" : target.path, {
        targetDisplayName: target === "new" ? (clip.meta?.target ?? null) : target.targetName,
        notes: clipNotes(clip),
        onProgress: (sent, total) => setProgress(`Hochladen zum Bot-PC: ${Math.round((sent / Math.max(1, total)) * 100)} %`),
      });
      useNotifications.getState().notify({
        version: "Clips",
        title: target === "new" ? "Neue Fallakte angelegt" : "An Fallakte gehängt",
        tone: "success",
        description: `${clip.name} → ${res.casePath}`,
      });
      close();
      onDone?.();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
      setProgress("");
    }
  }

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-bg/50 p-4" onMouseDown={() => !busy && close()}>
      <div
        className="flex max-h-[80vh] w-full max-w-lg flex-col gap-3 rounded-lg border border-border bg-surface p-4 shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div>
          <p className="text-[13px] font-medium">An Fallakte hängen</p>
          <p className="truncate text-[11px] text-muted">
            {clip.name} · {formatSize(clip.size)}
          </p>
        </div>
        <TextInput placeholder="Suchen (Person, Fall, Kategorie)…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <ErrorText>{error}</ErrorText>
        <ul className="grid min-h-0 flex-1 gap-1 overflow-auto">
          {cases === null && <li className="text-[12px] text-muted">Fallakten werden geladen…</li>}
          {cases !== null && !shown.length && <li className="text-[12px] text-muted">Keine passende offene Fallakte.</li>}
          {shown.map((c) => (
            <li key={c.path}>
              <button
                type="button"
                disabled={busy}
                onClick={() => void attachTo(c)}
                className="w-full rounded-md border border-border/70 bg-bg/40 px-2 py-1.5 text-left text-[12px] hover:border-accent disabled:opacity-50"
              >
                <div className="truncate font-medium text-fg">{c.targetName || c.caseId}</div>
                <div className="text-muted">
                  {c.platform} · {c.category || "Ohne Kategorie"} · {STATUS_LABEL[c.status] ?? c.status} ·{" "}
                  {c.createdAt ? new Date(c.createdAt).toLocaleDateString("de-DE") : "–"} · {c.fileCount} Dateien
                </div>
              </button>
            </li>
          ))}
        </ul>
        {progress && <p className="text-[11px] text-muted">{progress}</p>}
        <div className="flex justify-between gap-2">
          <Btn disabled={busy} onClick={() => void attachTo("new")}>
            Neue Fallakte
          </Btn>
          <Btn disabled={busy} onClick={close}>
            Abbrechen
          </Btn>
        </div>
      </div>
    </div>
  );
}
