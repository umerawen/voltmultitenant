// api/read-scoreboard.js — Vercel serverless function.
//
// Reads a Valorant end-of-match scoreboard screenshot (the in-game one, or a
// tracker.gg match page) and returns one row per
// player: name, performance score, kills, assists. Those are the only stats
// VOLT's scoring formula uses (+50 win · score÷4 · K+⅓A), so nothing else is
// requested.
//
// Patch 13.06 (Sept 2026) replaced ACS on the scoreboard with Performance
// Score (0-500). Older screenshots still show ACS, so the reader says which one
// it found (`kind`) and the app saves it under the right name. Each row also
// carries the number as `acs`, for app builds from before the switch.
//
// Custom games still show ACS, so leagues report from tracker.gg's match page.
// That page lays K, D and A out as separate columns and puts its own "Tracker
// Score" (out of 1000) next to ACS, which is the number most easily misread.
//
// The Gemini key lives here as an environment variable and never reaches the
// browser. Do NOT move this logic client-side: a key in the bundle can be lifted
// by anyone who opens devtools, and they can exhaust the daily free quota — which
// would break match reporting mid-tournament.
import { cors } from "./_cors.js";


// Gemini's inline-image ceiling is 20MB for the whole request. The client
// downscales before sending, so anything near this is a bug or an abuse attempt.
const MAX_B64_CHARS = 6_000_000; // ≈4.5MB of image

const SCHEMA = {
  type: "OBJECT",
  properties: {
    rows: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          score: { type: "INTEGER" },
          kills: { type: "INTEGER" },
          assists: { type: "INTEGER" },
        },
        propertyOrdering: ["name", "score", "kills", "assists"],
        required: ["name", "score", "kills", "assists"],
      },
    },
    scoreKind: { type: "STRING", enum: ["performance", "acs"] },
  },
  propertyOrdering: ["scoreKind", "rows"],
  required: ["scoreKind", "rows"],
};

const PROMPT = `This is a Valorant end-of-match scoreboard: either the in-game
scoreboard, or a match page from a stats site such as tracker.gg.

Read every player row and return one object per player.

First, "scoreKind": current scoreboards show a Performance Score for each
player (a whole number from 0 to 500; the scoreboard is ranked by it). Older
scoreboards show ACS (Average Combat Score) instead. Set "performance" if the
scoreboard has a performance score, or "acs" if it only has ACS. If it shows
both, use the performance score.

For each row:
- "name": the player's display name exactly as shown, without the #TAG if one is present.
- "score": that player's performance score (or their ACS, if scoreKind is "acs").
- "kills": the player's kills.
- "assists": the player's assists.

In-game scoreboard: the K/D/A column shows three numbers in the order
kills / deaths / assists. Take the first as kills and the third as assists.

Stats-site match page (tracker.gg and similar): K, D and A are separate
columns, usually headed "K", "D" and "A". Take kills from K and assists from A.
The score is the column headed "ACS". Do NOT use "TRS" / "Tracker Score" (a
number out of 1000, often in a coloured badge), "ADR", "+/-", "K/D", "KAST",
"HS%", "DDΔ", "FK", "FD" or "MK". These pages only show ACS, so scoreKind is "acs".
The two teams may be in two separate tables; read both.

Ignore deaths and every other column (econ rating, first bloods, plants,
defuses, rank badges).

Read the digits carefully and do not guess. If a row's numbers are not clearly
legible, still include the row but set the unreadable fields to 0 so a human can
correct them. Include every player from both teams.`;

// ── Dota 2 (Dota build) ──────────────────────────────────────────────────
// The post-game scoreboard: in the client, or a Dotabuff / OpenDota / Stratz
// match page. One row per player plus which side won, so the app can work out
// the winning team the same way the match-ID import does.
const DOTA_SCHEMA = {
  type: "OBJECT",
  properties: {
    team1: { type: "STRING" },
    team2: { type: "STRING" },
    winner: { type: "STRING", enum: ["team1", "team2", "unknown"] },
    rows: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          name: { type: "STRING" },
          hero: { type: "STRING" },
          team: { type: "STRING", enum: ["team1", "team2"] },
          kills: { type: "INTEGER" },
          deaths: { type: "INTEGER" },
          assists: { type: "INTEGER" },
          gpm: { type: "INTEGER" },
          xpm: { type: "INTEGER" },
        },
        propertyOrdering: ["name", "hero", "team", "kills", "deaths", "assists", "gpm", "xpm"],
        required: ["name", "hero", "team", "kills", "deaths", "assists", "gpm", "xpm"],
      },
    },
  },
  propertyOrdering: ["team1", "team2", "winner", "rows"],
  required: ["team1", "team2", "winner", "rows"],
};

