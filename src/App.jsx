import { useState, useEffect } from "react";
import { supabase, syncProfileToSupabase, loadProfileFromSupabase, syncSessionsToSupabase, loadSessionsFromSupabase } from "./supabaseClient";

// ─── Constants ────────────────────────────────────────────────────────────────
const CHRONOTYPES = {
  lark: { label: "Early Bird", desc: "Peak before noon", peakStart: 8, peakEnd: 11, icon: "sunrise" },
  neutral: { label: "Midday Owl", desc: "Peak mid-morning", peakStart: 10, peakEnd: 13, icon: "sun" },
  owl: { label: "Night Owl", desc: "Peak evening", peakStart: 18, peakEnd: 21, icon: "moon" },
};
const MOODS = [
  { value: 1, label: "Drained", bars: 1 },
  { value: 2, label: "Low", bars: 2 },
  { value: 3, label: "Neutral", bars: 3 },
  { value: 4, label: "Good", bars: 4 },
  { value: 5, label: "Peak", bars: 5 },
];
const ENERGIES = [
  { value: "low", icon: "bolt", label: "Low", bars: 1 },
  { value: "medium", icon: "bolt", label: "Medium", bars: 2 },
  { value: "high", icon: "bolt", label: "High", bars: 3 },
];
const PRIORITY_META = {
  high: { color: "#f87171", bg: "rgba(248,113,113,0.1)", border: "rgba(248,113,113,0.30)", label: "High", icon: "flame" },
  medium: { color: "#fbbf24", bg: "rgba(251,191,36,0.1)", border: "rgba(251,191,36,0.30)", label: "Medium", icon: "book" },
  low: { color: "#34d399", bg: "rgba(52,211,153,0.1)", border: "rgba(52,211,153,0.30)", label: "Low", icon: "target" },
};

// ─── Storage (localStorage + Supabase sync) ──────────────────────────────────
const Store = {
  getSessions: () => JSON.parse(localStorage.getItem('zt_sessions') || '[]'),
  saveSessions: (s) => {
    localStorage.setItem('zt_sessions', JSON.stringify(s));
    syncSessionsToSupabase(s); // background sync
  },
  getProfile: () => JSON.parse(localStorage.getItem('zt_profile') || 'null'),
  saveProfile: (p) => {
    localStorage.setItem('zt_profile', JSON.stringify(p));
    syncProfileToSupabase(p); // background sync
  },
  getApiKey: () => import.meta.env.VITE_ANTHROPIC_API_KEY || '',
};

// ─── Helpers ──────────────────────────────────────────────────────────────────
const toMin = (t) => { const [h, m] = t.split(":").map(Number); return h * 60 + m; };
const toTime = (m) => `${String(Math.floor(m / 60) % 24).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const fmtMin = (m) => m >= 60 ? `${Math.floor(m / 60)}h ${m % 60 > 0 ? m % 60 + "m" : ""}`.trim() : `${m}m`;
const formatAMPM = (time24) => {
  if (!time24) return "";
  const [hStr, mStr] = time24.split(":");
  if (!hStr || !mStr) return time24;
  const h = parseInt(hStr, 10);
  const ampm = h >= 12 ? 'PM' : 'AM';
  return `${h % 12 || 12}:${mStr} ${ampm}`;
};
const uid = () => Math.random().toString(36).slice(2, 8);

// ─── Multi-window schedule builder ───────────────────────────────────────────
function checkIfPeak(cursor, chronotype, analyticsPeakHour) {
  let peakStart, peakEnd;
  if (analyticsPeakHour !== null && analyticsPeakHour !== undefined) {
    peakStart = analyticsPeakHour;
    peakEnd = analyticsPeakHour + 2;
  } else {
    const ct = CHRONOTYPES[chronotype];
    if (!ct) return false;
    peakStart = ct.peakStart;
    peakEnd = ct.peakEnd;
  }
  return cursor >= peakStart * 60 && cursor < peakEnd * 60;
}

function calculateBreakDuration(chunkDur, mood, energy, inPeak) {
  let brk = chunkDur >= 60 ? 15 : chunkDur >= 30 ? 10 : 5;
  const lowE = energy === "low" || mood <= 2;
  const highE = energy === "high" && mood >= 4;

  if (lowE) brk += 5;
  else if (highE) brk -= 5;

  if (!inPeak) brk += 5;
  else brk -= 5;

  return Math.max(5, Math.min(30, brk));
}

function adaptOrder(tasks, mood, energy, chronotype, startMin, analyticsPeakHour) {
  const lowE = energy === "low" || mood <= 2;
  const highE = energy === "high" && mood >= 4;

  const inPeak = checkIfPeak(startMin, chronotype, analyticsPeakHour);

  return [...tasks].sort((a, b) => {
    const score = (t) => {
      let s = t.priority === "high" ? (inPeak ? 0 : highE ? 10 : 20) : t.priority === "medium" ? 5 : 30;
      if (lowE && t.priority === "high") s += 25;
      if (lowE && t.priority === "medium") s -= 5;
      return s;
    };
    return score(a) - score(b);
  });
}

function buildMultiWindowSchedule(tasks, windows, mood, energy, chronotype, analyticsPeakHour) {
  const sortedWins = [...windows].sort((a, b) => toMin(a.start) - toMin(b.start));

  let remainingChunks = [];
  tasks.forEach(t => {
    let rem = t.duration, part = 1;
    while (rem > 0) {
      const chunk = Math.min(rem, 60);
      remainingChunks.push({ ...t, chunkDur: chunk, part: t.duration > 60 ? part : 0 });
      rem -= chunk; part++;
    }
  });

  const allBlocks = [];
  const warnings = [];

  sortedWins.forEach((win, wi) => {
    let cursor = toMin(win.start);
    const endMin = toMin(win.end);

    if (endMin <= cursor) { warnings.push(`Window ${wi + 1}: end must be after start.`); return; }

    allBlocks.push({ id: `win_${wi}`, type: "divider", label: `Window ${wi + 1}  ·  ${formatAMPM(win.start)}–${formatAMPM(win.end)}`, totalMin: endMin - cursor });

    while (remainingChunks.length > 0 && cursor < endMin) {
      remainingChunks = adaptOrder(remainingChunks, mood, energy, chronotype, cursor, analyticsPeakHour);

      const cIdx = remainingChunks.findIndex(c => cursor + c.chunkDur <= endMin);
      if (cIdx === -1) break;

      const c = remainingChunks.splice(cIdx, 1)[0];

      allBlocks.push({
        id: `${c.id}_p${c.part || 0}_w${wi}`,
        taskId: c.id,
        name: c.part ? `${c.name} (pt.${c.part})` : c.name,
        priority: c.priority, duration: c.chunkDur,
        start: toTime(cursor), end: toTime(cursor + c.chunkDur),
        type: "task", windowIdx: wi,
      });
      cursor += c.chunkDur;

      const inPeak = checkIfPeak(cursor, chronotype, analyticsPeakHour);
      const brk = calculateBreakDuration(c.chunkDur, mood, energy, inPeak);
      if (cursor + brk <= endMin && remainingChunks.length > 0) {
        allBlocks.push({ id: `brk_${cursor}_w${wi}`, type: "break", name: "Break", start: toTime(cursor), end: toTime(cursor + brk), duration: brk, windowIdx: wi });
        cursor += brk;
      }
    }
  });

  if (remainingChunks.length > 0) {
    const missed = [...new Set(remainingChunks.map(c => c.name))];
    warnings.push(`Couldn't fit: ${missed.join(', ')}.`);
  }

  return { blocks: allBlocks, warnings };
}

// ─── Reschedule helper ────────────────────────────────────────────────────────
function rescheduleFromBlock(blocks, removedId, windows, mood, energy, chronotype, analyticsPeakHour) {
  const removedIdx = blocks.findIndex(b => b.id === removedId);
  if (removedIdx < 0) return blocks;
  const removed = blocks[removedIdx];
  const winIdx = removed.windowIdx;

  // Save skipped task info
  const skippedDur = removed.duration;
  const skippedName = removed.name;
  const skippedPriority = removed.priority;
  const skippedTaskId = removed.taskId;
  const skippedStart = toMin(removed.start);
  const skippedEnd = toMin(removed.end);

  // --- Step 1: Remove ONLY the skipped task block (and its following break) ---
  const idsToRemove = new Set([removedId]);
  const nextBlock = blocks[removedIdx + 1];
  if (nextBlock?.type === "break" && nextBlock.windowIdx === winIdx) {
    idsToRemove.add(nextBlock.id);
  }

  let result = blocks.filter(b => !idsToRemove.has(b.id));

  // --- Step 2: Fill the gap left by the skipped task with a break ---
  // The gap is from skippedStart to the start of whatever comes next in this window
  const nextTaskInWin = result.find(b => b.windowIdx === winIdx && b.type === "task" && toMin(b.start) >= skippedStart);
  const gapEnd = nextTaskInWin ? toMin(nextTaskInWin.start) : (windows[winIdx] ? toMin(windows[winIdx].end) : skippedEnd);
  const gapDur = gapEnd - skippedStart;

  if (gapDur > 0) {
    // Insert a free/break block in the gap
    const gapBlock = {
      id: `brk_gap_${uid()}`, type: "break", name: "Free (skipped)",
      start: toTime(skippedStart), end: toTime(gapEnd),
      duration: gapDur, windowIdx: winIdx,
    };
    // Find insertion point: right before the next task/break in this window after the gap
    const insertPoint = result.findIndex(b => b.windowIdx === winIdx && b.start && toMin(b.start) >= skippedStart);
    if (insertPoint >= 0) {
      result.splice(insertPoint, 0, gapBlock);
    } else {
      // Append at end of window blocks
      const dividerIdx = result.findIndex(b => b.type === "divider" && b.id === `win_${winIdx}`);
      const lastWinIdx = result.reduce((acc, b, i) => b.windowIdx === winIdx ? i : acc, dividerIdx);
      result.splice(lastWinIdx + 1, 0, gapBlock);
    }
  }

  // --- Step 3: Reschedule the skipped task at the END of available time ---
  let skippedInserted = false;

  // Scan all windows starting from the current one
  for (let wi = winIdx; wi < windows.length; wi++) {
    const win = windows[wi];
    const winEnd = toMin(win.end);

    // Find the last block (task or break) in this window to know where free time starts
    const winBlocks = result.filter(b => b.windowIdx === wi && (b.type === "task" || b.type === "break"));
    let freeStart;
    if (winBlocks.length > 0) {
      const lastBlock = winBlocks[winBlocks.length - 1];
      freeStart = toMin(lastBlock.end);
    } else {
      freeStart = toMin(win.start);
    }

    // Need enough room for the skipped task
    if (freeStart + skippedDur <= winEnd) {
      const laterInsertions = [];

      // Add a break before the rescheduled task if there are tasks already in this window
      const hasTasksBefore = winBlocks.some(b => b.type === "task");
      if (hasTasksBefore) {
        const inPeak = checkIfPeak(freeStart, chronotype, analyticsPeakHour);
        const brk = calculateBreakDuration(skippedDur, mood, energy, inPeak);
        if (freeStart + brk + skippedDur <= winEnd) {
          laterInsertions.push({
            id: `brk_rsc_${uid()}`, type: "break", name: "Break",
            start: toTime(freeStart), end: toTime(freeStart + brk),
            duration: brk, windowIdx: wi,
          });
          freeStart += brk;
        }
      }

      laterInsertions.push({
        id: `${skippedTaskId}_rsc_${uid()}`,
        taskId: skippedTaskId,
        name: `${skippedName} (rescheduled)`,
        priority: skippedPriority,
        duration: skippedDur,
        start: toTime(freeStart),
        end: toTime(freeStart + skippedDur),
        type: "task",
        windowIdx: wi,
      });

      // Splice into result at end of this window's blocks
      const dividerIdx = result.findIndex(b => b.type === "divider" && b.id === `win_${wi}`);
      const lastIdx = result.reduce((acc, b, i) => b.windowIdx === wi ? i : acc, dividerIdx);
      result.splice(lastIdx + 1, 0, ...laterInsertions);
      skippedInserted = true;
      break;
    }
  }

  return result;
}

