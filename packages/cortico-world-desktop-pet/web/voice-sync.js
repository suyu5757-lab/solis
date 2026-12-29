/**
 * Natural approximate voice-bubble sync state machine for Coopanion Desktop Pet (Rev31 Voice V5).
 *
 * Design contract:
 * - Trusted identity binding: prefers (generationId, segmentPrefix/outputIndex, scriptStart..scriptEnd)
 *   from Core/World/StreamVoice over text heuristics. Never lets an old generation or mismatched
 *   segment match a new bubble, even when two turns contain identical Chinese phrases.
 * - Authoritative clock semantics: distinguishes `clockStatus: 'ok'` (idle vs playing) from
 *   `timeout | unavailable | error` (unknown). Transient outages hold the last trusted position
 *   smoothly for a bounded window; sustained outages degrade explicitly to `fallback` (never faking
 *   `finished`).
 * - Natural approximate progression: removes the old `1.06 * rate + 1` lead. Uses CoreAudio pipe
 *   latency compensation, punctuation-weighted rhythm anchors, cross-bubble interval slicing, and
 *   smooth monotonic frame rate-limiting so visible text naturally tracks audible speech (~0.5-1s).
 */

/** Characters stripped by StreamVoice speakable(), plus whitespace. */
const SPEECH_NOISE = /[\p{Extended_Pictographic}\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}\u{200D}]/u;
const CLAUSE_PAUSE = /[，,、：:；;]/;
const SENTENCE_PAUSE = /[。！？!?…]/;

/** Audio output pipe latency compensation (seconds) from ffmpeg stdin write to audible speaker output. */
const AUDIO_LATENCY_S = 0.12;
/** Max seconds to freeze at the last trusted position during a transient clock outage before fallback. */
const CLOCK_OUTAGE_FREEZE_S = 2.5;
/** Max seconds a matched beat waits without any clock progress before degrading to unsynced fallback. */
export const MATCHED_STALL_S = 3.5;
/** Grace window (seconds) for an idle healthy worker before treating an untrusted/text-only bubble as text-only. */
const IDLE_NO_AUDIO_GRACE_S = 1.6;
/** Grace window (seconds) for a trusted voiced beat (with generationId, not skipped) while MLX synthesizes first audio. */
export const VOICED_NO_AUDIO_GRACE_S = 6.5;
/** Fast exit grace (seconds) for a trailing beat after prior segments of the same generation already finished (e.g. tts-gate truncation). */
export const TRUNCATED_TAIL_GRACE_S = 0.35;
/** Grace window (seconds) between consecutive jobs when worker briefly reports idle. */
export const INTER_JOB_GRACE_S = 1.2;
/** Max seconds to wait for a busy worker to reach this bubble before falling back. */
export const BUSY_QUEUE_WAIT_S = 6.0;
/** Upper bound on smooth sentence-level reveal speed (cleaned chars/s) once audio onset is confirmed. */
const MAX_CATCHUP_CPS = 34.0;
/** Minimum smooth reveal speed (cleaned chars/s) for short/responsive sentence-level starts. */
const MIN_CATCHUP_CPS = 18.0;
/** Hold duration (seconds) after authoritative audio completion before advancing to the next bubble. */
export const VOICE_DONE_HOLD_S = 0.65;
/** Minimum reading dwell duration (seconds) for beats containing skippedSpans so technical text never flashes past unread. */
export const MIN_SKIPPED_DWELL_S = 1.6;

/**
 * Cleans display text identically to StreamVoice's speakable() + whitespace removal.
 * `map[i]` is the UTF-16 index in `text` corresponding to `clean[i]`.
 */