const DOTA_PROMPT = `This is a Dota 2 end-of-match scoreboard: either the
post-game screen in the Dota 2 client, or a match page from a stats site such as
Dotabuff, OpenDota or Stratz.

The players are split into two teams, shown as two tables or two halves.
"team1" is the team shown FIRST (the top table, or the left one); "team2" is
the other. Give each team's heading as shown: a team name (custom lobbies show
names such as "Boreddd-" or "team mode duo"), or "Radiant" / "Dire".

"winner": which of the two won, "team1" or "team2". Look for a WINNER or
VICTORY label or badge next to a team's heading, a trophy, or a banner such as
"RADIANT VICTORY" / "DIRE VICTORY" (then the winner is whichever team is
Radiant or Dire). Do not judge by score or kills. Use "unknown" only if nothing
on screen shows the winner.

Then one row per player, from both teams (normally 10 rows):
- "name": the player's name exactly as shown, without any [TAG] in brackets.
- "hero": the hero they played, if shown (otherwise an empty string).
- "team": "team1" or "team2", whichever table the row is in.
- "kills", "deaths", "assists": from the K / D / A columns, in that order.
- "gpm": gold per minute (column "GPM" or "Gold/min"), or 0 if that column is
  not visible. Never use net worth ("NET") or total gold.
- "xpm": experience per minute (column "XPM" or "XP/min"), or 0 if not shown.

Read the digits carefully and do not guess. If a number is not clearly legible,
still include the row but set that field to 0 so a human can correct it. Ignore
items, last hits, denies, damage, healing and every other column.`;

// ── Resilient Gemini call ────────────────────────────────────────────────
// "This model is currently experiencing high demand" is Google's 503: the
// model is overloaded, not broken. Retry it briefly, then fall back to the
// next model in the list. A model name that doesn't exist on this key (404)
// is simply skipped. The whole thing stays inside Vercel's time limit.
// One quick try per model, then a second lap if there's time. When Google is
// overloaded the 503s come back fast, but a busy model can also just hang, so
// each try is capped short enough that every model gets a turn. The lite model
// sits early: it's the one most often still answering when the others are full.
const MODELS = ["gemini-3.8-flash", "gemini-flash-lite-latest", "gemini-3.6-flash", "gemini-flash-latest", "gemini-3.8-flash-lite", "gemini-pro-latest"];
const RETRY_STATUS = new Set([429, 500, 502, 503, 504]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function callGemini(key, payload, budgetMs = 52000) {
  const started = Date.now();
  let last = { status: 503, message: "The reader is busy right now." };
  const gone = new Set();   // models this key doesn't have (404): don't ask again
  for (let lap = 0; lap < 2; lap++) {
    for (const model of MODELS) {
      if (gone.has(model)) continue;
      const left = budgetMs - (Date.now() - started);
      if (left < 4000) return { ok: false, ...last };
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), Math.min(left - 1000, 15000));
      try {
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST", signal: ctl.signal,
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body: JSON.stringify(payload),
        });
        const body = await r.json().catch(() => null);
        if (r.ok) return { ok: true, body, model };
        const msg = body?.error?.message || `Gemini returned ${r.status}.`;
        console.error("gemini", model, r.status, msg);
        if (r.status === 404 || r.status === 400 && /not found|not supported|no longer available/i.test(msg)) { gone.add(model); continue; }
        last = { status: r.status, message: msg };
        if (!RETRY_STATUS.has(r.status)) return { ok: false, ...last };      // a real error — don't mask it
      } catch (e) {
        last = { status: 504, message: e.name === "AbortError" ? "The reader took too long." : String(e.message || e) };
        console.error("gemini", model, last.message);
      } finally { clearTimeout(t); }
    }
    await sleep(800 + Math.random() * 700);
  }
  return { ok: false, ...last };
}

// What the player sees when every model is busy: a plain next step, not
// Google's wording.
const busyMessage = (status) => RETRY_STATUS.has(status) || status === 404
  ? "The screenshot reader is busy right now. Try again in a minute, or type your stats in below."
  : null;