// ─── Analytics ───────────────────────────────────────────────────────────────
function analyze(sessions) {
  if (!sessions.length) return { peakHour: null, avgFocus: null, hourlyFocus: {}, moodTrend: [] };
  const map = {};
  sessions.forEach(s => {
    if (s.focus && s.startTime) {
      const h = parseInt(s.startTime);
      if (!map[h]) map[h] = [];
      map[h].push(s.focus);
    }
  });
  const hourlyFocus = {}; let peakHour = null, best = 0;
  Object.entries(map).forEach(([h, arr]) => {
    const avg = arr.reduce((a, b) => a + b, 0) / arr.length;
    hourlyFocus[h] = +avg.toFixed(2);
    if (avg > best) { best = avg; peakHour = +h; }
  });
  const allF = sessions.filter(s => s.focus).map(s => s.focus);
  const avgFocus = allF.length ? +(allF.reduce((a, b) => a + b, 0) / allF.length).toFixed(2) : null;
  const moodTrend = sessions.slice(-7).map(s => ({ mood: s.mood || 3, energy: s.energy || "medium" }));
  return { peakHour, avgFocus, hourlyFocus, moodTrend };
}

// ─── Claude API ───────────────────────────────────────────────────────────────
async function callClaude(prompt, maxTokens = 900) {
  const apiKey = Store.getApiKey();
  if (!apiKey) throw new Error("Anthropic API key is not set. Please configure it in settings.");

  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "anthropic-dangerous-direct-browser-access": "true",
    },
    body: JSON.stringify({ model: "claude-3-5-haiku-20241022", max_tokens: maxTokens, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) {
    const err = await r.text();
    throw new Error(`API error ${r.status}: ${err}`);
  }
  const d = await r.json();
  const text = d.content?.map(i => i.text || "").join("") || "{}";
  try {
    const match = text.match(/\{[\s\S]*\}/);
    if (match) return JSON.parse(match[0]);
    return JSON.parse(text);
  } catch (e) {
    console.error("Failed to parse JSON from Claude:", text);
    throw e;
  }
}

// ─── Rule-Based Duration Estimator (works offline, no API needed) ─────────────
function estimateDurationLocally(taskName, priority) {
  const name = taskName.toLowerCase().trim();

  // Keyword-based rules — matches common study/work task patterns
  const rules = [
    // Reading tasks
    { patterns: [/read\s*(a\s+)?chapter/i, /read\s+unit/i, /textbook\s+read/i], min: 25, max: 45, base: 35, reason: "Reading a textbook chapter typically takes focused concentration" },
    { patterns: [/read\s*(a\s+)?(paper|article|journal)/i, /research\s+paper/i], min: 30, max: 60, base: 45, reason: "Academic papers require careful reading and comprehension" },
    { patterns: [/read/i, /reading/i], min: 15, max: 40, base: 25, reason: "General reading task — depends on length and complexity" },

    // Writing tasks
    { patterns: [/write\s*(an?\s+)?essay/i, /essay\s+writ/i], min: 45, max: 90, base: 60, reason: "Essay writing needs planning, drafting, and revision time" },
    { patterns: [/write\s*(a\s+)?report/i, /lab\s+report/i], min: 40, max: 75, base: 50, reason: "Reports require structured writing with data and analysis" },
    { patterns: [/write/i, /writing/i, /draft/i, /compose/i], min: 30, max: 60, base: 40, reason: "Writing tasks need focused creative effort" },

    // Problem solving
    { patterns: [/solve\s+problem/i, /problem\s+set/i, /homework\s+problem/i, /math\s+problem/i], min: 30, max: 60, base: 45, reason: "Problem sets require methodical solving and checking" },
    { patterns: [/practice\s+problem/i, /practice\s+question/i, /practice\s+exercise/i], min: 25, max: 50, base: 35, reason: "Practice problems build skills through repetition" },
    { patterns: [/exercise/i, /worksheet/i], min: 20, max: 45, base: 30, reason: "Exercises typically involve structured practice" },

    // Review and study
    { patterns: [/review\s+note/i, /revise\s+note/i, /go\s+over\s+note/i], min: 15, max: 30, base: 20, reason: "Reviewing notes is lighter but needs focused attention" },
    { patterns: [/review/i, /revise/i, /revision/i], min: 20, max: 40, base: 30, reason: "Revision involves actively recalling and reinforcing material" },
    { patterns: [/study\s+for\s+(exam|test|quiz|midterm|final)/i, /exam\s+prep/i, /test\s+prep/i], min: 45, max: 90, base: 60, reason: "Exam preparation needs thorough and sustained focus" },
    { patterns: [/study/i, /learn/i], min: 25, max: 50, base: 35, reason: "Studying requires active engagement with material" },
    { patterns: [/memorize/i, /flashcard/i, /memoris/i], min: 20, max: 40, base: 25, reason: "Memorization works best in shorter focused bursts" },

    // Research
    { patterns: [/research/i, /gather\s+(info|data|source)/i, /find\s+source/i, /literature/i], min: 30, max: 60, base: 45, reason: "Research tasks involve searching, reading, and organizing sources" },

    // Coding / technical
    { patterns: [/cod(e|ing)/i, /program/i, /debug/i, /implement/i], min: 30, max: 75, base: 45, reason: "Coding tasks vary widely but need deep focus" },
    { patterns: [/project/i, /assignment/i], min: 35, max: 70, base: 50, reason: "Projects and assignments are typically multi-step" },

    // Presentations
    { patterns: [/presentation/i, /slide/i, /prepare\s+talk/i, /ppt/i], min: 30, max: 60, base: 40, reason: "Preparing a presentation involves content creation and design" },

    // Quick tasks
    { patterns: [/email/i, /submit/i, /upload/i, /register/i, /sign\s*up/i], min: 10, max: 20, base: 15, reason: "Quick administrative tasks typically take minimal time" },
    { patterns: [/watch\s*(a\s+)?video/i, /watch\s+lecture/i, /video\s+lecture/i], min: 20, max: 50, base: 30, reason: "Video lectures typically run 20-50 minutes" },
    { patterns: [/quiz/i, /test/i], min: 20, max: 40, base: 30, reason: "Quizzes require preparation and focused answering" },
    { patterns: [/summary/i, /summarize/i, /outline/i], min: 20, max: 40, base: 25, reason: "Summarizing requires reading comprehension and concise writing" },
    { patterns: [/discussion/i, /forum\s+post/i], min: 15, max: 30, base: 20, reason: "Discussion posts need thoughtful but brief responses" },
  ];

  // Find the best matching rule
  for (const rule of rules) {
    for (const pattern of rule.patterns) {
      if (pattern.test(name)) {
        // Adjust based on priority
        let adjusted = rule.base;
        if (priority === "high") adjusted = Math.round(rule.base * 1.2);
        if (priority === "low") adjusted = Math.round(rule.base * 0.8);
        adjusted = Math.max(10, Math.min(120, adjusted));

        const lo = Math.max(10, priority === "high" ? rule.min + 5 : rule.min);
        const hi = Math.min(120, priority === "high" ? rule.max + 10 : rule.max);

        return {
          suggestedMinutes: adjusted,
          reasoning: rule.reason,
          range: `${lo}–${hi} min`,
        };
      }
    }
  }

  // No keyword matched — use a sensible default based on priority
  const defaults = { high: { base: 45, lo: 30, hi: 60 }, medium: { base: 30, lo: 20, hi: 45 }, low: { base: 20, lo: 10, hi: 30 } };
  const d = defaults[priority] || defaults.medium;
  return {
    suggestedMinutes: d.base,
    reasoning: `Estimated based on "${taskName}" with ${priority} priority — adjust if needed.`,
    range: `${d.lo}–${d.hi} min`,
  };
}

async function suggestDuration(taskName, priority, existingTasks) {
  const prompt = `You are ZenTime AI, a study time estimator. A student wants to know how long to allocate for a specific task.

Task: "${taskName}"
Priority: ${priority}
Other tasks in their session: ${existingTasks.filter(t => t.name.trim()).map(t => t.name).join(", ") || "none"}

INSTRUCTIONS:
1. Analyze the task name carefully — consider what kind of activity it is (reading, writing, problem-solving, reviewing, coding, etc.)
2. Estimate a realistic FOCUSED study duration in minutes
3. Consider these typical ranges:
   - Reading a chapter: 25–45 min
   - Solving problem sets: 30–60 min
   - Writing essays: 45–90 min
   - Reviewing notes: 15–30 min
   - Practice problems: 25–50 min
   - Research: 30–60 min
   - Coding/projects: 30–75 min
   - Quick tasks (emails, submissions): 10–20 min
4. If the task name is vague, give your best estimate with a note about uncertainty
5. Keep suggestedMinutes between 10 and 120

Respond ONLY with valid JSON, no other text:
{
  "suggestedMinutes": <integer between 10 and 120>,
  "reasoning": "<one clear sentence explaining your estimate based on the specific task>",
  "range": "<e.g. 25–40 min>"
}`;
  return callClaude(prompt, 300);
}

