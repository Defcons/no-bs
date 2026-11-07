// The in-progress gym session. Kept in React state and mirrored to IndexedDB on
// every change so a phone refresh / accidental close mid-workout loses nothing.
import { useCallback, useEffect, useRef, useState } from "react";
import { db, getSetting, setSetting, type StoredWorkout } from "../db";
import type { DayTemplate, ExercisePerf, SetEntry, WorkoutBreak } from "../types";
import { uid } from "./uid";
import { resolveExercise } from "./exercises";
import { mmss } from "./format";
import { sessionKeys } from "./sheetSync";

export type Draft = {
  startedAt: number; // epoch ms (session start, for the date)
  date: string; // ISO datetime
  dayName: string;
  templateId?: number;
  exercises: ExercisePerf[];
  note?: string;
  restEndsAt?: number; // epoch ms; running rest timer survives reload
  restStartedAt?: number; // epoch ms the current break began (to record its actual length)
  breaks?: WorkoutBreak[]; // rest periods taken this session (banked as each break ends)
  custom?: boolean; // "Alternative" free-form session (editable name/exercises)
  trackGps?: boolean; // record a GPS route for this (cardio) session
  treadmill?: boolean; // treadmill/indoor mode — step-based distance/pace instead of GPS
  editId?: number; // when set, finishing UPDATES this existing workout (History edit)
  // Full workout timer: pure WALL-CLOCK since it started (user decision 2026-07-08 —
  // no pause/reset/idle-cap). wRunning = "has started" (Start button / first edit),
  // wSegStart = the start epoch. wAccumMs is only used as the FIXED recorded
  // duration when editing a past workout (wRunning stays false there).
  wRunning: boolean;
  wAccumMs: number;
  wSegStart: number;
  // Separate stopwatch (starts stopped).
  swRunning: boolean;
  swAccumMs: number; // ms banked before the current running segment
  swSegStart: number; // epoch ms the current running segment started (if swRunning)
  // Mood 1-10.
  moodBefore?: number;
  moodAfter?: number;
  // Epoch ms of the last real activity (a set edited/marked done, a break started).
  // An AUTO-end (left the gym / HR strap off) logs duration up to THIS, not "now" —
  // so the walk to the locker room + drive home isn't counted as workout time.
  lastActivityAt?: number;
};

const DRAFT_KEY = "activeDraft";

function isoNow(): string {
  return new Date().toISOString();
}

function swElapsedMs(d: Draft): number {
  return d.swAccumMs + (d.swRunning ? Date.now() - d.swSegStart : 0);
}

// Bank the currently-running break (if any) as a WorkoutBreak record. The rest is
// capped at its planned length (restEndsAt) so a late auto-dismiss or a finish taken
// mid-break can't inflate it; an early skip records the actual short rest. Returns
// null when no break is running (restStartedAt unset) or the rest rounds to 0s.
export function closeCurrentBreak(d: Pick<Draft, "restStartedAt" | "restEndsAt" | "breaks">): WorkoutBreak | null {
  if (d.restStartedAt == null) return null;
  const end = d.restEndsAt != null ? Math.min(Date.now(), d.restEndsAt) : Date.now();
  const sec = Math.round((end - d.restStartedAt) / 1000);
  if (sec <= 0) return null;
  return { at: d.restStartedAt, sec };
}

// Marker prefix for the auto-added interval line, so re-finishing/editing a session
// never appends a second copy.
export const INTERVAL_NOTE_PREFIX = "⏱ Intervals:";