// Room for a retry and a fallback model when Gemini is overloaded.
export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (cors(req, res)) return;   // the phone app calls from its own origin
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Use POST." });
  }

  // Signed-in VOLT users only. Without this the endpoint was an open proxy to
  // the Gemini key — anyone with the URL could spend the quota.
  const jwt = (req.headers.authorization || "").replace(/^Bearer /i, "");
  if (!jwt || !(await whoami(jwt))) {
    return res.status(401).json({ error: "Sign in to VOLT to use the screenshot reader." });
  }

  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    // Deliberately explicit: this is the single most likely setup mistake.
    return res.status(500).json({ error: "GEMINI_API_KEY is not set on the server." });
  }

  const { image, mimeType, game } = req.body || {};
  const dota = game === "dota";
  if (typeof image !== "string" || !image) {
    return res.status(400).json({ error: "No image supplied." });
  }
  if (image.length > MAX_B64_CHARS) {
    return res.status(413).json({ error: "That screenshot is too large. Try a smaller one." });
  }
  const mt = /^image\/(png|jpeg|webp)$/.test(mimeType || "") ? mimeType : "image/jpeg";

  try {
    const g = await callGemini(key, {
        contents: [{
          parts: [
            { inline_data: { mime_type: mt, data: image } },
            { text: dota ? DOTA_PROMPT : PROMPT },
          ],
        }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: dota ? DOTA_SCHEMA : SCHEMA,
          temperature: 0, // transcription, not creativity
        },
      });
    if (!g.ok) {
      return res.status(g.status === 429 || g.status === 503 ? 503 : 502)
        .json({ error: busyMessage(g.status) || g.message });
    }
    const body = g.body;

    const text = body?.candidates?.[0]?.content?.parts?.map((p) => p.text).filter(Boolean).join("") || "";
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      console.error("unparseable model output", text.slice(0, 500));
      return res.status(502).json({ error: "Couldn't read that screenshot. Try a clearer or fuller capture." });
    }

    const rows = Array.isArray(parsed?.rows) ? parsed.rows : [];
    if (dota) {
      const grp = (v) => (v === "team1" ? 1 : v === "team2" ? 2 : null);
      const clean = rows
        .filter((x) => x && typeof x.name === "string" && x.name.trim())
        .slice(0, 12)
        .map((x) => ({
          name: String(x.name).trim().slice(0, 40),
          hero: String(x.hero || "").trim().slice(0, 40),
          team: grp(x.team),
          kills: clampInt(x.kills, 0, 200),
          deaths: clampInt(x.deaths, 0, 200),
          assists: clampInt(x.assists, 0, 200),
          perf: clampInt(x.gpm, 0, 3000),
          xpm: clampInt(x.xpm, 0, 5000),
        }));
      if (!clean.length) return res.status(422).json({ error: "No player rows found in that image." });
      const nm = (v) => String(v || "").trim().slice(0, 40);
      return res.status(200).json({ rows: clean, winner: grp(parsed?.winner),
        teams: [nm(parsed?.team1), nm(parsed?.team2)], kind: "gpm" });
    }
    const kind = parsed?.scoreKind === "acs" ? "acs" : "ps";
    // Normalise and clamp: a hallucinated 99999 should not reach the UI.
    // Performance score tops out at 500; ACS can run past it in a stomp.
    const clean = rows
      .filter((x) => x && typeof x.name === "string" && x.name.trim())
      .slice(0, 12)
      .map((x) => {
        const score = clampInt(x.score, 0, kind === "ps" ? 500 : 1000);
        return {
          name: String(x.name).trim().slice(0, 40),
          perf: score, acs: score,
          kills: clampInt(x.kills, 0, 200),
          assists: clampInt(x.assists, 0, 200),
        };
      });

    if (!clean.length) {
      return res.status(422).json({ error: "No player rows found in that image." });
    }
    return res.status(200).json({ rows: clean, kind });
  } catch (e) {
    console.error("read-scoreboard failed", e);
    return res.status(500).json({ error: "Couldn't reach the reader. Try again, or type the stats in." });
  }
}

function clampInt(v, lo, hi) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 0;
  return Math.min(hi, Math.max(lo, n));
}

async function whoami(jwt) {
  try {
    const r = await fetch(process.env.SUPABASE_URL + "/auth/v1/user", {
      headers: { apikey: process.env.SUPABASE_SERVICE_KEY, Authorization: `Bearer ${jwt}` },
    });
    if (!r.ok) return null;
    return (await r.json())?.id || null;
  } catch { return null; }
}