async function getEmergencyReschedule(skippedTask, remainingWindows, remainingTasks, mood, energy) {
  const totalFree = remainingWindows.reduce((s, w) => s + (toMin(w.end) - toMin(w.start)), 0);
  const prompt = `You are ZenTime's emergency reschedule assistant. The student had an emergency and needs to adapt their plan.

Skipped task: "${skippedTask}"
Remaining free time windows: ${remainingWindows.map(w => `${w.start}–${w.end}`).join(", ")} (total ${fmtMin(totalFree)})
Remaining tasks still to do: ${remainingTasks.map(t => `${t.name} (${t.duration}min, ${t.priority})`).join(", ") || "none"}
Current mood: ${mood}/5, Energy: ${energy}

Give a short, empathetic, practical rescheduling recommendation.

Respond ONLY in JSON:
{
  "message": "<1-2 warm sentences acknowledging the emergency>",
  "recommendation": "<specific advice on what to prioritise in remaining time>",
  "canReschedule": <true/false — whether skipped task can fit in remaining windows>,
  "rescheduleNote": "<if canReschedule is true, suggest when; if false, suggest deferring to tomorrow>"
}`;
  return callClaude(prompt, 400);
}

async function getPersonalisedInsight({ tasks, mood, energy, chronotype, sessions, analytics, windows }) {
  const ct = CHRONOTYPES[chronotype];
  const moodLabel = MOODS.find(m => m.value === mood)?.label || "Neutral";
  const totalTime = windows.reduce((s, w) => s + (toMin(w.end) - toMin(w.start)), 0);
  const prompt = `You are ZenTime AI, a deeply empathetic study coach.

Today's state:
- Mood: ${moodLabel} (${mood}/5), Energy: ${energy}
- Chronotype: ${ct.label} — peak ${ct.peakStart}:00–${ct.peakEnd}:00
- Study windows: ${windows.map(w => `${w.start}–${w.end}`).join(", ")} (total ${fmtMin(totalTime)})
- Tasks: ${tasks.map(t => `${t.name} (${t.duration}min, ${t.priority})`).join(", ")}
- Historical sessions: ${sessions.length}, Avg focus: ${analytics.avgFocus ?? "no data"}

Give short, personalised coaching. Respond ONLY in JSON:
{
  "greeting": "<warm personal opening based on mood/energy, 1 sentence>",
  "scheduleRationale": "<why tasks are ordered this way today, 2 sentences>",
  "tips": ["<chronotype tip>", "<mood+energy tip>"],
  "encouragement": "<genuine closing sentence>",
  "moodAdvice": "<one-line advice for their mood>",
  "adaptationNote": "<what changed vs default due to their state>"
}`;
  return callClaude(prompt);
}

// ─── SVG Icon System ──────────────────────────────────────────────────────────
// Clean 16×16 stroke icons, consistent 1.5px stroke, round caps — Lucide style
const Icon = ({ name, size = 16, color = "currentColor", style = {} }) => {
  const s = { width: size, height: size, display: "inline-block", flexShrink: 0, ...style };
  const p = { fill: "none", stroke: color, strokeWidth: 1.5, strokeLinecap: "round", strokeLinejoin: "round" };
  const icons = {
    // Navigation / tabs
    today: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="4" /><path {...p} d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></svg>,
    plan: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2" /><rect {...p} x="9" y="3" width="6" height="4" rx="1" /><path {...p} d="M9 12h6M9 16h4" /></svg>,
    schedule: <svg viewBox="0 0 24 24" style={s}><rect {...p} x="3" y="4" width="18" height="18" rx="2" /><path {...p} d="M16 2v4M8 2v4M3 10h18M8 14h.01M12 14h.01M16 14h.01M8 18h.01M12 18h.01" /></svg>,
    insights: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M3 3v18h18" /><path {...p} d="m7 16 4-4 4 4 4-5" /></svg>,
    // Sections
    person: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2" /><circle {...p} cx="12" cy="7" r="4" /></svg>,
    clock: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="10" /><path {...p} d="M12 6v6l4 2" /></svg>,
    mood: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="10" /><path {...p} d="M8 13s1.5 2 4 2 4-2 4-2M9 9h.01M15 9h.01" /></svg>,
    bolt: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M13 2 3 14h9l-1 8 10-12h-9l1-8z" /></svg>,
    windows: <svg viewBox="0 0 24 24" style={s}><rect {...p} x="2" y="3" width="20" height="14" rx="2" /><path {...p} d="M8 21h8M12 17v4" /></svg>,
    tasks: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M9 11l3 3L22 4" /><path {...p} d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>,
    brain: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M9.5 2A2.5 2.5 0 0 1 12 4.5v15a2.5 2.5 0 0 1-4.96-.46 2.5 2.5 0 0 1-2.96-3.08 3 3 0 0 1-.34-5.58 2.5 2.5 0 0 1 1.32-4.24 2.5 2.5 0 0 1 4.44-1.14z" /><path {...p} d="M14.5 2A2.5 2.5 0 0 0 12 4.5v15a2.5 2.5 0 0 0 4.96-.46 2.5 2.5 0 0 0 2.96-3.08 3 3 0 0 0 .34-5.58 2.5 2.5 0 0 0-1.32-4.24 2.5 2.5 0 0 0-4.44-1.14z" /></svg>,
    chart: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M3 3v18h18" /><path {...p} d="M7 16V11M11 16V8M15 16v-5M19 16V5" /></svg>,
    history: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" /><path {...p} d="M3 3v5h5M12 7v5l4 2" /></svg>,
    // Actions
    sparkles: <svg viewBox="0 0 24 24" style={s}><path {...p} d="m12 3-1.9 5.8a2 2 0 0 1-1.287 1.288L3 12l5.8 1.9a2 2 0 0 1 1.288 1.287L12 21l1.9-5.8a2 2 0 0 1 1.287-1.288L21 12l-5.8-1.9a2 2 0 0 1-1.288-1.287z" /></svg>,
    save: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z" /><path {...p} d="M17 21v-8H7v8M7 3v5h8" /></svg>,
    alert: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /><path {...p} d="M12 9v4M12 17h.01" /></svg>,
    refresh: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8" /><path {...p} d="M21 3v5h-5" /><path {...p} d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16" /><path {...p} d="M3 21v-5h5" /></svg>,
    plus: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M12 5v14M5 12h14" /></svg>,
    x: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M18 6 6 18M6 6l12 12" /></svg>,
    check: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M20 6 9 17l-5-5" /></svg>,
    arrowR: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M5 12h14M12 5l7 7-7 7" /></svg>,
    // Status / priority
    flame: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M8.5 14.5A2.5 2.5 0 0 0 11 12c0-1.38-.5-2-1-3-1.072-2.143-.224-4.054 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 1 1-14 0c0-1.153.433-2.294 1-3a2.5 2.5 0 0 0 2.5 2.5z" /></svg>,
    book: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" /><path {...p} d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" /></svg>,
    coffee: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M17 8h1a4 4 0 0 1 0 8h-1" /><path {...p} d="M3 8h14v9a4 4 0 0 1-4 4H7a4 4 0 0 1-4-4z" /><path {...p} d="M6 2v2M10 2v2M14 2v2" /></svg>,
    target: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="10" /><circle {...p} cx="12" cy="12" r="6" /><circle {...p} cx="12" cy="12" r="2" /></svg>,
    eye: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" /><circle {...p} cx="12" cy="12" r="3" /></svg>,
    // Chronotype
    sunrise: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M12 2v4M4.93 10.93l2.83 2.83M2 18h2M20 18h2M18.07 10.93l-2.83 2.83M22 22H2M16 6a4 4 0 0 0-8 0" /><path {...p} d="M5 18a7 7 0 0 1 14 0" /></svg>,
    sun: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="4" /><path {...p} d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41" /></svg>,
    moon: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z" /></svg>,
    // Misc
    tip: <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="10" /><path {...p} d="M12 16v-4M12 8h.01" /></svg>,
    adapt: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M12 2H2v10l9.29 9.29c.94.94 2.48.94 3.42 0l6.58-6.58c.94-.94.94-2.48 0-3.42L12 2z" /><path {...p} d="M7 7h.01" /></svg>,
    star: <svg viewBox="0 0 24 24" style={s}><polygon {...p} points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>,
    warning: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01" /></svg>,
    profile: <svg viewBox="0 0 24 24" style={s}><path {...p} d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>,
  };
  return icons[name] || <svg viewBox="0 0 24 24" style={s}><circle {...p} cx="12" cy="12" r="4" /></svg>;
};

// ─── Style constants ──────────────────────────────────────────────────────────
const F = "'DM Sans', 'Segoe UI', sans-serif";
const FS = "'DM Serif Display', 'Palatino Linotype', serif";
const css = {
  card: { background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.09)", borderRadius: 16, padding: "18px 20px" },
  input: { background: "rgba(255,255,255,0.07)", border: "1px solid rgba(255,255,255,0.13)", borderRadius: 10, padding: "9px 13px", color: "#ececf8", fontSize: 14, outline: "none", width: "100%", boxSizing: "border-box", fontFamily: F },
  label: { fontSize: 11, color: "#7878a0", marginBottom: 5, letterSpacing: "0.06em", textTransform: "uppercase", fontFamily: F },
  secTitle: { fontSize: 13, fontWeight: 600, color: "#a78bfa", marginBottom: 14, display: "flex", alignItems: "center", gap: 8, fontFamily: F },
};

const Card = ({ children, style = {} }) => <div style={{ ...css.card, ...style }}>{children}</div>;
const SecTitle = ({ icon, children }) => (
  <div style={css.secTitle}>
    <Icon name={icon} size={14} color="#a78bfa" />
    {children}
  </div>
);