// A one-line interval breakdown from the recorded breaks — the rests split the
// session into work efforts (start→1st break, between breaks, last break→end).
// Returns null unless there are ≥2 rests AND ≥2 work efforts, so it only fires on
// genuine interval/cardio sessions. `endMs` is the session end (start + duration).
export function intervalSummary(startedAt: number, endMs: number, breaks: WorkoutBreak[] | undefined): string | null {
  if (!breaks || breaks.length < 2) return null;
  const sorted = [...breaks].sort((a, b) => a.at - b.at);
  const work: number[] = [];
  let cursor = startedAt;
  for (const b of sorted) {
    const w = Math.round((b.at - cursor) / 1000);
    if (w > 0) work.push(w);
    cursor = b.at + b.sec * 1000;
  }
  const tail = Math.round((endMs - cursor) / 1000);
  if (tail > 0) work.push(tail);
  if (work.length < 2) return null;
  const avg = (xs: number[]) => Math.round(xs.reduce((a, c) => a + c, 0) / xs.length);
  return `${INTERVAL_NOTE_PREFIX} ${work.length} × avg work ${mmss(avg(work))} / rest ${mmss(avg(sorted.map((b) => b.sec)))}`;
}
// Workout time: banked ms + the current running segment. Paused/not-started/edit
// drafts show the banked total (wAccumMs); a running one adds the live segment.
// Standard stopwatch math — same shape as swElapsedMs. Exported so PipView ticks
// from the exact same math as the in-app header.
export function wElapsedMs(d: Pick<Draft, "wAccumMs" | "wRunning" | "wSegStart">): number {
  return d.wAccumMs + (d.wRunning ? Date.now() - d.wSegStart : 0);
}

// Build fresh exercises for a day, pre-filling each set POSITION with the heaviest
// NORMAL-reps weight lifted at that position across the last 4 sessions of this
// exercise (so set 1 gets its own recent best, etc. — keeping your ramp). Guidance
// only: since 1.56.0 only DONE sets save their numbers. `history` = this day-type's
// past sessions, newest first. `rememberReps` (the setting, on by default) also seeds
// each set's reps from history — see `repsAt` below.
export function buildExercises(tpl: DayTemplate, history: StoredWorkout[], rememberReps = true): ExercisePerf[] {
  return tpl.exercises.map((e) => {
    const resolved = resolveExercise(e.name, e.exerciseId);
    const eid = resolved.id;
    const nSets = e.scheme.sets ?? 3;
    const defReps = typeof e.scheme.reps === "number" ? e.scheme.reps : null;
    // The last 4 sessions that actually logged a weight for this exercise (newest
    // first; matched by resolved catalog id so spelling variants still line up).
    const recent: SetEntry[][] = [];
    for (const w of history) {
      const p = w.exercises.find((x) => resolveExercise(x.name, x.exerciseId).id === eid);
      if (p && p.sets.some((s) => s.weight != null)) {
        recent.push(p.sets);
        if (recent.length >= 4) break;
      }
    }
    const prevSets = recent[0]; // most recent = the "last time" reference + fallback
    // A "normal working set": a real weight taken for AT LEAST the scheme's target
    // reps — so a heavy sub-target grind or a light back-off/drop set doesn't seed the prefill.
    const normal = (s: SetEntry) => s.weight != null && (defReps == null || (s.reps != null && s.reps >= defReps));
    // Final fallback for a position with no data of its own: the heaviest NORMAL weight
    // seen across the recent sessions — never the literal last set, which is often a
    // lighter drop/back-off set (a 4th set below the template's count).
    let topNormal: number | null = null;
    for (const sets of recent) for (const s of sets) if (normal(s) && (topNormal == null || (s.weight as number) > topNormal)) topNormal = s.weight as number;
    // Per position: heaviest normal-reps weight at that position over the last 4
    // sessions; fall back to last time's normal weight there, then the top normal weight.
    // Only positions 0..nSets-1 (the template's set count) are prefilled, so an EXTRA
    // 4th set (a drop set) logged last time is never carried into next time's prefill.
    const seed: (number | null)[] = Array.from({ length: nSets }, (_, i) => {
      let best: number | null = null;
      for (const sets of recent) {
        const s = sets[i];
        if (s && normal(s) && (best == null || (s.weight as number) > best)) best = s.weight as number;
      }
      const prevAtPos = prevSets?.[i];
      return best ?? (prevAtPos && normal(prevAtPos) ? (prevAtPos.weight as number) : null) ?? topNormal;
    });
    // Rep memory (progressive overload on reps): a set starts at the MOST reps you did
    // at its seeded weight in that same position over the last 4 sessions that logged
    // this exercise — so 3×10 → 3×12 → 3×15 at one weight carries over, and a heavier
    // seed (no reps at it yet) starts back at the scheme reps. Only sets at or above the
    // scheme reps count, so it never starts below the scheme. A bodyweight move with no
    // added weight matches its plain-BW sets. Numeric schemes only (not "Max").
    const bw = resolved.unit === "bodyweight";
    const repHistory: SetEntry[][] = [];
    if (rememberReps && defReps != null) {
      for (const w of history) {
        const p = w.exercises.find((x) => resolveExercise(x.name, x.exerciseId).id === eid);
        if (p && p.sets.some((s) => s.reps != null)) {
          repHistory.push(p.sets);
          if (repHistory.length >= 4) break;
        }
      }
    }
    const repsAt = (i: number, weight: number | null): number | null => {
      if (defReps == null || (weight == null && !bw)) return null;
      let best: number | null = null;
      for (const sets of repHistory) {
        const s = sets[i];
        if (!s || s.reps == null || s.reps < defReps || (s.weight ?? 0) !== (weight ?? 0)) continue;
        if (best == null || s.reps > best) best = s.reps;
      }
      return best;
    };
    // Mark a seeded weight as an unconfirmed prefill so the card dims its cue + number
    // until the user edits the weight or ticks the set done (SetInput).
    const sets: SetEntry[] = seed.map((w, i) => {
      const weight = w ?? topNormal;
      const remembered = repsAt(i, weight);
      // `target` = the same seed value, kept as the fixed goal so the set's weight
      // border greens above / reds below it even after the user edits the kilos.
      // `repsTarget` = the remembered reps, the reps border's goal (ExerciseCard).
      return {
        id: uid(),
        weight,
        reps: remembered ?? defReps,
        ...(weight != null ? { prefill: true, target: weight } : {}),
        ...(remembered != null ? { repsTarget: remembered } : {}),
      };
    });
    return { id: uid(), name: e.name, exerciseId: e.exerciseId, scheme: e.scheme, step: e.step, sets };
  });
}