export function speechClean(text) {
  const out = [];
  const map = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    if (rest.startsWith('http://') || rest.startsWith('https://')) {
      const m = /^https?:\/\/\S+/.exec(rest);
      if (m) { i += m[0].length; continue; }
    }
    const cp = text.codePointAt(i);
    const ch = String.fromCodePoint(cp);
    const step = ch.length;
    if (/\s/.test(ch) || /[*_`~#>|]/.test(ch) || SPEECH_NOISE.test(ch)) { i += step; continue; }
    out.push(ch);
    map.push(i);
    i += step;
  }
  return { clean: out.join(''), map };
}

/**
 * Builds cumulative rhythm weights for a cleaned string so punctuation marks absorb slightly more
 * audio duration than ordinary characters (natural clause/sentence pacing without forced alignment).
 * Characters marked `true` in optional `zeroMask` (e.g. sanitizer `skippedSpans`) receive weight 0
 * so they consume zero speech time budget.
 */
export function buildRhythmWeights(clean, zeroMask = null) {
  const cum = new Array(clean.length + 1);
  cum[0] = 0;
  let hasPositive = false;
  for (let i = 0; i < clean.length; i++) {
    const masked = Boolean(zeroMask && zeroMask[i]);
    const ch = clean[i];
    const w = masked ? 0 : SENTENCE_PAUSE.test(ch) ? 2.4 : CLAUSE_PAUSE.test(ch) ? 1.6 : 1.0;
    if (w > 0) hasPositive = true;
    cum[i + 1] = cum[i] + w;
  }
  if (!hasPositive && clean.length > 0 && zeroMask) {
    return buildRhythmWeights(clean, null);
  }
  return cum;
}

/** Builds a per-character zero-weight mask for `clean[cleanStart..cleanEnd)` covered by `skippedSpans`. */
function buildSkippedZeroMask(state, cleanStart, cleanEnd, skippedSpans) {
  if (!Array.isArray(skippedSpans) || skippedSpans.length === 0) return null;
  const len = cleanEnd - cleanStart;
  if (len <= 0) return null;
  const base = state.scriptStart ?? 0;
  const mask = new Array(len).fill(false);
  let any = false;
  for (let k = 0; k < len; k++) {
    const rawPos = base + (state.map[cleanStart + k] ?? state.text.length);
    if (skippedSpans.some((sp) => sp && typeof sp.start === 'number' && typeof sp.end === 'number' && rawPos >= sp.start && rawPos < sp.end)) {
      mask[k] = true;
      any = true;
    }
  }
  return any ? mask : null;
}

/** Maps a fraction in [0, 1] onto a character count in [0, len] using rhythm weights. */
function weightedCharCount(cum, fraction) {
  const len = cum.length - 1;
  if (len <= 0) return 0;
  const total = cum[len];
  if (!(total > 0)) return 0;
  const targetW = Math.max(0, Math.min(1, fraction)) * total;
  let lo = 0;
  let hi = len;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (cum[mid] <= targetW) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Upper bound (seconds) for client-side linear clock extrapolation between /api/clock polls. */
const MAX_CLOCK_EXTRAPOLATION_S = 0.6;

/**
 * Normalizes a `/api/clock` response (or network failure) into a canonical snapshot with explicit
 * `clockStatus`: `'ok' | 'timeout' | 'unavailable' | 'error'`.
 */
export function normalizeClockSnapshot(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, clockStatus: 'unavailable', playing: false, current: null, queue: [], recent_finished: [], skippedKeys: [], truncatedOffsets: {} };
  }
  const status = typeof raw.clockStatus === 'string'
    ? raw.clockStatus
    : raw.ok === false
      ? 'error'
      : 'ok';
  const ok = status === 'ok' && raw.ok !== false;
  return {
    ...raw,
    ok,
    clockStatus: status,
    playing: ok ? Boolean(raw.playing) : false,
    current: ok ? (raw.current ?? null) : null,
    queue: ok && Array.isArray(raw.queue) ? raw.queue : [],
    recent_finished: ok && Array.isArray(raw.recent_finished) ? raw.recent_finished : [],
    skippedKeys: ok && Array.isArray(raw.skippedKeys) ? raw.skippedKeys : [],
    truncatedOffsets: ok && raw.truncatedOffsets && typeof raw.truncatedOffsets === 'object' ? raw.truncatedOffsets : {},
  };
}

/**
 * Projects a healthy playing clock snapshot forward by `ageSec` (bounded to MAX_CLOCK_EXTRAPOLATION_S)
 * so slower polling intervals keep smooth subtitle tracking without faking authoritative completion.
 */
export function extrapolateClockSnapshot(raw, ageSec) {
  const clock = normalizeClockSnapshot(raw);
  const age = Math.min(MAX_CLOCK_EXTRAPOLATION_S, Math.max(0, Number(ageSec) || 0));
  if (!clock.ok || !clock.playing || !clock.current || clock.current.done || !(age > 0)) return clock;
  const baseElapsed = Number(clock.current.elapsed) || 0;
  let nextElapsed = baseElapsed + age;
  if (clock.current.generation_done && Number(clock.current.duration) > 0) {
    nextElapsed = Math.min(Number(clock.current.duration), nextElapsed);
  }
  return {
    ...clock,
    current: {
      ...clock.current,
      elapsed: nextElapsed,
    },
  };
}

/**
 * Creates a fresh per-beat voice-bubble sync state.
 * `beat` may carry trusted identity fields from DesktopPetWorld:
 * `{ bubbleId, generationId, outputIndex, segmentPrefix, sayEpoch, scriptStart, scriptEnd, text }`.
 */
export function createVoiceSyncState(beat, now, latestClock = null) {
  const text = typeof beat?.text === 'string' ? beat.text : '';
  const { clean, map } = speechClean(text);
  const hasTrustedId = typeof beat?.generationId === 'string' && beat.generationId.length > 0;
  const hasRange = typeof beat?.scriptStart === 'number' && typeof beat?.scriptEnd === 'number' && beat.scriptEnd > beat.scriptStart;
  const segmentPrefix = typeof beat?.segmentPrefix === 'string' && beat.segmentPrefix
    ? beat.segmentPrefix
    : hasTrustedId && typeof beat?.outputIndex === 'number'
      ? `${beat.generationId}#${beat.outputIndex}:`
      : null;
  const silentKey = hasTrustedId && typeof beat?.outputIndex === 'number'
    ? `${beat.generationId}:${beat.outputIndex}`
    : null;
  const isSilent = beat?.silent === true;
  const truncatedAt = typeof beat?.truncatedAt === 'number' && Number.isFinite(beat.truncatedAt) ? beat.truncatedAt : null;

  return {
    bubbleId: beat?.bubbleId || null,
    generationId: hasTrustedId ? beat.generationId : null,
    outputIndex: typeof beat?.outputIndex === 'number' ? beat.outputIndex : null,
    segmentPrefix,
    silentKey,
    truncatedAt,
    sayEpoch: typeof beat?.sayEpoch === 'number' ? beat.sayEpoch : null,
    scriptStart: hasRange ? beat.scriptStart : null,
    scriptEnd: hasRange ? beat.scriptEnd : null,
    text,
    clean,
    map,
    jobs: new Map(),
    matchCursor: 0,
    doneCursor: 0,
    displayCursor: 0,
    lastShown: 0,
    matched: false,
    active: false,
    misaligned: false,
    workerEpoch: latestClock?.ok && typeof latestClock.epoch === 'number' ? latestClock.epoch : null,
    startedAt: now,
    firstShownAt: null,
    lastProgressAt: now,
    lastBusyAt: undefined,
    outageSince: null,
    syncMode: !clean || isSilent ? 'text-only' : 'waiting', // waiting | synced | degraded | fallback | text-only
    fallbackReason: !clean ? 'empty-speakable' : isSilent ? 'silent-segment' : null,
    off: !clean || isSilent,
  };
}

/**
 * Seamlessly upgrades an active `say-preview` voice-sync state into the formal `say` beat 0
 * without resetting `displayCursor`, `lastShown`, or `matched` status. Rebinds existing jobs
 * against the formal beat's updated range/text so a multi-beat preview chunk yields at its
 * true `audioEndRatio` instead of hogging the full chunk.
 */
export function mergePreviewIntoVoiceSyncState(state, beat) {
  if (!state || !beat) return state;
  const text = typeof beat.text === 'string' ? beat.text : state.text;
  const { clean, map } = speechClean(text);
  state.text = text;
  state.clean = clean;
  state.map = map;
  if (beat.bubbleId) state.bubbleId = beat.bubbleId;
  if (typeof beat.scriptStart === 'number' && typeof beat.scriptEnd === 'number' && beat.scriptEnd > beat.scriptStart) {
    state.scriptStart = beat.scriptStart;
    state.scriptEnd = beat.scriptEnd;
  }
  if (typeof beat.segmentPrefix === 'string' && beat.segmentPrefix) state.segmentPrefix = beat.segmentPrefix;
  if (typeof beat.sayEpoch === 'number') state.sayEpoch = beat.sayEpoch;
  state.lastShown = Math.min(state.lastShown, text.length);
  state.displayCursor = Math.min(state.displayCursor, clean.length);
  state.doneCursor = Math.min(state.doneCursor, clean.length);
  state.matchCursor = 0;

  if (state.jobs.size > 0) {
    const prevJobs = [...state.jobs.entries()];
    state.jobs.clear();
    let nextDoneCursor = 0;
    for (const [id, oldRec] of prevJobs) {
      const nextRec = oldRec?.rawJob ? bindJobToBeat(state, oldRec.rawJob) : null;
      if (nextRec) {
        nextRec.status = oldRec.status;
        state.jobs.set(id, nextRec);
        state.matchCursor = Math.max(state.matchCursor, nextRec.start + nextRec.len);
        if (nextRec.status === 'finished') {
          nextDoneCursor = Math.max(nextDoneCursor, nextRec.start + nextRec.len);
        }
      } else if (!oldRec?.rawJob) {
        state.jobs.set(id, oldRec);
        state.matchCursor = Math.max(state.matchCursor, Math.min(clean.length, oldRec.start + oldRec.len));
      }
    }
    state.doneCursor = Math.max(Math.min(state.doneCursor, clean.length), Math.min(nextDoneCursor, clean.length));
  }
  return state;
}

/**
 * Reconciles an incoming formal `say` order against a preview that already finished and closed
 * (`completedPreviewKeys`). Consumes the key, skips the already-spoken `beats[0]`/`bindings[0]`,
 * and returns `{ skippedFirst, beats, bindings }` (empty `beats` means ignore completely).
 */
export function resolveFormalSayAfterCompletedPreview(previewKey, completedPreviewKeys, beats, bindings = null) {
  if (!previewKey || !completedPreviewKeys || !completedPreviewKeys.has(previewKey)) {
    return {
      skippedFirst: false,
      beats: Array.isArray(beats) ? beats : [],
      bindings: Array.isArray(bindings) ? bindings : null,
    };
  }
  completedPreviewKeys.delete(previewKey);
  const restBeats = Array.isArray(beats) ? beats.slice(1) : [];
  const restBindings = Array.isArray(bindings) ? bindings.slice(1) : null;
  return {
    skippedFirst: true,
    beats: restBeats,
    bindings: restBindings && restBindings.length > 0 ? restBindings : null,
  };
}

/** Checks whether a worker job belongs to this beat's trusted identity. */
function matchesIdentity(state, job) {
  if (!job) return false;
  if (state.generationId) {
    // Trusted generationId is mandatory when the beat carries one: never match an untrusted or other-gen job.
    if (!job.generationId || job.generationId !== state.generationId) return false;
    if (state.segmentPrefix && typeof job.segmentId === 'string' && job.segmentId) {
      if (!job.segmentId.startsWith(state.segmentPrefix)) return false;
    }
    return true;
  }
  // Legacy / untrusted beat (no generationId): only allow matching jobs that also lack generationId,
  // or allow legacy text matching when StreamVoice wasn't bridged.
  return true;
}

/**
 * Computes the binding between a worker job and this beat's cleaned text.
 * Supports:
 * 1. Exact shared coordinate-space interval intersection (`scriptStart..scriptEnd` ∩ `job.textStart..job.textEnd`),
 *    handling 1 bubble -> N jobs AND 1 cross-bubble job -> 2 bubbles cleanly.
 * 2. Sequential cleaned-text matching when coordinates are absent (legacy protocol).
 */
function bindJobToBeat(state, job) {
  const jc = speechClean(job.text || '').clean;
  if (!jc) return null;

  const skippedSpans = Array.isArray(job.skippedSpans) ? job.skippedSpans : [];
  const rawJob = {
    id: job.id,
    text: job.text,
    generationId: job.generationId || null,
    segmentId: job.segmentId || null,
    textStart: typeof job.textStart === 'number' ? job.textStart : undefined,
    textEnd: typeof job.textEnd === 'number' ? job.textEnd : undefined,
    skippedSpans,
  };

  const hasBeatRange = state.scriptStart !== null && state.scriptEnd !== null;
  const hasJobRange = typeof job.textStart === 'number' && typeof job.textEnd === 'number' && job.textEnd > job.textStart;

  if (state.generationId && job.generationId === state.generationId && hasBeatRange && hasJobRange) {
    const overlapStart = Math.max(state.scriptStart, job.textStart);
    const overlapEnd = Math.min(state.scriptEnd, job.textEnd);
    const startDelta = Math.abs(job.textStart - state.scriptStart);

    // Recover from minor paragraph-break (`\n\n`) coordinate drift when the cleaned text matches directly.
    if (skippedSpans.length === 0 && state.clean.length > 0 && jc === state.clean && startDelta <= 16) {
      return {
        id: job.id,
        start: 0,
        len: state.clean.length,
        audioStartRatio: 0,
        audioEndRatio: 1,
        weights: buildRhythmWeights(state.clean, null),
        segmentId: job.segmentId || null,
        generationId: job.generationId || null,
        skippedSpans,
        jobTextEnd: job.textEnd,
        rawJob,
        status: 'queued',
        boundBy: 'identity-range',
      };
    }

    if (overlapEnd <= overlapStart) {
      // Cross-bubble job shifted slightly by `\n\n` breaks: bind by cleaned-text slice when nearby.
      if (skippedSpans.length === 0 && state.clean.length >= 2 && startDelta <= 16) {
        const idx = jc.indexOf(state.clean);
        if (idx >= 0) {
          return {
            id: job.id,
            start: 0,
            len: state.clean.length,
            audioStartRatio: idx / jc.length,
            audioEndRatio: (idx + state.clean.length) / jc.length,
            weights: buildRhythmWeights(state.clean, null),
            segmentId: job.segmentId || null,
            generationId: job.generationId || null,
            skippedSpans,
            jobTextEnd: job.textEnd,
            rawJob,
            status: 'queued',
            boundBy: 'identity-text',
          };
        }
      }
      return null; // Job belongs to a different beat in the same generation!
    }

    const jobSpan = job.textEnd - job.textStart;
    const localRawStart = overlapStart - state.scriptStart;
    const localRawEnd = overlapEnd - state.scriptStart;

    let cleanStart = state.map.findIndex((rawIdx) => rawIdx >= localRawStart);
    if (cleanStart < 0) return null;
    let cleanEnd = state.clean.length;
    for (let i = cleanStart; i < state.map.length; i++) {
      if (state.map[i] >= localRawEnd) { cleanEnd = i; break; }
    }
    if (cleanEnd <= cleanStart) return null;

    const sliceClean = state.clean.slice(cleanStart, cleanEnd);
    // Reject tiny spurious boundary overlaps (<= 4 chars) caused by `\n\n` coordinate drift when text does not match at all.
    if (
      skippedSpans.length === 0
      && sliceClean.length <= 4
      && sliceClean.length < state.clean.length
      && sliceClean.length < jc.length
      && !jc.includes(sliceClean)
    ) {
      return null;
    }

    // If a cross-bubble job contains the full beat text but `\n\n` drift clipped the raw range, align to the full beat slice.
    if (
      skippedSpans.length === 0
      && (cleanStart > 0 || cleanEnd < state.clean.length)
      && state.clean.length >= 2
      && jc.length > state.clean.length
      && jc.includes(state.clean)
    ) {
      const idx = jc.indexOf(state.clean);
      return {
        id: job.id,
        start: 0,
        len: state.clean.length,
        audioStartRatio: idx / jc.length,
        audioEndRatio: (idx + state.clean.length) / jc.length,
        weights: buildRhythmWeights(state.clean, null),
        segmentId: job.segmentId || null,
        generationId: job.generationId || null,
        skippedSpans,
        jobTextEnd: job.textEnd,
        rawJob,
        status: 'queued',
        boundBy: 'identity-range',
      };
    }

    // Cross-bubble slice ratios within this job's audio duration.
    const audioStartRatio = Math.max(0, Math.min(1, (overlapStart - job.textStart) / jobSpan));
    const audioEndRatio = Math.max(audioStartRatio, Math.min(1, (overlapEnd - job.textStart) / jobSpan));
    const zeroMask = buildSkippedZeroMask(state, cleanStart, cleanEnd, skippedSpans);

    return {
      id: job.id,
      start: cleanStart,
      len: cleanEnd - cleanStart,
      audioStartRatio,
      audioEndRatio,
      weights: buildRhythmWeights(sliceClean, zeroMask),
      segmentId: job.segmentId || null,
      generationId: job.generationId || null,
      skippedSpans,
      jobTextEnd: job.textEnd,
      rawJob,
      status: 'queued',
      boundBy: 'identity-range',
    };
  }

  // Fallback when beat has generationId but no shared scriptStart/scriptEnd, or legacy protocol.
  let start = -1;
  if (state.clean.startsWith(jc, state.matchCursor)) {
    start = state.matchCursor;
  } else if (!state.matched) {
    start = state.clean.indexOf(jc);
  }
  if (start < 0 && skippedSpans.length > 0 && state.generationId && job.generationId === state.generationId) {
    start = state.matchCursor;
    const len = Math.max(1, state.clean.length - start);
    const zeroMask = buildSkippedZeroMask(state, start, start + len, skippedSpans);
    return {
      id: job.id,
      start,
      len,
      audioStartRatio: 0,
      audioEndRatio: 1,
      weights: buildRhythmWeights(state.clean.slice(start, start + len), zeroMask),
      segmentId: job.segmentId || null,
      generationId: job.generationId || null,
      skippedSpans,
      jobTextEnd: typeof job.textEnd === 'number' ? job.textEnd : null,
      rawJob,
      status: 'queued',
      boundBy: 'identity-sanitized',
    };
  }
  if (start < 0) return null;

  const zeroMask = buildSkippedZeroMask(state, start, start + jc.length, skippedSpans);
  return {
    id: job.id,
    start,
    len: jc.length,
    audioStartRatio: 0,
    audioEndRatio: 1,
    weights: buildRhythmWeights(state.clean.slice(start, start + jc.length), zeroMask),
    segmentId: job.segmentId || null,
    generationId: job.generationId || null,
    skippedSpans,
    jobTextEnd: typeof job.textEnd === 'number' ? job.textEnd : null,
    rawJob,
    status: 'queued',
    boundBy: state.generationId ? 'identity-text' : 'legacy-text',
  };
}

/** Advances doneCursor past any trailing characters covered by sanitizer skippedSpans. */
function advancePastSkippedSpans(state, skippedSpans) {
  if (!Array.isArray(skippedSpans) || skippedSpans.length === 0) return;
  if (state.doneCursor >= state.clean.length) return;
  const base = state.scriptStart ?? 0;
  while (state.doneCursor < state.clean.length) {
    const rawPos = base + (state.map[state.doneCursor] ?? state.text.length);
    const covered = skippedSpans.some((sp) => sp && typeof sp.start === 'number' && typeof sp.end === 'number' && rawPos >= sp.start && rawPos < sp.end);
    if (!covered) break;
    state.doneCursor++;
  }
}

/**
 * Advances the voice-sync state machine by one UI frame (`dt` seconds).
 *
 * Returns:
 * - `handled`: true while voice sync owns the bubble; false once degraded/text-only fallback takes over.
 * - `shown`: target UTF-16 length in `beat.text` to display (monotonically non-decreasing).
 * - `beatDone`: true when the beat finished normally or was cancelled.
 * - `holdSeconds`: how long to hold after `beatDone` (VOICE_DONE_HOLD_S on normal finish, 0 on cancel).
 * - `cancelled`: true if actively cut by worker epoch/cancellation.
 * - `syncMode` / `reason`: observable state for diagnostics.
 */
export function stepVoiceSync(state, rawClock, now, dt, opts = null) {
  if (!state || state.off) {
    return { handled: false, shown: state?.lastShown ?? 0, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: state?.syncMode ?? 'fallback', reason: state?.fallbackReason ?? null };
  }

  const ageSec = rawClock && typeof rawClock === 'object' && typeof rawClock._ageSec === 'number' ? rawClock._ageSec : 0;
  const clock = ageSec > 0 ? extrapolateClockSnapshot(rawClock, ageSec) : normalizeClockSnapshot(rawClock);

  // 1. Handle clock outages explicitly: NEVER treat timeout/unavailable/error as idle or finished!
  if (!clock.ok) {
    if (state.outageSince === null) state.outageSince = now;
    const outageSec = now - state.outageSince;
    if (outageSec < CLOCK_OUTAGE_FREEZE_S) {
      state.syncMode = state.matched ? 'degraded' : 'waiting';
      return { handled: true, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: state.syncMode, reason: `clock-${clock.clockStatus}` };
    }
    state.off = true;
    state.syncMode = 'fallback';
    state.fallbackReason = `clock-${clock.clockStatus}`;
    return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: state.syncMode, reason: state.fallbackReason };
  }

  // Clock is healthy (`clockStatus === 'ok'`).
  state.outageSince = null;

  // 1b. Fast-path for segments explicitly skipped/muted by StreamVoice TTS gate.
  if (!state.matched && state.silentKey && clock.skippedKeys.includes(state.silentKey)) {
    state.off = true;
    state.syncMode = 'text-only';
    state.fallbackReason = 'skipped-by-gate';
    return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'text-only', reason: 'skipped-by-gate' };
  }
  const rawClockTrunc = state.silentKey && clock.truncatedOffsets && typeof clock.truncatedOffsets[state.silentKey] === 'number' && Number.isFinite(clock.truncatedOffsets[state.silentKey])
    ? clock.truncatedOffsets[state.silentKey]
    : null;
  const effectiveTruncatedAt = state.truncatedAt !== null && rawClockTrunc !== null
    ? Math.min(state.truncatedAt, rawClockTrunc)
    : (state.truncatedAt ?? rawClockTrunc);
  if (!state.matched && effectiveTruncatedAt !== null && state.scriptStart !== null && state.scriptStart >= effectiveTruncatedAt) {
    state.off = true;
    state.syncMode = 'text-only';
    state.fallbackReason = 'truncated-tail-no-audio';
    return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'text-only', reason: 'truncated-tail-no-audio' };
  }

  // 1c. Audio-driven preemption: if a strictly newer queued generation is already playing, yield immediately.
  if (clock.playing && clock.current?.generationId && state.generationId && clock.current.generationId !== state.generationId) {
    const newer = opts?.newerGenerationIds;
    const isNewerPlaying = newer && (typeof newer.has === 'function' ? newer.has(clock.current.generationId) : Array.isArray(newer) && newer.includes(clock.current.generationId));
    if (isNewerPlaying) {
      state.displayCursor = state.clean.length;
      state.doneCursor = state.clean.length;
      state.lastShown = state.text.length;
      return { handled: true, shown: state.text.length, beatDone: true, holdSeconds: 0, cancelled: false, syncMode: 'synced', reason: 'superseded-by-newer-audio' };
    }
  }

  // 2. Worker epoch tracking: an epoch bump while this beat is actively playing means it was cut.
  if (typeof clock.epoch === 'number') {
    if (state.workerEpoch === null) {
      state.workerEpoch = clock.epoch;
    } else if (clock.epoch !== state.workerEpoch) {
      if (state.active) {
        return { handled: true, shown: state.lastShown, beatDone: true, holdSeconds: 0, cancelled: true, syncMode: 'cancelled', reason: 'worker-epoch-changed' };
      }
      state.workerEpoch = clock.epoch;
    }
  }

  // 3. Inspect current + queue jobs and bind matching ones.
  const jobs = [];
  if (clock.current) jobs.push(clock.current);
  for (const q of clock.queue) jobs.push(q);

  const seen = new Set();
  let rawTargetClean = state.doneCursor;
  let activeRate = Number(clock.cps) || 4.7;
  let crossBubbleSliceCompleted = false;

  for (const job of jobs) {
    if (!job || typeof job.id !== 'string' || typeof job.text !== 'string' || !job.text) continue;
    if (!matchesIdentity(state, job)) continue;
    seen.add(job.id);

    let rec = state.jobs.get(job.id);
    if (!rec) {
      if (state.misaligned) break;
      rec = bindJobToBeat(state, job);
      if (!rec) {
        // With trusted identity ranges, a non-overlapping job simply belongs to another beat.
        if (state.generationId && state.scriptStart !== null) continue;
        if (!state.matched) continue;
        state.misaligned = true;
        break;
      }
      state.jobs.set(job.id, rec);
      state.matchCursor = Math.max(state.matchCursor, rec.start + rec.len);
    }

    const isCurrent = Boolean(clock.current && clock.current.id === job.id);
    if (isCurrent) {
      state.matched = true;
      state.active = true;
      state.syncMode = 'synced';
      state.lastProgressAt = now;
      rec.status = 'playing';
    }

    if (job.done) {
      if (job.cancelled) {
        rec.status = 'cancelled';
        return { handled: true, shown: state.lastShown, beatDone: true, holdSeconds: 0, cancelled: true, syncMode: 'cancelled', reason: 'job-cancelled' };
      }
      if (job.error) {
        rec.status = 'failed';
        state.off = true;
        state.syncMode = 'fallback';
        state.fallbackReason = 'speak-failed';
        return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'fallback', reason: 'speak-failed' };
      }
      rec.status = 'finished';
      const end = rec.start + rec.len;
      rawTargetClean = Math.max(rawTargetClean, end);
      state.doneCursor = Math.max(state.doneCursor, end);
      state.matchCursor = Math.max(state.matchCursor, end);
      continue;
    }

    if (isCurrent) {
      const cps = Number(clock.cps) || 4.7;
      const fullJobCleanLen = Math.max(1, speechClean(job.text).clean.length);
      const hasFinalDur = Boolean(job.generation_done && Number(job.duration) > 0);
      const estTotalDur = hasFinalDur ? Number(job.duration) : fullJobCleanLen / cps;
      activeRate = estTotalDur > 0 ? fullJobCleanLen / estTotalDur : cps;

      const rawElapsed = Number(job.elapsed) || 0;
      const effectiveElapsed = Math.max(0, rawElapsed - AUDIO_LATENCY_S);
      const sliceStartS = estTotalDur * rec.audioStartRatio;
      const sliceEndS = estTotalDur * rec.audioEndRatio;
      const sliceDurS = Math.max(0.08, sliceEndS - sliceStartS);

      // If this job spans into a subsequent beat and audio has already passed our slice end:
      if (rec.audioEndRatio < 0.999 && effectiveElapsed >= sliceEndS) {
        crossBubbleSliceCompleted = true;
        const end = rec.start + rec.len;
        rawTargetClean = Math.max(rawTargetClean, end);
        state.doneCursor = Math.max(state.doneCursor, end);
        break;
      }

      const sliceElapsed = Math.max(0, effectiveElapsed - sliceStartS);
      const audioOnset = effectiveElapsed > 0 || rawElapsed > 0.05;
      if (!audioOnset) {
        // Gate first-char reveal on actual audible onset so bubbles never pop 1-2 chars while waiting for synthesis.
        break;
      }
      let frac = Math.min(1, sliceElapsed / sliceDurS);
      // Sentence-level sync: once audio onset is confirmed, smoothly reveal the full current sentence (~0.3-0.6s)
      // while holding bubble exit until authoritative audio completion (`doneCursor >= state.clean.length`).
      const fastRevealFrac = Math.min(1, Math.max(frac, sliceElapsed / 0.45));
      let targetInSlice = weightedCharCount(rec.weights, fastRevealFrac);
      if (targetInSlice < 1) targetInSlice = 1;
      // Hold the very last character until authoritative completion (unless cross-bubble slice ended).
      targetInSlice = Math.min(Math.max(0, rec.len - 1), targetInSlice);
      rawTargetClean = Math.max(rawTargetClean, rec.start + targetInSlice);
      break;
    }
    break;
  }

  // 4. Authoritative terminal receipts in `recent_finished` (disappearing from current/queue is NOT proof).
  const terminal = new Map(clock.recent_finished.map((r) => [r.id, r]));
  for (const [id, rec] of state.jobs) {
    if (seen.has(id) || rec.status === 'finished') continue;
    const receipt = terminal.get(id);
    if (!receipt) continue;
    if (state.generationId && receipt.generationId && receipt.generationId !== state.generationId) continue;
    if (receipt.cancelled) {
      rec.status = 'cancelled';
      return { handled: true, shown: state.lastShown, beatDone: true, holdSeconds: 0, cancelled: true, syncMode: 'cancelled', reason: 'receipt-cancelled' };
    }
    if (!receipt.ok || receipt.error) {
      rec.status = 'failed';
      state.off = true;
      state.syncMode = 'fallback';
      state.fallbackReason = 'speak-failed';
      return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'fallback', reason: 'speak-failed' };
    }
    rec.status = 'finished';
    state.matched = true;
    state.lastProgressAt = now;
    const end = rec.start + rec.len;
    rawTargetClean = Math.max(rawTargetClean, end);
    state.doneCursor = Math.max(state.doneCursor, end);
    state.matchCursor = Math.max(state.matchCursor, end);
    advancePastSkippedSpans(state, rec.skippedSpans);
  }

  // 4b. Authoritative catch-up when audio has already moved past or finished this beat before it started.
  if (!state.matched && state.jobs.size === 0 && state.generationId && state.scriptStart !== null && state.scriptEnd !== null) {
    if (
      clock.playing
      && clock.current
      && matchesIdentity(state, clock.current)
      && typeof clock.current.textStart === 'number'
      && clock.current.textStart >= state.scriptEnd
    ) {
      state.displayCursor = state.clean.length;
      state.doneCursor = state.clean.length;
      state.lastShown = state.text.length;
      return {
        handled: true,
        shown: state.text.length,
        beatDone: true,
        holdSeconds: 0,
        cancelled: false,
        syncMode: 'synced',
        reason: 'superseded-by-later-segment',
      };
    }

    const alreadyFinished = clock.recent_finished.some((r) => {
      if (!r || !r.ok || r.cancelled || r.error) return false;
      if (!matchesIdentity(state, r)) return false;
      const hasReceiptRange = typeof r.textStart === 'number' && typeof r.textEnd === 'number' && r.textEnd > r.textStart;
      if (hasReceiptRange && r.textStart <= state.scriptStart && r.textEnd >= state.scriptEnd) return true;
      if (typeof r.text === 'string' && r.text && state.clean.length >= 2) {
        const rc = speechClean(r.text).clean;
        if (rc && (rc === state.clean || rc.includes(state.clean))) {
          if (!hasReceiptRange) return true;
          if (Math.abs(r.textStart - state.scriptStart) <= 16 || (r.textStart <= state.scriptStart && r.textEnd + 16 >= state.scriptEnd)) {
            return true;
          }
        }
      }
      return false;
    });
    if (alreadyFinished) {
      state.displayCursor = state.clean.length;
      state.doneCursor = state.clean.length;
      state.lastShown = state.text.length;
      const hasUpcoming = Boolean(opts?.hasNextBeat || clock.playing || clock.queue.length > 0);
      return {
        handled: true,
        shown: state.text.length,
        beatDone: true,
        holdSeconds: hasUpcoming ? 0 : VOICE_DONE_HOLD_S,
        cancelled: false,
        syncMode: 'synced',
        reason: 'already-finished-before-start',
      };
    }
  }

  // If every bound job for this beat finished and no other matching job remains in current/queue,
  // close out sanitized/shortened tails immediately instead of stalling for MATCHED_STALL_S.
  if (state.matched && state.doneCursor < state.clean.length && state.jobs.size > 0) {
    const allBoundDone = [...state.jobs.values()].every((r) => r.status === 'finished');
    const hasSanitizedSpan = [...state.jobs.values()].some((r) => (r.skippedSpans && r.skippedSpans.length > 0) || r.boundBy === 'identity-sanitized');
    const hasMoreOwnJobs = jobs.some((j) => matchesIdentity(state, j) && !j.done);
    if (allBoundDone && !hasMoreOwnJobs && (hasSanitizedSpan || effectiveTruncatedAt !== null || !clock.playing || (clock.current?.generationId && state.generationId && clock.current.generationId !== state.generationId))) {
      state.doneCursor = state.clean.length;
      rawTargetClean = state.clean.length;
    }
  }

  if (state.misaligned) {
    state.off = true;
    state.syncMode = 'fallback';
    state.fallbackReason = 'misaligned';
    return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'fallback', reason: 'misaligned' };
  }

  // 5. Smooth rate-limited progression (monotonic, no sudden full-sentence jumps after clock recovery).
  const stepDt = Math.max(0, Math.min(0.1, dt || 0.016));
  const clampedTarget = Math.min(state.clean.length, rawTargetClean);
  if (clampedTarget > state.displayCursor) {
    if (state.displayCursor < 1 && clampedTarget >= 1) {
      // Reveal the first character immediately once audible playback begins (avoids 100-266ms ramp-up lag).
      state.displayCursor = 1;
    } else {
      const gap = clampedTarget - state.displayCursor;
      const catchupCps = Math.max(MIN_CATCHUP_CPS, Math.min(MAX_CATCHUP_CPS, Math.max(28, activeRate * 2.2) + gap * 2.0));
      state.displayCursor = Math.min(clampedTarget, state.displayCursor + catchupCps * stepDt);
    }
  }

  const revealClean = Math.floor(state.displayCursor);
  let shown = state.lastShown;
  if (revealClean > 0) {
    const pos = Math.min(revealClean, state.clean.length);
    const idx = state.map[pos - 1];
    const mapped = idx === undefined ? state.text.length : idx + 1;
    if (mapped > shown) {
      shown = Math.min(state.text.length, mapped);
      state.lastShown = shown;
      if (state.firstShownAt === null && shown > 0) state.firstShownAt = now;
      state.lastProgressAt = now;
    }
  }

  // 6. Check authoritative beat completion.
  if (state.clean.length > 0 && state.doneCursor >= state.clean.length) {
    if (state.firstShownAt === null) state.firstShownAt = now;
    state.displayCursor = state.clean.length;
    state.lastShown = state.text.length;
    let holdSeconds = crossBubbleSliceCompleted ? 0.15 : VOICE_DONE_HOLD_S;
    let skippedChars = 0;
    for (const rec of state.jobs.values()) {
      if (Array.isArray(rec.skippedSpans) && rec.skippedSpans.length > 0) {
        for (const sp of rec.skippedSpans) {
          if (sp && typeof sp.start === 'number' && typeof sp.end === 'number' && sp.end > sp.start) {
            skippedChars += sp.end - sp.start;
          }
        }
      }
    }
    if (effectiveTruncatedAt !== null && state.scriptEnd !== null && state.scriptEnd > effectiveTruncatedAt) {
      const truncStart = state.scriptStart !== null ? Math.max(state.scriptStart, effectiveTruncatedAt) : effectiveTruncatedAt;
      if (state.scriptEnd > truncStart) skippedChars += state.scriptEnd - truncStart;
    }
    if (skippedChars > 0) {
      const minDwell = Math.min(3.2, Math.max(MIN_SKIPPED_DWELL_S, skippedChars * 0.045));
      const visibleElapsed = Math.max(0, now - state.firstShownAt);
      holdSeconds = Math.max(holdSeconds, minDwell - visibleElapsed);
    }
    return {
      handled: true,
      shown: state.text.length,
      beatDone: true,
      holdSeconds,
      cancelled: false,
      syncMode: 'synced',
      reason: crossBubbleSliceCompleted ? 'cross-bubble-slice-done' : 'finished',
    };
  }

  // 7. Waiting / stall guards.
  if (state.matched) {
    if (now - state.lastProgressAt > MATCHED_STALL_S) {
      state.off = true;
      state.syncMode = 'fallback';
      state.fallbackReason = 'clock-stalled';
      return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'fallback', reason: 'clock-stalled' };
    }
    return { handled: true, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: state.syncMode, reason: null };
  }

  const workerBusy = clock.playing || clock.queue.length > 0;
  if (workerBusy) state.lastBusyAt = now;
  if (workerBusy && now - state.startedAt < BUSY_QUEUE_WAIT_S) {
    return { handled: true, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'waiting', reason: null };
  }
  // If earlier beats of this exact generation already finished playing and the worker is now completely idle,
  // this trailing beat was truncated by tts-gate -> exit to text-only within 0.35s instead of stalling for 6.5s.
  if (!workerBusy && state.generationId && state.scriptStart !== null && state.scriptStart > 0) {
    const priorFinished = clock.recent_finished.some((r) => {
      if (!r || r.generationId !== state.generationId) return false;
      if (state.segmentPrefix && typeof r.segmentId === 'string' && r.segmentId) {
        return r.segmentId.startsWith(state.segmentPrefix);
      }
      return true;
    });
    if (priorFinished && now - state.startedAt >= TRUNCATED_TAIL_GRACE_S) {
      state.off = true;
      state.syncMode = 'text-only';
      state.fallbackReason = 'truncated-tail-no-audio';
      return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'text-only', reason: 'truncated-tail-no-audio' };
    }
  }
  if (state.lastBusyAt !== undefined && now - state.lastBusyAt < INTER_JOB_GRACE_S) {
    return { handled: true, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'waiting', reason: null };
  }
  const noAudioGrace = state.generationId ? VOICED_NO_AUDIO_GRACE_S : IDLE_NO_AUDIO_GRACE_S;
  if (now - state.startedAt < noAudioGrace) {
    return { handled: true, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'waiting', reason: null };
  }

  // Healthy idle worker with no audio queued for this beat -> bounded text-only mode.
  state.off = true;
  state.syncMode = 'text-only';
  state.fallbackReason = 'no-audio';
  return { handled: false, shown: state.lastShown, beatDone: false, holdSeconds: 0, cancelled: false, syncMode: 'text-only', reason: 'no-audio' };
}