const Btn = ({ onClick, children, variant = "primary", style = {}, iconName = null }) => {
  const base = { border: "none", borderRadius: 13, padding: "13px 0", fontWeight: 600, fontSize: 14, cursor: "pointer", fontFamily: F, width: "100%", transition: "all 0.15s", display: "flex", alignItems: "center", justifyContent: "center", gap: 8 };
  const variants = {
    primary: { background: "linear-gradient(90deg,#7c3aed,#4f46e5)", color: "#fff", boxShadow: "0 4px 20px rgba(124,58,237,0.3)" },
    success: { background: "linear-gradient(90deg,#059669,#0d9488)", color: "#fff", boxShadow: "0 4px 16px rgba(5,150,105,0.25)" },
    ghost: { background: "transparent", border: "1px solid rgba(139,92,246,0.3)", color: "#a78bfa" },
    danger: { background: "rgba(248,113,113,0.12)", border: "1px solid rgba(248,113,113,0.3)", color: "#f87171" },
    warning: { background: "rgba(251,191,36,0.12)", border: "1px solid rgba(251,191,36,0.3)", color: "#fbbf24" },
  };
  const v = variants[variant];
  return (
    <button onClick={onClick} style={{ ...base, ...v, ...style }}>
      {iconName && <Icon name={iconName} size={16} color={v.color || "#fff"} />}
      {children}
    </button>
  );
};