export function useActiveWorkout() {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [elapsed, setElapsed] = useState(0); // full workout time (auto)
  const [swElapsed, setSwElapsed] = useState(0); // separate stopwatch
  const saveTimer = useRef<number | undefined>(undefined);
  // True from finish() entry until the draft null-write lands: blocks EVERY persist
  // path (debounced + background flush) so a late update()/flush can't write the
  // pre-finish draft back after the null and resurrect the session as a ghost.
  const finishing = useRef(false);
  const draftRef = useRef<Draft | null>(null);
  draftRef.current = draft;

  // Load any persisted draft on mount (migrate pre-stopwatch drafts).
  useEffect(() => {
    getSetting<Draft | null>(DRAFT_KEY, null).then((d) => {
      if (d && d.swAccumMs === undefined) {
        d.swRunning = false;
        d.swAccumMs = 0;
        d.swSegStart = Date.now();
      }
      if (d && d.wAccumMs === undefined) {
        d.wRunning = true;
        d.wAccumMs = 0;
        d.wSegStart = d.startedAt;
      }
      setDraft(d);
      setLoaded(true);
    });
  }, []);

  // Persist immediately when backgrounded/closed (the debounce could otherwise lose
  // the last edit if the OS kills the app). And on becoming VISIBLE, adopt the
  // persisted copy if it differs: two web/PWA windows each loaded the draft once and
  // then last-writer-wins-overwrote each other (sets logged in window A vanished
  // when window B touched anything). Since we flush on hide, anything different in
  // the DB when we come back was written by ANOTHER window after our flush — newer
  // by construction. (Two windows both visible at once still race — phone-first
  // app, accepted.) Also picks up a finish/cancel done elsewhere (adopts null).
  useEffect(() => {
    const flush = () => {
      window.clearTimeout(saveTimer.current);
      if (finishing.current) return; // mid-finish: draftRef still holds the pre-null draft
      setSetting(DRAFT_KEY, draftRef.current);
    };
    const onVis = () => {
      if (document.visibilityState === "hidden") {
        flush();
        return;
      }
      if (finishing.current) return;
      getSetting<Draft | null>(DRAFT_KEY, null).then((d) => {
        if (finishing.current) return;
        if (JSON.stringify(d) !== JSON.stringify(draftRef.current)) setDraft(d ?? null);
      });
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("pagehide", flush);
    return () => {
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("pagehide", flush);
    };
  }, []);

  // Tick both timers once per second: the full workout time (always running) and
  // the separate controllable stopwatch.
  useEffect(() => {
    if (!draft) return;
    const tick = () => {
      setElapsed(Math.floor(wElapsedMs(draft) / 1000));
      setSwElapsed(Math.floor(swElapsedMs(draft) / 1000));
    };
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [draft?.wRunning, draft?.wSegStart, draft?.wAccumMs, draft?.swRunning, draft?.swSegStart, draft?.swAccumMs]);

  // Debounced persistence of the draft.
  const persist = useCallback((d: Draft | null) => {
    window.clearTimeout(saveTimer.current);
    if (finishing.current) return; // a late update() during finish() must not re-arm the timer
    saveTimer.current = window.setTimeout(() => {
      setSetting(DRAFT_KEY, d);
    }, 200);
  }, []);

  const update = useCallback(
    (fn: (d: Draft) => Draft) => {
      setDraft((cur) => {
        if (!cur) return cur;
        const next = fn(cur);
        persist(next);
        return next;
      });
    },
    [persist],
  );

  const start = useCallback(async (tpl: DayTemplate) => {
    const history = (await db.workouts.where("dayName").equals(tpl.name).toArray()).sort((a, b) =>
      b.date.localeCompare(a.date),
    );
    const rememberReps = await getSetting<boolean>("rememberReps", true);
    const now = Date.now();
    const d: Draft = {
      startedAt: now,
      date: isoNow(),
      dayName: tpl.name,
      templateId: tpl.id,
      exercises: buildExercises(tpl, history, rememberReps),
      wRunning: false, // starts on Start button or first weight/rep edit
      wAccumMs: 0,
      wSegStart: now,
      swRunning: false,
      swAccumMs: 0,
      swSegStart: now,
      lastActivityAt: now,
    };
    setDraft(d);
    setSetting(DRAFT_KEY, d);
  }, []);

  // Load an existing (past) workout into the editor. Finishing updates it in place.
  const beginEdit = useCallback((w: StoredWorkout) => {
    const now = Date.now();
    const d: Draft = {
      startedAt: new Date(w.date).getTime() || now,
      date: w.date,
      dayName: w.dayName,
      templateId: w.templateId,
      editId: w.id,
      custom: true, // fully editable: rename/add/remove
      exercises: w.exercises.map((e) => ({
        id: uid(),
        name: e.name,
        exerciseId: e.exerciseId,
        scheme: e.scheme,
        note: e.note,
        skipped: e.skipped,
        sets: e.sets.map((s) => ({ ...s, id: uid() })),
      })),
      note: w.note,
      moodBefore: w.moodBefore,
      moodAfter: w.moodAfter,
      breaks: w.breaks, // preserve recorded breaks across a History edit
      wRunning: false,
      wAccumMs: (w.durationSec ?? 0) * 1000, // keep the recorded duration editable
      wSegStart: now,
      swRunning: false,
      swAccumMs: 0,
      swSegStart: now,
      lastActivityAt: now,
    };
    setDraft(d);
    setSetting(DRAFT_KEY, d);
  }, []);

  // Free-form "Alternative" session: editable title + you add your own exercises.
  const startCustom = useCallback((label = "Alternative") => {
    const now = Date.now();
    const d: Draft = {
      startedAt: now,
      date: isoNow(),
      dayName: label,
      exercises: [],
      custom: true,
      wRunning: false,
      wAccumMs: 0,
      wSegStart: now,
      swRunning: false,
      swAccumMs: 0,
      swSegStart: now,
      lastActivityAt: now,
    };
    setDraft(d);
    setSetting(DRAFT_KEY, d);
  }, []);

  // Idempotent: start the workout timer if it isn't already running (called on
  // the Start button / first weight-rep edit). From then on it's pure wall-clock —
  // no pause/reset. Editing a past workout must NOT restart the clock (its
  // recorded duration lives in wAccumMs and is kept as-is).
  // Idempotent auto-start on the Start button / first weight-rep edit. Skips a
  // timer that's already running, an edit draft, AND one the user has manually
  // paused (wAccumMs > 0 means it ran and was banked) — an explicit pause sticks
  // until they tap to resume, rather than a set edit silently restarting it.
  const startWorkoutTimer = useCallback(
    () =>
      update((d) =>
        d.wRunning || d.editId != null || d.wAccumMs > 0 ? d : { ...d, wRunning: true, wSegStart: Date.now() },
      ),
    [update],
  );

  // Tap the workout timer to pause/resume it. Pausing banks the running segment
  // into wAccumMs; resuming (or a first tap before any set is logged) starts a new
  // segment. No-op while editing a past workout (its duration is fixed in wAccumMs).
  const toggleWorkoutTimer = useCallback(
    () =>
      update((d) =>
        d.editId != null
          ? d
          : d.wRunning
            ? { ...d, wRunning: false, wAccumMs: d.wAccumMs + (Date.now() - d.wSegStart) }
            : { ...d, wRunning: true, wSegStart: Date.now() },
      ),
    [update],
  );

  // Stopwatch controls.
  const toggleStopwatch = useCallback(
    () =>
      update((d) =>
        d.swRunning
          ? { ...d, swRunning: false, swAccumMs: d.swAccumMs + (Date.now() - d.swSegStart) }
          : { ...d, swRunning: true, swSegStart: Date.now() },
      ),
    [update],
  );
  const resetStopwatch = useCallback(
    () => update((d) => ({ ...d, swAccumMs: 0, swSegStart: Date.now() })),
    [update],
  );

  // Reorder exercises for THIS session only (template order is untouched).
  const moveExercise = useCallback(
    (i: number, dir: -1 | 1) =>
      update((d) => {
        const j = i + dir;
        if (j < 0 || j >= d.exercises.length) return d;
        const ex = [...d.exercises];
        [ex[i], ex[j]] = [ex[j], ex[i]];
        return { ...d, exercises: ex };
      }),
    [update],
  );

  const cancel = useCallback(() => {
    // Kill any in-flight debounced persist — a stale timer firing after the
    // null-write would resurrect the draft as a ghost in-progress workout.
    window.clearTimeout(saveTimer.current);
    setDraft(null);
    setSetting(DRAFT_KEY, null);
  }, []);

  // Persist the finished session and clear the draft. HR stats + extra fields
  // (e.g. a recorded GPS track) optional.
  const finish = useCallback(
    async (
      hr?: { avg?: number; max?: number },
      extra?: Partial<StoredWorkout>,
      opts?: { endedAt?: number; autoBreaks?: WorkoutBreak[] },
    ) => {
      if (!draft || finishing.current) return;
      window.clearTimeout(saveTimer.current); // same ghost-draft guard as cancel()
      // Manual finish → wall-clock. Auto-end → up to the last logged set (opts.endedAt),
      // clamped so it can never go negative or below a couple of minutes.
      // A clock that never ran (a cardio-only session never edits a set, which is what
      // starts it) falls back to wall-clock since start instead of saving 0 s.
      const durationSec =
        opts?.endedAt != null
          ? Math.max(60, Math.floor((opts.endedAt - draft.startedAt) / 1000))
          : draft.editId == null && !draft.wRunning && !draft.wAccumMs
            ? Math.floor((Date.now() - draft.startedAt) / 1000)
            : Math.floor(wElapsedMs(draft) / 1000);
      // Bank a break still running at finish, then keep the session's breaks (if any),
      // plus any auto-detected rest breaks the caller passed (Today's movement auto-pause).
      const lastBreak = closeCurrentBreak(draft);
      const merged = [
        ...(draft.breaks ?? []),
        ...(lastBreak ? [lastBreak] : []),
        ...(opts?.autoBreaks ?? []),
      ];
      const breaks = merged.length ? merged : undefined;
      // Interval/cardio sessions (custom, ≥2 rests) get a one-line interval breakdown
      // auto-appended to the note. Gated on editId == null: beginEdit sets custom:true
      // purely for editability, so without the gate a History edit of a STRENGTH
      // session (which banks breaks since 1.54.0) would get the line appended —
      // "strength/template sessions never get it" must survive edits too. The
      // dedup-guard below additionally stops re-finish duplicates on real customs.
      const ivLine =
        draft.custom && draft.editId == null
          ? intervalSummary(draft.startedAt, draft.startedAt + durationSec * 1000, breaks)
          : null;
      const note =
        ivLine && !(draft.note ?? "").includes(INTERVAL_NOTE_PREFIX)
          ? `${draft.note ? draft.note + "\n" : ""}${ivLine}`
          : draft.note;
      const row: StoredWorkout = {
        date: draft.date,
        dayName: draft.dayName,
        templateId: draft.templateId,
        // Custom sessions: keep any named exercise as typed (free-form, no prefill).
        // Template sessions: a set counts ONLY if it was marked DONE — an unfinished
        // set means skipped, so its (usually prefilled) numbers are NOT logged, and an
        // exercise with no done set + no note is dropped. This reverses the 2026-07-12
        // "prefill saves" rule: the Today prefill still SHOWS last week's weights for
        // guidance, but only what you tick off is recorded.
        exercises: draft.custom
          ? draft.exercises.filter((ex) => ex.name.trim() !== "")
          : draft.exercises
              .filter(
                (ex) =>
                  (ex.sets.some((s) => s.done || s.note) || ex.note) &&
                  // An alternative added mid-session must have a name to be kept.
                  (!ex.added || ex.name.trim() !== ""),
              )
              .map((ex) => ({
                ...ex,
                // Drop the transient `prefill`/`target`/`repsTarget` UI guidance from every saved set.
                sets: ex.sets.map(({ prefill: _pf, target: _t, repsTarget: _rt, ...s }) =>
                  s.done ? s : { ...s, weight: null, reps: null, seconds: null, distanceM: null, assist: null },
                ),
              })),
        note,
        durationSec,
        avgHr: hr?.avg,
        maxHr: hr?.max,
        moodBefore: draft.moodBefore,
        moodAfter: draft.moodAfter,
        breaks,
        source: "app",
        // Flag free-form Alternative sessions so stats can optionally exclude them
        // from the weekly count (undefined for template sessions → stays clean).
        custom: draft.custom || undefined,
        // Alternative sessions sync too — the script auto-creates a named block.
        synced: undefined,
        ...extra,
      };
      const editing = draft.editId != null;
      // Everything above is synchronous — nothing can interleave. From the first
      // await until the null-write lands, a queued update()/background flush could
      // write the pre-finish draft back AFTER the null (a saved-AND-in-progress
      // ghost, double-finish → duplicate row), so persists are blocked here.
      finishing.current = true;
      try {
        if (editing) {
          // Update the existing workout in place; keep its original date/source/synced.
          // The sheet (if it was pushed or imported) still holds the PRE-edit version —
          // remember its keys so "Import from sheet" doesn't add it back as a new session.
          const prev = await db.workouts.get(draft.editId!);
          await db.workouts.update(draft.editId!, {
            ...(prev ? { sheetKeys: [...new Set([...(prev.sheetKeys ?? []), ...sessionKeys(prev)])] } : {}),
            // Its sheet column carries the session Id → re-push, and the script updates that
            // column in place. (Older columns without an Id are left as they are.)
            ...(prev?.sheetIdPushed ? { synced: false } : {}),
            dayName: row.dayName,
            exercises: row.exercises,
            note: row.note,
            moodBefore: row.moodBefore,
            moodAfter: row.moodAfter,
            breaks: row.breaks,
            durationSec: row.durationSec,
          });
        } else {
          await db.workouts.add(row);
        }
        setDraft(null);
        await setSetting(DRAFT_KEY, null);
      } finally {
        finishing.current = false;
      }
      return { ...row, custom: draft.custom, edited: editing };
    },
    [draft],
  );

  return {
    draft,
    loaded,
    elapsed,
    swElapsed,
    start,
    startCustom,
    beginEdit,
    cancel,
    finish,
    update,
    startWorkoutTimer,
    toggleWorkoutTimer,
    toggleStopwatch,
    resetStopwatch,
    moveExercise,
  };
}