// ─── Main App ─────────────────────────────────────────────────────────────────
export default function ZenTimeV3() {
  const [step, setStep] = useState("onboard");
  const [profile, setProfile] = useState(Store.getProfile() || { chronotype: null, name: "" });
  const [mood, setMood] = useState(3);
  const [energy, setEnergy] = useState("medium");

  // Multiple study windows
  const [windows, setWindows] = useState([
    { id: "w1", start: "09:00", end: "11:00" },
  ]);

  // Tasks with optional AI duration suggestion
  const [tasks, setTasks] = useState([{ id: uid(), name: "", duration: 30, priority: "high", durationLocked: false }]);
  const [suggestingFor, setSuggestingFor] = useState(null); // taskId being suggested
  const [suggestion, setSuggestion] = useState({});   // {taskId: {suggestedMinutes, reasoning, range}}

  const [schedule, setSchedule] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [feedback, setFeedback] = useState({});
  const [sessions, setSessions] = useState(Store.getSessions());
  const [analytics, setAnalytics] = useState(analyze(Store.getSessions()));
  const [insight, setInsight] = useState(null);
  const [loadingAI, setLoadingAI] = useState(false);
  const [errors, setErrors] = useState({});
  const [savedCount, setSavedCount] = useState(0);

  // Reschedule modal state
  const [rescheduleModal, setRescheduleModal] = useState(null); // {blockId, blockName, taskId}
  const [rescheduleResult, setRescheduleResult] = useState(null);
  const [loadingReschedule, setLoadingReschedule] = useState(false);

  useEffect(() => {
    const p = Store.getProfile();
    if (p?.chronotype) { setProfile(p); setStep("mood"); }

    // Load from Supabase in background and merge with localStorage
    if (supabase) {
      (async () => {
        try {
          // Sync profile
          const sbProfile = await loadProfileFromSupabase();
          if (sbProfile?.chronotype) {
            const localProfile = Store.getProfile();
            if (!localProfile?.chronotype) {
              // Supabase has data but localStorage doesn't — restore
              localStorage.setItem('zt_profile', JSON.stringify(sbProfile));
              setProfile(sbProfile);
              setStep("mood");
            }
          }

          // Sync sessions
          const sbSessions = await loadSessionsFromSupabase();
          if (sbSessions && sbSessions.length > 0) {
            const localSessions = Store.getSessions();
            // Use whichever has more data (simple merge strategy)
            if (sbSessions.length > localSessions.length) {
              localStorage.setItem('zt_sessions', JSON.stringify(sbSessions));
              setSessions(sbSessions);
              setAnalytics(analyze(sbSessions));
            } else if (localSessions.length > sbSessions.length) {
              // Push local data to Supabase
              syncSessionsToSupabase(localSessions);
            }
          }
        } catch (e) {
          console.warn('Supabase initial sync failed:', e.message);
        }
      })();
    }
  }, []);

  const todGreeting = (() => {
    const h = new Date().getHours();
    return h < 6 ? "Still up?" : h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
  })();

  // ── Windows helpers ──
  const addWindow = () => setWindows(w => [...w, { id: uid(), start: "13:00", end: "15:00" }]);
  const removeWindow = (id) => setWindows(w => w.filter(x => x.id !== id));
  const updateWindow = (id, field, val) => setWindows(w => w.map(x => x.id === id ? { ...x, [field]: val } : x));
  const totalStudyMin = windows.reduce((s, w) => {
    try { return s + Math.max(0, toMin(w.end) - toMin(w.start)); } catch { return s; }
  }, 0);

  // ── Task helpers ──
  const addTask = () => setTasks(t => [...t, { id: uid(), name: "", duration: 30, priority: "medium", durationLocked: false }]);
  const removeTask = (id) => setTasks(t => t.filter(x => x.id !== id));
  const updateTask = (id, field, val) => setTasks(t => t.map(x => x.id === id ? { ...x, [field]: val } : x));

  const askAIDuration = async (taskId) => {
    const task = tasks.find(t => t.id === taskId);
    if (!task?.name?.trim()) return;
    setSuggestingFor(taskId);
    setSuggestion(s => { const n = { ...s }; delete n[taskId]; return n; });

    let result = null;

    // Try Claude API first (if API key is configured)
    const apiKey = Store.getApiKey();
    if (apiKey) {
      try {
        const res = await suggestDuration(task.name, task.priority, tasks);
        const minutes = Math.max(10, Math.min(120, Math.round(Number(res.suggestedMinutes))));
        if (minutes && minutes >= 10) {
          result = {
            suggestedMinutes: minutes,
            reasoning: res.reasoning || "Based on AI analysis of your task.",
            range: res.range || `${Math.max(10, minutes - 10)}–${Math.min(120, minutes + 10)} min`,
          };
        }
      } catch (e) {
        console.warn("Claude API failed, using local estimation:", e.message);
      }
    }

    // Fallback: Rule-based local estimation (reads the task name)
    if (!result) {
      const local = estimateDurationLocally(task.name, task.priority);
      result = { ...local, isFallback: !apiKey };
    }

    setSuggestion(s => ({ ...s, [taskId]: result }));
    setSuggestingFor(null);
  };

  const acceptSuggestion = (taskId) => {
    const s = suggestion[taskId];
    if (!s) return;
    updateTask(taskId, "duration", s.suggestedMinutes);
    updateTask(taskId, "durationLocked", true);
    setSuggestion(prev => { const n = { ...prev }; delete n[taskId]; return n; });
  };

  // ── Generate schedule ──
  const generate = async () => {
    const errs = {};
    tasks.forEach(t => {
      if (!t.name.trim()) errs[`name_${t.id}`] = "Required";
      if (!t.duration || t.duration < 5) errs[`dur_${t.id}`] = "Min 5 min";
    });
    windows.forEach((w, i) => {
      if (toMin(w.end) <= toMin(w.start)) errs[`win_${w.id}`] = `Window ${i + 1}: end must be after start`;
    });
    if (Object.keys(errs).length) { setErrors(errs); return; }
    setErrors({});

    const valid = tasks.filter(t => t.name.trim() && t.duration >= 5);
    const { blocks, warnings: w } = buildMultiWindowSchedule(valid, windows, mood, energy, profile.chronotype, analytics.peakHour);
    setSchedule(blocks); setWarnings(w); setFeedback({}); setRescheduleResult(null);
    setStep("schedule");

    setLoadingAI(true);
    try {
      const ins = await getPersonalisedInsight({ tasks: valid, mood, energy, chronotype: profile.chronotype, sessions, analytics, windows });
      setInsight(ins);
    } catch {
      setInsight({ greeting: "Let's make the most of today!", scheduleRationale: "Tasks ordered by your priority and energy level.", tips: ["Take short breaks between sessions.", "High-priority tasks are at your peak window."], encouragement: "You've got this!", moodAdvice: "Stay hydrated.", adaptationNote: "Schedule adapted to your current state." });
    }
    setLoadingAI(false);
  };

  // ── Emergency reschedule ──
  const triggerReschedule = async (block) => {
    setRescheduleModal({ blockId: block.id, blockName: block.name, taskId: block.taskId });
    setLoadingReschedule(true);
    setRescheduleResult(null);

    // Remaining task blocks after this one
    const blockIdx = schedule.findIndex(b => b.id === block.id);
    const remainingBlocks = schedule.slice(blockIdx + 1).filter(b => b.type === "task");

    // Figure out remaining windows (from skipped block's window onward)
    const winIdx = block.windowIdx;
    const remainingWins = windows.filter((_, i) => i >= winIdx);

    try {
      const res = await getEmergencyReschedule(block.name, remainingWins, remainingBlocks, mood, energy);
      setRescheduleResult(res);
    } catch {
      setRescheduleResult({ message: "No worries — emergencies happen!", recommendation: "Focus on your highest priority task when you're back.", canReschedule: false, rescheduleNote: "Try to defer this task to your next available session." });
    }
    setLoadingReschedule(false);
  };

  const confirmSkip = () => {
    if (!rescheduleModal) return;
    const newBlocks = rescheduleFromBlock(schedule, rescheduleModal.blockId, windows, mood, energy, profile.chronotype, analytics.peakHour);
    setSchedule(newBlocks);
    setRescheduleModal(null);
    setRescheduleResult(null);
  };

  // ── Feedback ──
  const saveFeedback = () => {
    const entries = [];
    schedule?.forEach(b => {
      if (b.type !== "task") return;
      const fb = feedback[b.id];
      if (!fb?.status) return;
      entries.push({ task: b.name, startTime: b.start, endTime: b.end, status: fb.status, focus: fb.focus || null, distraction: fb.distraction || "no", mood, energy, chronotype: profile.chronotype, date: new Date().toISOString() });
    });
    const updated = [...sessions, ...entries];
    Store.saveSessions(updated); setSessions(updated); setAnalytics(analyze(updated));
    setSavedCount(c => c + entries.length); setStep("summary");
  };

  const taskBlocks = schedule?.filter(b => b.type === "task") || [];
  const fbFilled = taskBlocks.filter(b => feedback[b.id]?.status).length;
  const progress = taskBlocks.length ? Math.round((fbFilled / taskBlocks.length) * 100) : 0;
  const ct = profile.chronotype ? CHRONOTYPES[profile.chronotype] : null;

  const bgGrad = (() => {
    const h = new Date().getHours();
    if (h < 6) return "linear-gradient(135deg,#080808 0%,#0f0f1a 100%)";
    if (h < 12) return "linear-gradient(135deg,#0f1729 0%,#1a1f3a 50%,#0d1a2e 100%)";
    if (h < 18) return "linear-gradient(135deg,#130f29 0%,#1f1a3a 50%,#0f1a2e 100%)";
    return "linear-gradient(135deg,#1a0f1f 0%,#2a1f3a 50%,#1a0f2e 100%)";
  })();

  return (
    <div style={{ minHeight: "100vh", background: bgGrad, fontFamily: FS, color: "#ececf8" }}>

      {/* Ambient orbs */}
      <div style={{ position: "fixed", inset: 0, overflow: "hidden", pointerEvents: "none", zIndex: 0 }}>
        <div style={{ position: "absolute", top: "-10%", left: "-5%", width: 400, height: 400, borderRadius: "50%", background: "radial-gradient(circle,rgba(139,92,246,0.11) 0%,transparent 70%)" }} />
        <div style={{ position: "absolute", bottom: "-5%", right: "-5%", width: 350, height: 350, borderRadius: "50%", background: "radial-gradient(circle,rgba(59,130,246,0.09) 0%,transparent 70%)" }} />
        <div style={{ position: "absolute", top: "40%", right: "8%", width: 250, height: 250, borderRadius: "50%", background: "radial-gradient(circle,rgba(251,191,36,0.06) 0%,transparent 70%)" }} />
      </div>

      {/* Emergency reschedule modal */}
      {rescheduleModal && (
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.7)", zIndex: 100, display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
          <div style={{ background: "#1a1a2e", border: "1px solid rgba(248,113,113,0.3)", borderRadius: 20, padding: 24, maxWidth: 440, width: "100%", boxShadow: "0 20px 60px rgba(0,0,0,0.6)" }}>
            <div style={{ marginBottom: 6, display: "flex", alignItems: "center", gap: 10 }}><Icon name="alert" size={20} color="#f87171" /><span style={{ fontSize: 18, fontFamily: F, fontWeight: 600, color: "#f87171" }}>Emergency Reschedule</span></div>
            <div style={{ fontSize: 13, color: "#8080b0", marginBottom: 16, fontFamily: F }}>Skipping: <b style={{ color: "#e8e8f8" }}>{rescheduleModal.blockName}</b></div>

            {loadingReschedule && (
              <div style={{ padding: "20px 0", textAlign: "center", color: "#a78bfa", fontFamily: F, fontSize: 13 }}>
                ◉ Replanning your session…
              </div>
            )}

            {rescheduleResult && !loadingReschedule && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 18 }}>
                <div style={{ fontSize: 14, color: "#ddd8f8", lineHeight: 1.7, fontStyle: "italic" }}>"{rescheduleResult.message}"</div>
                <div style={{ background: "rgba(251,191,36,0.09)", border: "1px solid rgba(251,191,36,0.25)", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "#fcd34d", fontFamily: F, lineHeight: 1.6 }}>
                  ≡ {rescheduleResult.recommendation}
                </div>
                <div style={{ background: rescheduleResult.canReschedule ? "rgba(52,211,153,0.09)" : "rgba(248,113,113,0.09)", border: `1px solid ${rescheduleResult.canReschedule ? "rgba(52,211,153,0.25)" : "rgba(248,113,113,0.25)"}`, borderRadius: 10, padding: "10px 14px", fontSize: 13, color: rescheduleResult.canReschedule ? "#6ee7b7" : "#fca5a5", fontFamily: F, lineHeight: 1.6 }}>

                </div>
              </div>
            )}

            <div style={{ display: "flex", gap: 10 }}>
              <Btn variant="ghost" onClick={() => { setRescheduleModal(null); setRescheduleResult(null); }} style={{ flex: 1 }}>Cancel</Btn>
              {rescheduleResult && <Btn variant="danger" onClick={confirmSkip} style={{ flex: 1 }}>Skip & replan →</Btn>}
            </div>
          </div>
        </div>
      )}

      <div style={{ position: "relative", zIndex: 1, maxWidth: 740, margin: "0 auto", padding: "0 18px 60px" }}>

        {/* Header */}
        <div style={{ padding: "22px 0 18px", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
            <span style={{ fontSize: 26 }}>◈</span>
            <div>
              <div style={{ fontSize: 21, fontWeight: 400, letterSpacing: "-0.3px", color: "#e8e8f8" }}>ZenTime</div>
              <div style={{ fontSize: 10, color: "#4c4c70", letterSpacing: "0.12em", textTransform: "uppercase", fontFamily: F }}>Smart Study Planner</div>
            </div>
          </div>
          {ct && <div style={{ display: "flex", alignItems: "center", gap: 7, background: "rgba(139,92,246,0.1)", border: "1px solid rgba(139,92,246,0.22)", borderRadius: 100, padding: "5px 13px" }}>
            <Icon name={ct.icon} size={14} color="#a78bfa" />
            <span style={{ fontSize: 11, color: "#a78bfa", fontFamily: F, display: "flex", alignItems: "center", gap: 8 }}>{ct.label}</span>
          </div>}
        </div>

        {/* Tab bar */}
        {step !== "onboard" && (
          <div style={{ display: "flex", gap: 2, marginBottom: 22, background: "rgba(255,255,255,0.04)", borderRadius: 12, padding: 4 }}>
            {[["mood", "today", "Today"], ["plan", "plan", "Plan"], ["schedule", "schedule", "Schedule"], ["summary", "insights", "Insights"]].map(([s, ic, l]) => (
              <button key={s} onClick={() => setStep(s)} style={{ flex: 1, padding: "8px 0", border: "none", borderRadius: 9, background: step === s ? "rgba(139,92,246,0.22)" : "transparent", color: step === s ? "#c4b5fd" : "#5a5a80", fontSize: 11, fontWeight: step === s ? 600 : 400, cursor: "pointer", transition: "all 0.2s", fontFamily: F, display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}>
                <Icon name={ic} size={13} color={step === s ? "#c4b5fd" : "#5a5a80"} />{l}
              </button>
            ))}
          </div>
        )}

        {/* ══════════════ ONBOARDING ══════════════ */}
        {step === "onboard" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 18, paddingTop: 20 }}>
            <div style={{ textAlign: "center", padding: "28px 0 8px" }}>
              <div style={{ marginBottom: 14, display: "flex", justifyContent: "center" }}><Icon name="brain" size={48} color="#a78bfa" /></div>
              <div style={{ fontSize: 26, fontWeight: 400, color: "#e8e8f8", marginBottom: 6 }}>Let's learn about you</div>
              <div style={{ fontSize: 13, color: "#5a5a80", fontFamily: F, lineHeight: 1.7 }}>ZenTime adapts every schedule to your natural rhythm.<br />Takes 30 seconds, once.</div>
            </div>
            <Card>
              <SecTitle icon="person">What should we call you?</SecTitle>
              <input placeholder="Your first name…" value={profile.name} onChange={e => setProfile(p => ({ ...p, name: e.target.value }))} style={css.input} />
              {errors.name && <div style={{ color: "#f87171", fontSize: 12, marginTop: 4, fontFamily: F }}>{errors.name}</div>}
            </Card>
            <Card>
              <SecTitle icon="clock">Your natural rhythm?</SecTitle>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {Object.entries(CHRONOTYPES).map(([key, c]) => (
                  <button key={key} onClick={() => setProfile(p => ({ ...p, chronotype: key }))} style={{ display: "flex", alignItems: "center", gap: 14, padding: "13px 16px", borderRadius: 12, cursor: "pointer", border: profile.chronotype === key ? "1.5px solid rgba(139,92,246,0.55)" : "1px solid rgba(255,255,255,0.08)", background: profile.chronotype === key ? "rgba(139,92,246,0.12)" : "rgba(255,255,255,0.02)", transition: "all 0.18s", textAlign: "left" }}>
                    <Icon name={c.icon} size={22} color={profile.chronotype === key ? "#a78bfa" : "#5a5a80"} />
                    <div>
                      <div style={{ fontSize: 14, color: "#e8e8f8", fontFamily: F }}>{c.label}</div>
                      <div style={{ fontSize: 12, color: "#5a5a80", marginTop: 2, fontFamily: F }}>{c.desc} · Peak {formatAMPM(`${c.peakStart}:00`)}–{formatAMPM(`${c.peakEnd}:00`)}</div>
                    </div>
                    {profile.chronotype === key && <Icon name="check" size={16} color="#a78bfa" style={{ marginLeft: "auto" }} />}
                  </button>
                ))}
              </div>
              {errors.chronotype && <div style={{ color: "#f87171", fontSize: 12, marginTop: 6, fontFamily: F }}>{errors.chronotype}</div>}
            </Card>
            <Btn onClick={() => {
              const errs = {};
              if (!profile.chronotype) errs.chronotype = "Pick your type";
              if (!profile.name.trim()) errs.name = "Enter your name";
              if (Object.keys(errs).length) { setErrors(errs); return; }
              Store.saveProfile(profile); setErrors({}); setStep("mood");
            }} iconName="arrowR">Set up ZenTime</Btn>
          </div>
        )}

        {/* ══════════════ MOOD CHECK-IN ══════════════ */}
        {step === "mood" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div style={{ paddingTop: 6, paddingBottom: 2 }}>
              <div style={{ fontSize: 20, color: "#e8e8f8", marginBottom: 3 }}>{todGreeting}{profile.name ? `, ${profile.name}` : ""}</div>
              <div style={{ fontSize: 13, color: "#5a5a80", fontFamily: F }}>How are you feeling right now? This shapes your entire schedule.</div>
            </div>
            <Card>
              <SecTitle icon="mood">Mood today</SecTitle>
              <div style={{ display: "flex", gap: 6 }}>
                {MOODS.map(m => (
                  <button key={m.value} onClick={() => setMood(m.value)} style={{ flex: 1, padding: "13px 4px", borderRadius: 11, cursor: "pointer", border: mood === m.value ? "1.5px solid rgba(139,92,246,0.55)" : "1px solid rgba(255,255,255,0.07)", background: mood === m.value ? "rgba(139,92,246,0.13)" : "rgba(255,255,255,0.02)", display: "flex", flexDirection: "column", alignItems: "center", gap: 5, transition: "all 0.18s" }}>
                    <MoodBars value={m.value} size={18} active={mood === m.value} />
                    <span style={{ fontSize: 10, color: mood === m.value ? "#c4b5fd" : "#4a4a70", fontFamily: F, letterSpacing: "0.03em" }}>{m.label}</span>
                  </button>
                ))}
              </div>
            </Card>
            <Card>
              <SecTitle icon="bolt">Energy level</SecTitle>
              <div style={{ display: "flex", gap: 8 }}>
                {ENERGIES.map(e => (
                  <button key={e.value} onClick={() => setEnergy(e.value)} style={{ flex: 1, padding: "15px 6px", borderRadius: 11, cursor: "pointer", border: energy === e.value ? "1.5px solid rgba(251,191,36,0.55)" : "1px solid rgba(255,255,255,0.07)", background: energy === e.value ? "rgba(251,191,36,0.11)" : "rgba(255,255,255,0.02)", display: "flex", flexDirection: "column", alignItems: "center", gap: 7, transition: "all 0.18s" }}>
                    <EnergyDots value={e.value} size={24} active={energy === e.value} />
                    <span style={{ fontSize: 12, color: energy === e.value ? "#fbbf24" : "#4a4a70", fontFamily: F }}>{e.label}</span>
                  </button>
                ))}
              </div>
            </Card>
            {ct && <div style={{ background: "rgba(139,92,246,0.07)", border: "1px solid rgba(139,92,246,0.18)", borderRadius: 12, padding: "11px 15px", display: "flex", gap: 9, alignItems: "center" }}>
              <Icon name={ct.icon} size={18} color="#a78bfa" />
              <div style={{ fontFamily: F }}>
                <div style={{ fontSize: 13, color: "#c4b5fd" }}>Your peak window: {ct.peakStart}:00–{ct.peakEnd}:00</div>
                <div style={{ fontSize: 12, color: "#4a4a70", marginTop: 1 }}>High-priority tasks placed here automatically.</div>
              </div>
            </div>}
            {mood <= 2 && <div style={{ background: "rgba(248,113,113,0.07)", border: "1px solid rgba(248,113,113,0.18)", borderRadius: 11, padding: "11px 15px", fontFamily: F, fontSize: 13, color: "#fca5a5" }} style={{ display: "flex", gap: 8, alignItems: "center" }}><Icon name="tip" size={14} color="#fca5a5" />Low mood — ZenTime will start with lighter tasks to ease you in.</div>}
            {mood >= 4 && energy === "high" && <div style={{ background: "rgba(52,211,153,0.07)", border: "1px solid rgba(52,211,153,0.18)", borderRadius: 11, padding: "11px 15px", fontFamily: F, fontSize: 13, color: "#6ee7b7" }} style={{ display: "flex", gap: 8, alignItems: "center" }}><Icon name="flame" size={14} color="#6ee7b7" />Peak state! High-priority tasks will be front-loaded.</div>}
            <Btn onClick={() => setStep("plan")} iconName="arrowR">Continue to planning</Btn>
          </div>
        )}

        {/* ══════════════ PLAN ══════════════ */}
        {step === "plan" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>

            {/* Context pills */}
            <div style={{ display: "flex", gap: 7, flexWrap: "wrap" }}>
              <div style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 100, padding: "4px 12px", fontSize: 12, color: "#7070a0", fontFamily: F, display: "flex", gap: 6, alignItems: "center" }}>
                <MoodBars value={mood} size={12} />
                <span>{MOODS.find(m => m.value === mood)?.label}</span>
              </div>
              <div style={{ background: "rgba(255,255,255,0.04)", border: "1px solid rgba(255,255,255,0.08)", borderRadius: 100, padding: "4px 12px", fontSize: 12, color: "#7070a0", fontFamily: F, display: "flex", gap: 6, alignItems: "center" }}>
                <EnergyDots value={energy} size={12} />
                <span>{energy} energy</span>
              </div>
              {ct && <div style={{ background: "rgba(139,92,246,0.1)", border: "1px solid rgba(139,92,246,0.22)", borderRadius: 100, padding: "4px 12px", fontSize: 12, color: "#a78bfa", fontFamily: F, display: "flex", gap: 6, alignItems: "center" }}>
                <Icon name={ct.icon} size={12} color="#a78bfa" />
                <span>Peak {formatAMPM(`${ct.peakStart}:00`)}–{formatAMPM(`${ct.peakEnd}:00`)}</span>
              </div>}
            </div>

            {/* ── Study Windows ── */}
            <Card>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
                <div style={css.secTitle}><span>⏰</span>Study windows <span style={{ fontSize: 11, color: "#5a5a80", fontWeight: 400, marginLeft: 4 }}>— total {fmtMin(totalStudyMin)}</span></div>
                <button onClick={addWindow} style={{ background: "rgba(139,92,246,0.1)", border: "1px solid rgba(139,92,246,0.25)", borderRadius: 8, padding: "5px 12px", color: "#a78bfa", fontSize: 12, cursor: "pointer", fontFamily: F, display: "flex", alignItems: "center", gap: 5 }}><Icon name="plus" size={12} color="#a78bfa" />Add window</button>
              </div>

              {windows.map((win, i) => (
                <div key={win.id} style={{ display: "flex", gap: 10, alignItems: "flex-end", marginBottom: 10, padding: "12px 14px", background: "rgba(255,255,255,0.03)", borderRadius: 11, border: "1px solid rgba(255,255,255,0.07)" }}>
                  <div style={{ width: 26, height: 26, borderRadius: "50%", background: "rgba(139,92,246,0.18)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, color: "#a78bfa", fontFamily: F, fontWeight: 600, flexShrink: 0, marginBottom: 2 }}>{i + 1}</div>
                  <div style={{ flex: 1 }}>
                    <div style={{ ...css.label }}>Start</div>
                    <input type="time" value={win.start} onChange={e => updateWindow(win.id, "start", e.target.value)} style={css.input} />
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ ...css.label }}>End</div>
                    <input type="time" value={win.end} onChange={e => updateWindow(win.id, "end", e.target.value)} style={css.input} />
                  </div>
                  <div style={{ width: 60, textAlign: "center", paddingBottom: 2 }}>
                    <div style={{ fontSize: 11, color: "#a78bfa", fontFamily: F, fontWeight: 600 }}>
                      {(() => { try { const m = Math.max(0, toMin(win.end) - toMin(win.start)); return fmtMin(m); } catch { return "—"; } })()}
                    </div>
                  </div>
                  {windows.length > 1 && (
                    <button onClick={() => removeWindow(win.id)} style={{ background: "rgba(248,113,113,0.08)", border: "1px solid rgba(248,113,113,0.2)", borderRadius: 8, padding: "7px 8px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 1 }}><Icon name="x" size={14} color="#f87171" /></button>
                  )}
                  {errors[`win_${win.id}`] && <div style={{ color: "#f87171", fontSize: 11, fontFamily: F, position: "absolute" }}>{errors[`win_${win.id}`]}</div>}
                </div>
              ))}

              {/* Windows timeline preview */}
              {windows.length > 1 && (
                <div style={{ marginTop: 8, padding: "10px 12px", background: "rgba(255,255,255,0.02)", borderRadius: 9, fontFamily: F, fontSize: 12, color: "#5a5a80" }}>
                  {windows.sort((a, b) => toMin(a.start) - toMin(b.start)).map((w, i) => `W${i + 1}: ${formatAMPM(w.start)}–${formatAMPM(w.end)}`).join("  ·  ")}
                </div>
              )}
            </Card>

            {/* ── Tasks ── */}
            <Card>
              <SecTitle icon="tasks">Tasks</SecTitle>
              {tasks.map((task) => (
                <div key={task.id} style={{ padding: "13px 14px", marginBottom: 10, borderRadius: 12, background: "rgba(255,255,255,0.025)", border: `1px solid ${PRIORITY_META[task.priority].border}` }}>
                  <div style={{ display: "flex", gap: 9, flexWrap: "wrap", alignItems: "flex-start" }}>
                    <div style={{ flex: "1 1 155px" }}>
                      <div style={css.label}>Task name</div>
                      <input placeholder="e.g. Read Chapter 4" value={task.name} onChange={e => updateTask(task.id, "name", e.target.value)} style={css.input} />
                      {errors[`name_${task.id}`] && <div style={{ color: "#f87171", fontSize: 11, marginTop: 2, fontFamily: F }}>{errors[`name_${task.id}`]}</div>}
                    </div>

                    {/* Duration + AI suggest */}
                    <div style={{ minWidth: 120, flex: "0 0 120px" }}>
                      <div style={{ ...css.label, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                        <span>Duration (min)</span>
                        {task.durationLocked && <span style={{ color: "#34d399", fontSize: 10, display: "flex", alignItems: "center", gap: 3 }}><Icon name="check" size={10} color="#34d399" />AI</span>}
                      </div>
                      <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                        <input type="number" min={5} max={240} value={task.duration} onChange={e => updateTask(task.id, "duration", parseInt(e.target.value) || 0)} style={{ ...css.input, width: 60, flexShrink: 0 }} />
                        <button
                          onClick={() => askAIDuration(task.id)}
                          disabled={suggestingFor === task.id}
                          title={task.name.trim() ? "Ask AI to suggest duration" : "Type a task name first"}
                          style={{
                            background: suggestingFor === task.id ? "rgba(251,191,36,0.06)" : "rgba(251,191,36,0.15)",
                            border: `1px solid rgba(251,191,36,${task.name.trim() ? 0.45 : 0.15})`,
                            borderRadius: 8, padding: "8px 10px",
                            cursor: suggestingFor === task.id ? "wait" : task.name.trim() ? "pointer" : "default",
                            fontSize: 14, color: task.name.trim() ? "#fbbf24" : "#5a5a50",
                            opacity: suggestingFor === task.id ? 0.7 : task.name.trim() ? 1 : 0.4,
                            flexShrink: 0, transition: "all 0.15s", minWidth: 36, textAlign: "center",
                          }}
                        >
                          {suggestingFor === task.id ? <span style={{ display: "inline-block", animation: "spin 0.8s linear infinite" }}><Icon name="sparkles" size={13} color="#fbbf24" style={{ animation: "spin 0.8s linear infinite" }} /></span> : <Icon name="brain" size={14} color="#fbbf24" />}
                        </button>
                      </div>
                      {errors[`dur_${task.id}`] && <div style={{ color: "#f87171", fontSize: 11, marginTop: 2, fontFamily: F }}>{errors[`dur_${task.id}`]}</div>}

                      {/* Inline loading indicator */}
                      {suggestingFor === task.id && (
                        <div style={{ marginTop: 8, background: "rgba(251,191,36,0.06)", border: "1px solid rgba(251,191,36,0.2)", borderRadius: 9, padding: "9px 11px", fontFamily: F, fontSize: 12, color: "#a08040", display: "flex", alignItems: "center", gap: 7 }}>
                          <span style={{ display: "inline-block", animation: "spin 0.8s linear infinite" }}><Icon name="sparkles" size={13} color="#fbbf24" style={{ animation: "spin 0.8s linear infinite" }} /></span>
                          Estimating duration for "{task.name}"…
                        </div>
                      )}

                      {/* AI suggestion bubble */}
                      {suggestion[task.id] && suggestingFor !== task.id && (
                        <div style={{ marginTop: 8, background: "rgba(251,191,36,0.10)", border: "1px solid rgba(251,191,36,0.35)", borderRadius: 10, padding: "11px 13px", boxShadow: "0 2px 12px rgba(251,191,36,0.08)" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                            <Icon name="brain" size={15} color="#fcd34d" />
                            <span style={{ fontSize: 13, color: "#fcd34d", fontFamily: F, fontWeight: 600 }}>
                              AI suggests: {suggestion[task.id].suggestedMinutes} min
                            </span>
                            {suggestion[task.id].isFallback && <span style={{ fontSize: 10, color: "#7a6030", fontFamily: F, background: "rgba(251,191,36,0.15)", padding: "1px 6px", borderRadius: 4 }}>estimate</span>}
                          </div>
                          <div style={{ fontSize: 12, color: "#c4a020", fontFamily: F, marginBottom: 4, lineHeight: 1.55 }}>{suggestion[task.id].reasoning}</div>
                          <div style={{ fontSize: 11, color: "#8a7040", fontFamily: F, marginBottom: 9 }}>Typical range: {suggestion[task.id].range}</div>
                          <div style={{ display: "flex", gap: 7 }}>
                            <button
                              onClick={() => acceptSuggestion(task.id)}
                              style={{ flex: 1, background: "rgba(251,191,36,0.22)", border: "1px solid rgba(251,191,36,0.5)", borderRadius: 7, padding: "6px 0", color: "#fbbf24", fontSize: 12, cursor: "pointer", fontFamily: F, fontWeight: 600 }}
                              style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 5 }}><Icon name="check" size={12} color="#fbbf24" />Use {suggestion[task.id].suggestedMinutes} min</button>
                            <button
                              onClick={() => setSuggestion(s => { const n = { ...s }; delete n[task.id]; return n; })}
                              style={{ flex: 1, background: "transparent", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 7, padding: "6px 0", color: "#5a5a80", fontSize: 12, cursor: "pointer", fontFamily: F }}
                            >Dismiss</button>
                          </div>
                        </div>
                      )}
                    </div>

                    <div style={{ minWidth: 110, flex: "0 0 110px" }}>
                      <div style={css.label}>Priority</div>
                      <select value={task.priority} onChange={e => updateTask(task.id, "priority", e.target.value)} style={{ ...css.input, cursor: "pointer" }}>
                        <option value="high">↑ High</option>
                        <option value="medium">→ Medium</option>
                        <option value="low">↓ Low</option>
                      </select>
                    </div>

                    {tasks.length > 1 && (
                      <button onClick={() => removeTask(task.id)} style={{ background: "rgba(248,113,113,0.08)", border: "1px solid rgba(248,113,113,0.2)", borderRadius: 8, padding: "7px 8px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", marginTop: 18 }}><Icon name="x" size={14} color="#f87171" /></button>
                    )}
                  </div>
                </div>
              ))}
              <button onClick={addTask} style={{ width: "100%", padding: "9px 0", background: "transparent", border: "1px dashed rgba(139,92,246,0.28)", borderRadius: 10, color: "#7c5cbf", fontSize: 13, cursor: "pointer", fontFamily: F, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}><Icon name="plus" size={13} color="#7c5cbf" />Add task</button>
            </Card>

            <Btn onClick={generate} iconName="sparkles">Generate personalised schedule</Btn>
          </div>
        )}

        {/* ══════════════ SCHEDULE ══════════════ */}
        {step === "schedule" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>

            {warnings.length > 0 && (
              <div style={{ background: "rgba(248,113,113,0.07)", border: "1px solid rgba(248,113,113,0.22)", borderRadius: 11, padding: "11px 15px" }}>
                {warnings.map((w, i) => <div key={i} style={{ fontSize: 13, color: "#fca5a5", fontFamily: F, display: "flex", gap: 6, alignItems: "flex-start" }}><Icon name="warning" size={14} color="#fca5a5" style={{ flexShrink: 0, marginTop: 1 }} />{w}</div>)}
              </div>
            )}

            {/* AI insight */}
            {loadingAI && (
              <div style={{ ...css.card, borderColor: "rgba(139,92,246,0.22)", display: "flex", alignItems: "center", gap: 9 }}>
                <Icon name="brain" size={16} color="#a78bfa" style={{ animation: "spin 1s linear infinite", flexShrink: 0 }} />
                <span style={{ fontSize: 13, color: "#a78bfa", fontFamily: F, display: "flex", alignItems: "center", gap: 8 }}>Reading your mood + chronotype…</span>
              </div>
            )}
            {insight && !loadingAI && (
              <div style={{ background: "linear-gradient(135deg,rgba(109,40,217,0.12),rgba(59,130,246,0.08))", border: "1px solid rgba(139,92,246,0.22)", borderRadius: 15, padding: "16px 18px" }}>
                <div style={{ fontSize: 12, fontWeight: 600, color: "#c4b5fd", marginBottom: 9, fontFamily: F, display: "flex", gap: 7, alignItems: "center" }}><Icon name="sparkles" size={14} color="#c4b5fd" /> ZenTime knows you</div>
                <div style={{ fontSize: 14, color: "#ddd8f8", marginBottom: 9, lineHeight: 1.7, fontStyle: "italic" }}>"{insight.greeting}"</div>
                <div style={{ fontSize: 13, color: "#a0a8d8", marginBottom: 9, lineHeight: 1.65, fontFamily: F }}>{insight.scheduleRationale}</div>
                {insight.moodAdvice && <div style={{ background: "rgba(251,191,36,0.08)", border: "1px solid rgba(251,191,36,0.18)", borderRadius: 9, padding: "7px 11px", fontSize: 12, color: "#fcd34d", marginBottom: 8, fontFamily: F, display: "flex", alignItems: "flex-start", gap: 6, lineHeight: 1.5 }}><Icon name="tip" size={12} color="#fcd34d" style={{ flexShrink: 0 }} /> {insight.moodAdvice}</div>}
                {insight.adaptationNote && <div style={{ background: "rgba(52,211,153,0.07)", border: "1px solid rgba(52,211,153,0.18)", borderRadius: 9, padding: "7px 11px", fontSize: 12, color: "#6ee7b7", marginBottom: 8, fontFamily: F, display: "flex", alignItems: "flex-start", gap: 6, lineHeight: 1.5 }}><Icon name="refresh" size={12} color="#6ee7b7" style={{ flexShrink: 0 }} /> {insight.adaptationNote}</div>}
                {insight.tips?.map((t, i) => <div key={i} style={{ fontSize: 12, color: "#7070a0", fontFamily: F, marginBottom: 2, display: "flex", gap: 5, alignItems: "flex-start" }}><Icon name="arrowR" size={11} color="#6060a0" style={{ marginTop: 2, flexShrink: 0 }} />{t}</div>)}
                {insight.encouragement && <div style={{ marginTop: 10, fontSize: 13, color: "#c4b5fd", fontStyle: "italic", fontFamily: F }}>{insight.encouragement}</div>}
              </div>
            )}

            {/* Progress bar */}
            {schedule?.length > 0 && (
              <div style={{ background: "rgba(255,255,255,0.03)", borderRadius: 10, padding: "9px 13px" }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 10, color: "#5a5a80", marginBottom: 5, fontFamily: F, letterSpacing: "0.06em", textTransform: "uppercase" }}>
                  <span>Feedback progress</span><span>{fbFilled}/{taskBlocks.length}</span>
                </div>
                <div style={{ background: "rgba(255,255,255,0.06)", borderRadius: 100, height: 4 }}>
                  <div style={{ width: `${progress}%`, background: "linear-gradient(90deg,#7c3aed,#4f46e5)", height: "100%", borderRadius: 100, transition: "width 0.4s" }} />
                </div>
              </div>
            )}

            {/* Schedule blocks */}
            {schedule?.map(block => {
              if (block.type === "divider") return (
                <div key={block.id} style={{ display: "flex", alignItems: "center", gap: 10, margin: "8px 0 2px" }}>
                  <div style={{ height: 1, flex: 1, background: "rgba(139,92,246,0.2)" }} />
                  <div style={{ fontSize: 11, color: "#7c5cbf", fontFamily: F, fontWeight: 600, letterSpacing: "0.08em", textTransform: "uppercase", whiteSpace: "nowrap" }}>
                    {block.label} · {fmtMin(block.totalMin)} free
                  </div>
                  <div style={{ height: 1, flex: 1, background: "rgba(139,92,246,0.2)" }} />
                </div>
              );

              const pm = PRIORITY_META[block.priority];
              return (
                <div key={block.id} style={{ borderRadius: 13, overflow: "hidden", border: block.type === "break" ? "1px solid rgba(255,255,255,0.06)" : `1px solid ${pm?.border || "rgba(255,255,255,0.08)"}`, background: block.type === "break" ? "rgba(255,255,255,0.025)" : (pm?.bg || "rgba(255,255,255,0.03)") }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "11px 14px" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 11 }}>
                      <div style={{ width: 32, height: 32, borderRadius: 8, background: block.type === "break" ? "rgba(255,255,255,0.04)" : PRIORITY_META[block.priority]?.bg, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                        <Icon name={block.type === "break" ? "coffee" : block.priority === "high" ? "flame" : block.priority === "medium" ? "book" : "target"} size={15} color={block.type === "break" ? "#4a4a70" : PRIORITY_META[block.priority]?.color} />
                      </div>
                      <div>
                        <div style={{ fontSize: 14, color: block.type === "break" ? "#4a4a70" : "#e0e0f8" }}>{block.name}</div>
                        <div style={{ fontSize: 11, color: "#4a4a70", marginTop: 1, fontFamily: F }}>{formatAMPM(block.start)} – {formatAMPM(block.end)} · {block.duration} min</div>
                      </div>
                    </div>
                    <div style={{ display: "flex", gap: 7, alignItems: "center" }}>
                      {block.type === "task" && (
                        <>
                          <span style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 600, padding: "3px 10px", borderRadius: 100, background: pm.bg, color: pm.color, border: `1px solid ${pm.border}`, fontFamily: F }}><Icon name={pm.icon} size={11} color={pm.color} />{pm.label}</span>
                          {/* Emergency reschedule button */}
                          <button
                            onClick={() => triggerReschedule(block)}
                            title="Emergency — skip & replan"
                            style={{ background: "rgba(248,113,113,0.1)", border: "1px solid rgba(248,113,113,0.25)", borderRadius: 8, padding: "6px 8px", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", transition: "all 0.15s" }}
                          ><Icon name="alert" size={14} color="#f87171" /></button>
                        </>
                      )}
                    </div>
                  </div>

                  {block.type === "task" && (
                    <div style={{ padding: "9px 14px 13px", borderTop: "1px solid rgba(255,255,255,0.05)", display: "flex", gap: 9, flexWrap: "wrap" }}>
                      {[
                        { label: "Status", field: "status", opts: [["", "— Status —"], ["completed", "Done"], ["partial", "Partial"], ["not_done", "Not done"]] },
                        { label: "Focus (1–5)", field: "focus", opts: [["", "— Focus —"], ["5", "★★★★★"], ["4", "★★★★"], ["3", "★★★"], ["2", "★★"], ["1", "★"]] },
                        { label: "Distracted?", field: "distraction", opts: [["", "— ? —"], ["no", "Focused"], ["yes", "Distracted"]] },
                      ].map(({ label, field, opts }) => (
                        <div key={field}>
                          <div style={css.label}>{label}</div>
                          <select
                            value={feedback[block.id]?.[field] || ""}
                            onChange={e => setFeedback(f => ({ ...f, [block.id]: { ...(f[block.id] || {}), [field]: field === "focus" ? parseInt(e.target.value) : e.target.value } }))}
                            style={{ ...css.input, fontSize: 12, width: "auto" }}
                          >
                            {opts.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}

            {schedule?.length > 0 && (
              <Btn variant="success" onClick={saveFeedback} iconName="save">Save feedback & let ZenTime learn</Btn>
            )}
            {!schedule && (
              <div style={{ textAlign: "center", padding: 40, color: "#4a4a70", fontFamily: F }}>No schedule yet — go to <b>Plan</b> and generate one.</div>
            )}
          </div>
        )}

        {/* ══════════════ SUMMARY ══════════════ */}
        {step === "summary" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2,1fr)", gap: 10 }}>
              {[
                { icon: "history", label: "Sessions logged", value: sessions.length, color: "#a78bfa" },
                { icon: "target", label: "Avg focus", value: analytics.avgFocus ? `${analytics.avgFocus}/5` : "N/A", color: "#60a5fa" },
                { icon: "clock", label: "Peak hour", value: analytics.peakHour !== null ? `${analytics.peakHour}:00` : "Learning…", color: "#fbbf24" },
                { icon: "save", label: "Saved today", value: savedCount, color: "#34d399" },
              ].map(s => (
                <div key={s.label} style={{ ...css.card, textAlign: "center", border: `1px solid ${s.color}18` }}>
                  <div style={{ marginBottom: 8, display: "flex", justifyContent: "center" }}><Icon name={s.icon} size={20} color={s.color} /></div>
                  <div style={{ fontSize: 21, fontWeight: 400, color: s.color }}>{s.value}</div>
                  <div style={{ fontSize: 11, color: "#4a4a70", marginTop: 3, fontFamily: F }}>{s.label}</div>
                </div>
              ))}
            </div>

            {ct && (
              <Card>
                <SecTitle icon="profile">Your profile</SecTitle>
                <div style={{ display: "flex", gap: 12, alignItems: "center", marginBottom: 10 }}>
                  <Icon name={ct.icon} size={28} color="#a78bfa" />
                  <div style={{ fontFamily: F }}>
                    <div style={{ fontSize: 14, color: "#e8e8f8" }}>{ct.label}</div>
                    <div style={{ fontSize: 12, color: "#4a4a70", marginTop: 1 }}>Peak: {formatAMPM(`${ct.peakStart}:00`)}–{formatAMPM(`${ct.peakEnd}:00`)}</div>
                  </div>
                </div>
                <div style={{ fontSize: 13, color: "#7070a0", fontFamily: F, lineHeight: 1.6 }}>
                  {analytics.peakHour !== null
                    ? ` actual peak at ${formatAMPM(`${analytics.peakHour}:00`)} from ${sessions.length} sessions. Adaptive scheduling active.`
                    : `— Still learning your peak. Log more sessions for full AI adaptation.`}
                </div>
              </Card>
            )}

            {Object.keys(analytics.hourlyFocus).length > 0 && (
              <Card>
                <SecTitle icon="chart">Focus by hour</SecTitle>
                <FocusBar data={analytics.hourlyFocus} peakHour={analytics.peakHour} />
              </Card>
            )}

            {analytics.moodTrend?.length > 0 && (
              <Card>
                <SecTitle icon="mood">Recent mood trend</SecTitle>
                <div style={{ display: "flex", gap: 7, alignItems: "flex-end" }}>
                  {analytics.moodTrend.map((m, i) => (
                    <div key={i} style={{ flex: 1, textAlign: "center" }}>
                      <div style={{ fontSize: 16 }}>{MOODS.find(x => x.value === (m.mood || 3))?.emoji || "▅"}</div>
                      <div style={{ fontSize: 10, color: "#4a4a70", fontFamily: F, marginTop: 2 }}><EnergyDots value={m.energy || "medium"} size={10} /></div>
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: 11, color: "#3a3a60", marginTop: 7, fontFamily: F }}>Last {analytics.moodTrend.length} sessions</div>
              </Card>
            )}

            {sessions.length > 0 && (
              <Card>
                <SecTitle icon="tasks">Recent sessions</SecTitle>
                <div style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: 200, overflowY: "auto" }}>
                  {[...sessions].reverse().slice(0, 12).map((s, i) => (
                    <div key={i} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "7px 10px", background: "rgba(255,255,255,0.02)", borderRadius: 8, fontSize: 12, fontFamily: F }}>
                      <span style={{ color: "#c4b5fd", flex: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.task}</span>
                      <span style={{ color: "#4a4a70", flex: 1, textAlign: "center" }}>{s.startTime}</span>
                      <span style={{ flex: 0.5, display: "flex", justifyContent: "center" }}>{s.status === "completed" ? <Icon name="check" size={11} color="#34d399" /> : s.status === "partial" ? <Icon name="eye" size={11} color="#fbbf24" /> : <Icon name="x" size={11} color="#f87171" />}</span>
                      <span style={{ color: "#fbbf24", flex: 0.5, textAlign: "right" }}><Icon name="star" size={10} color="#fbbf24" /> {s.focus ?? "—"}</span>
                    </div>
                  ))}
                </div>
              </Card>
            )}

            {sessions.length === 0 && <div style={{ textAlign: "center", padding: 36, color: "#3a3a60", fontFamily: F }}>No data yet. Submit feedback after a session to train ZenTime's AI.</div>}

            <Btn variant="ghost" onClick={() => setStep("mood")} iconName="plus">New session</Btn>
          </div>
        )}
      </div>

      <style>{`
        @keyframes spin { to { transform: rotate(360deg); } }
        select option { background: #16162a; color: #e8e8f8; }
        input[type="time"]::-webkit-calendar-picker-indicator { filter: invert(0.6); }
        ::-webkit-scrollbar { width: 3px; }
        ::-webkit-scrollbar-thumb { background: rgba(139,92,246,0.25); border-radius:2px; }
      `}</style>
    </div>
  );
}

function FocusBar({ data, peakHour }) {
  const hours = Object.keys(data).map(Number).sort((a, b) => a - b);
  const max = Math.max(...Object.values(data), 1);
  return (
    <div style={{ display: "flex", gap: 5, alignItems: "flex-end", height: 80 }}>
      {hours.map(h => {
        const val = data[h], pct = (val / max) * 100, peak = h === peakHour;
        return (
          <div key={h} style={{ flex: 1, display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
            <div style={{ fontSize: 9, color: peak ? "#fbbf24" : "#4a4a70", fontFamily: "'DM Sans',sans-serif" }}>{val}</div>
            <div style={{ width: "100%", borderRadius: "3px 3px 0 0", height: `${pct}%`, minHeight: 3, background: peak ? "linear-gradient(0deg,#fbbf24,#f59e0b)" : "linear-gradient(0deg,#7c3aed,#4f46e5)", transition: "height 0.5s" }} />
            <div style={{ fontSize: 9, color: peak ? "#fbbf24" : "#3a3a60", fontFamily: "'DM Sans',sans-serif" }}>{h}h</div>
          </div>
        );
      })}
    </div>
  );
}

function MoodBars({ value, size = 20, active = false }) {
  const total = 5, barW = Math.max(3, Math.round(size * 0.13)), gap = Math.max(2, Math.round(size * 0.07));
  const maxH = size;
  const colors = ["#f87171", "#fb923c", "#fbbf24", "#a3e635", "#34d399"];
  const svgW = (barW + gap) * total - gap;
  return (
    <svg width={svgW} height={maxH} viewBox={`0 0 ${svgW} ${maxH}`} style={{ display: "inline-block", flexShrink: 0 }}>
      {Array.from({ length: total }, (_, i) => {
        const h = Math.round(maxH * ((i + 1) / total)), y = maxH - h;
        const col = i < value ? (active ? colors[value - 1] : colors[i]) : "rgba(255,255,255,0.1)";
        return <rect key={i} x={(barW + gap) * i} y={y} width={barW} height={h} rx={barW / 2} fill={col} />;
      })}
    </svg>
  );
}

function EnergyDots({ value, size = 20, active = false }) {
  const lvl = value === "high" ? 3 : value === "medium" ? 2 : 1;
  const r = Math.round(size * 0.18), gap = Math.round(size * 0.15);
  const w = r * 2 * 3 + gap * 2, cy = size / 2;
  const color = active ? "#fbbf24" : "rgba(251,191,36,0.85)";
  return (
    <svg width={w} height={size} viewBox={`0 0 ${w} ${size}`} style={{ display: "inline-block", flexShrink: 0 }}>
      {[0, 1, 2].map(i => (
        <circle key={i} cx={r + i * (r * 2 + gap)} cy={cy} r={r} fill={i < lvl ? color : "rgba(255,255,255,0.1)"} />
      ))}
    </svg>
  );
}