// api/discord-arena.js — builds the tournament's home inside Discord.
//
// Four modes, deliberately separate so a host can run the safe ones early:
//   common     — category + channels that don't depend on the draft
//   teams      — one role + private text + private voice per team (after the draft)
//   results    — post a match result card to #results
//   standings  — post/refresh the leaderboard, editing one message in place
//   wrapup     — delete finished tournaments' team roles and rooms
//   champion   — the "we have a winner" post in #results, sent on settling
//
// Everything is idempotent. Each object created is recorded in discord_objects,
// so a second run updates instead of duplicating — pressing "build" twice must
// never leave two #results channels and two roles per team with nothing knowing
// which is live.
//
// Permissions: Manage Channels, Manage Roles, plus the bot's role sitting ABOVE
// the team roles it creates. Send Messages and Embed Links for the posts.
//
// Env: DISCORD_BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_KEY
import { cors } from "./_cors.js";

const API = "https://discord.com/api/v10";

// Vercel kills a function at its timeout with no JSON body, which surfaces in
// the UI as a bare "Failed (500)" — no message, nothing to act on. Asking for
// longer, and bailing out cleanly before the limit, turns that into a partial
// result the host can just re-run.
export const config = { maxDuration: 60 };
// Budget for the worst case, not the configured one. maxDuration only lifts the
// ceiling on some Vercel plans; where it doesn't, the hard limit is 10s and a
// 45s budget would never fire — the function just dies with no JSON body, which
// is exactly the opaque 500 this is meant to prevent. 8s is safe on either, and
// since every step is idempotent, finishing across two presses costs nothing.
const BUDGET_MS = 8000;

const P = {
  VIEW:    1n << 10n,
  SEND:    1n << 11n,
  CONNECT: 1n << 20n,
  SPEAK:   1n << 21n,
};

// Channels that make sense before anyone is drafted. Kept short on purpose: a
// server with twelve dead channels reads as abandoned, and every extra one is
// somewhere a message can be missed.
const COMMON = [
  { ref: "results",   name: "results",    type: 0, readOnly: true,
    topic: "Dota 2 match results as they come in. Posted automatically." },
  { ref: "standings", name: "standings",  type: 0, readOnly: true,
    topic: "The season race. Updated after every match." },
  { ref: "fixtures",  name: "fixtures",   type: 0, readOnly: true,
    topic: "Who plays who, and when. Updated whenever the schedule changes." },
  // Writable, not read-only: people run /scout in here, and a denied
  // Send Messages blocks slash commands along with typing.
  // Read-only: the bot posts the fixture, everyone answers with the buttons.
  { ref: "predictions", name: "predictions", type: 0, readOnly: true,
    topic: "Call the winner before each match. Closes at kick-off." },
  { ref: "scout",     name: "scout",      type: 0, readOnly: false,
    topic: "Look anyone up with /scout. Everyone sees who's been scouted." },
  { ref: "general",   name: "trash-talk", type: 0, readOnly: false,
    topic: "Say something you'll regret." },
  { ref: "stage",     name: "Draft Stage", type: 2 },
  { ref: "vc-a",      name: "Match A",     type: 2 },
  { ref: "vc-b",      name: "Match B",     type: 2 },
];

export default async function handler(req, res) {
  if (cors(req, res)) return;   // the phone app calls from its own origin
  if (req.method !== "POST") { res.setHeader("Allow", "POST"); return res.status(405).end(); }
  const token = process.env.DISCORD_BOT_TOKEN;
  if (!token) return res.status(500).json({ error: "DISCORD_BOT_TOKEN is not set" });

  const { eventId, mode = "common", payload } = req.body || {};
  // A trusted backend job (x-volt-secret, as in discord-notify) may re-run the
  // champion post only: it reads everything from the board and edits its own
  // earlier message, so the caller chooses nothing.
  const bySecret = mode === "champion" && !!process.env.VOLT_NOTIFY_SECRET
    && (req.headers["x-volt-secret"] || "") === process.env.VOLT_NOTIFY_SECRET;
  let uid = null;
  if (!bySecret) {
    const jwt = (req.headers.authorization || "").replace(/^Bearer /i, "");
    if (!jwt) return res.status(401).json({ error: "unauthorized" });
    uid = await whoami(jwt);
    if (!uid) return res.status(401).json({ error: "session expired — sign in again" });
  }
  if (!eventId) return res.status(400).json({ error: "eventId is required" });

  try {
    const [ev] = await sb(`/rest/v1/events?id=eq.${eventId}&select=community_id,weekend_label`);
    if (!ev) return res.status(404).json({ error: "tournament not found" });
    const [me] = bySecret ? [null] : await sb(`/rest/v1/users?id=eq.${uid}&community_id=eq.${ev.community_id}&select=role,community_id`);
    if (!bySecret && (!me || me.community_id !== ev.community_id || !["host", "moderator"].includes(me.role))) {
      return res.status(403).json({ error: "only the host or a moderator can do this" });
    }
    const [c] = await sb(`/rest/v1/communities?id=eq.${ev.community_id}` +
      `&select=name,discord_guild_id,discord_role_id`);
    if (!c?.discord_guild_id) return res.status(400).json({ error: "connect your Discord server first" });

    const ctx = { token, guild: c.discord_guild_id, community: ev.community_id, eventId, ev, c };
    // Preload the two things every ensureChannel() used to fetch for itself.
    // Building seven channels meant seven full guild-channel listings and seven
    // registry queries — enough sequential round trips to blow Vercel's function
    // timeout, which surfaces as a bare 500 with no JSON body to explain it.
    if (mode === "common" || mode === "teams" || mode === "wrapup") {
      const list = await call(token, `/guilds/${ctx.guild}/channels`, "GET");
      ctx.channels = Array.isArray(list.body) ? list.body : [];
      ctx.registry = await sb(`/rest/v1/discord_objects?community_id=eq.${ctx.community}` +
        `&or=(event_id.eq.${eventId},event_id.is.null)&select=kind,ref,discord_id,event_id`);
      ctx.me = await selfId(token);
    }
    if (mode === "common")    return res.status(200).json(await buildCommon(ctx));
    if (mode === "teams")     return res.status(200).json(await buildTeams(ctx));
    if (mode === "results")   return res.status(200).json(await postResult(ctx, payload));
    if (mode === "standings") return res.status(200).json(await postStandings(ctx));
    if (mode === "fixtures")  return res.status(200).json(await postFixtures(ctx));
    if (mode === "wrapup")    return res.status(200).json(await wrapUp(ctx));
    if (mode === "champion")  return res.status(200).json(await postChampion(ctx));
    return res.status(400).json({ error: `unknown mode ${mode}` });
  } catch (e) {
    console.error("arena failed", e);
    return res.status(500).json({ error: e.message || "Couldn't reach Discord." });
  }
}

/* ── common channels ─────────────────────────────────────────────────────── */

async function buildCommon(ctx) {
  const out = { created: [], reused: [], errors: [] };
  ctx.deadline = Date.now() + BUDGET_MS;
  // A category keeps the tournament's channels together and, more usefully,
  // lets one permission change apply to all of them at once later.
  // Named after the league, not the tournament: these channels outlive every
  // tournament, and the first one's name used to stay on them for good.
  const cat = await ensureChannel(ctx, {
    ref: "category", name: ctx.c.name, type: 4, eventScoped: false,
  }, out);
  if (!cat) return out;
  await renameShared(ctx, cat, out);

  for (const spec of COMMON) {
    if (outOfTime(ctx, out)) break;
    await ensureChannel(ctx, { ...spec, parent_id: cat, eventScoped: false }, out);
  }
  return out;
}

/* ── team roles + private channels ───────────────────────────────────────── */

async function buildTeams(ctx) {
  const out = { created: [], reused: [], errors: [], teams: 0, assigned: 0 };
  ctx.deadline = Date.now() + BUDGET_MS;
  const data = await rpc("volt_dc_teams", { p_event: ctx.eventId });
  if (data?.error === "noboard") throw new Error("There's no draft board yet — run the auction first.");
  const teams = (data?.teams || []).filter((t) => t.name);
  if (!teams.length) throw new Error("No teams on the board yet.");

  const cat = await ensureChannel(ctx, {
    ref: "team-category", name: `${ctx.ev.weekend_label || "Tournament"} · Teams`, type: 4, eventScoped: true,
  }, out);

  const existingRoles = await listRoles(ctx);

  // Done in three parallel phases rather than team-by-team.
  //
  // Sequentially this was a role POST, then a PUT per member with an 80ms
  // sleep, then two channel POSTs — about 1.8s per team, so six teams needed
  // ~11s against an 8s budget and only the first few ever got built. Discord
  // rate-limits per route and call() already backs off on 429, so a bounded
  // pool is both faster and safe.
  const pool = async (items, n, fn) => {
    const queue = items.slice();
    await Promise.all(Array.from({ length: Math.min(n, queue.length) }, async () => {
      while (queue.length) {
        if (outOfTime(ctx, out)) return;
        await fn(queue.shift());
      }
    }));
  };

  // 1. Roles. Reused by name so a previous run's roles are adopted, never doubled.
  const roleOf = new Map();
  await pool(teams, 3, async (t) => {
    const roleName = `VOLT ${t.name}`;
    const found = existingRoles.find((r) => r.name === roleName);
    if (found) { roleOf.set(t.name, found.id); out.reused.push(roleName); return; }
    const made = await call(ctx.token, `/guilds/${ctx.guild}/roles`, "POST",
      { name: roleName, color: hexToInt(t.hue) ?? 0x3d7bff, mentionable: true, hoist: false });
    if (!made.ok) { out.errors.push(`role ${t.name}: ${made.reason}`); return; }
    roleOf.set(t.name, made.body.id);
    out.created.push(roleName);
  });
  for (const t of teams) {
    const id = roleOf.get(t.name);
    if (id) await remember(ctx, "role", t.name, id, true, null, out);
  }
  out.teams = roleOf.size;

  // League staff see every team room. The rooms deny @everyone, so without this
  // only Discord admins could see them — a VOLT host or moderator who isn't a
  // server admin saw an empty server after building.
  const staff = await staffDiscordIds(ctx);
  const ALL = (P.VIEW | P.SEND | P.CONNECT | P.SPEAK).toString();

  // 2. Channels. ensureChannel mutates ctx.channels, so these stay sequential —
  //    two teams racing could otherwise both decide a channel is missing.
  const reusedRooms = [];
  for (const t of teams) {
    const roleId = roleOf.get(t.name);
    if (!roleId || outOfTime(ctx, out)) continue;
    const overwrites = [
      { id: ctx.guild, type: 0, deny: P.VIEW.toString(), allow: "0" },
      { id: roleId, type: 0, allow: ALL, deny: "0" },
    ];
    if (ctx.me) overwrites.push({ id: ctx.me, type: 1, allow: ALL, deny: "0" });
    for (const s of staff) if (s !== ctx.me) overwrites.push({ id: s, type: 1, allow: ALL, deny: "0" });
    for (const spec of [
      { ref: `team-text:${t.name}`, name: `${slug(t.name)}-room`, type: 0,
        topic: `${t.name} only. Captain: ${t.captain || "—"}` },
      { ref: `team-vc:${t.name}`, name: t.name, type: 2 },
    ]) {
      const before = out.created.length;
      const id = await ensureChannel(ctx, { ...spec, parent_id: cat, eventScoped: true,
        permission_overwrites: overwrites }, out);
      if (id && out.created.length === before) reusedRooms.push(id);
    }
  }

  // Rooms built before staff were added to the overwrites: let staff in now.
  // PUT on one overwrite is idempotent and leaves the others alone.
  const opens = [];
  for (const cid of reusedRooms) for (const s of staff) opens.push({ cid, s });
  await pool(opens, 5, async ({ cid, s }) => {
    const r = await call(ctx.token, `/channels/${cid}/permissions/${s}`, "PUT",
      { type: 1, allow: ALL, deny: "0" });
    if (!r.ok && !out.errors.some((e) => e.startsWith("staff access"))) {
      out.errors.push(`staff access: ${r.reason}`);
    }
  });

  // 3. Member roles — the bulk of the calls, and fully independent of each other.
  //    Captains too: they aren't "sold" to their own team, so they used to be
  //    left out and couldn't see their own room.
  const grants = [];
  for (const t of teams) {
    const roleId = roleOf.get(t.name);
    if (!roleId) continue;
    const ids = new Set([...(t.discordIds || []), t.captainDiscord].filter(Boolean));
    for (const did of ids) grants.push({ did, roleId, team: t.name });
  }
  await pool(grants, 5, async (g) => {
    const r = await call(ctx.token, `/guilds/${ctx.guild}/members/${g.did}/roles/${g.roleId}`, "PUT");
    if (r.ok) out.assigned++;
    else if (/unknown member/i.test(r.reason || "")) {
      if (!out.errors.some((e) => e.startsWith("Some players aren't"))) {
        out.errors.push("Some players aren't in this Discord server, so they couldn't be given their team role.");
      }
    } else if (!out.errors.some((e) => e.startsWith("assign"))) {
      out.errors.push(`assign: ${r.reason}`);
    }
  });

  return out;
}

/* ── wrap-up: clear out finished tournaments ─────────────────────────────── */

// Deletes every team role, team room and team category belonging to a settled
// tournament. Deleting a role takes it off everyone, so nobody keeps last
// tournament's colour or a view into its rooms.
//
// Covers every settled tournament in the league, not just one, so a missed
// wrap-up (or one that ran out of time) is caught by the next.
//
// Never touches: the shared channels, the league's player role, or anything a
// tournament that isn't settled is using — a team called CHAOS this time can
// share last time's role name, and that role must survive.
async function wrapUp(ctx) {
  const out = { deleted: 0, already: 0, errors: [], tournaments: 0 };
  ctx.deadline = Date.now() + BUDGET_MS;

  const events = await sb(`/rest/v1/events?community_id=eq.${ctx.community}&select=id,phase`);
  const settled = new Set(events.filter((e) => e.phase === "settled").map((e) => e.id));
  const all = await sb(`/rest/v1/discord_objects?community_id=eq.${ctx.community}` +
    `&select=kind,ref,discord_id,event_id`);

  // Anything the league or a running tournament has claimed.
  const protectedIds = new Set(all.filter((r) => !r.event_id || !settled.has(r.event_id)).map((r) => r.discord_id));
  if (ctx.c.discord_role_id) protectedIds.add(ctx.c.discord_role_id);

  // Team names on each board. Settled boards name the roles made by the team
  // DM step, which never went into the registry; live boards name roles that
  // must be kept even if an old tournament used the same name.
  const boards = await sb(`/rest/v1/community_kv?community_id=eq.${ctx.community}` +
    `&k=like.volt-auction-v2::*&shared=eq.true&select=k,val`);
  const oldNames = new Set(), liveNames = new Set();
  for (const b of boards || []) {
    const evId = String(b.k).split("::")[1];
    let teams = [];
    try { teams = JSON.parse(b.val)?.teams || []; } catch { /* unreadable board */ }
    for (const t of teams) if (t?.name) (settled.has(evId) ? oldNames : liveNames).add(`VOLT ${t.name}`);
  }

  const roles = await listRoles(ctx);
  const channelIds = new Set(ctx.channels.map((c) => c.id));
  const roleIds = new Set(roles.map((r) => r.id));

  // Rooms before categories before roles: the rooms' permissions name the
  // roles, and a category is only empty once its rooms are gone.
  const finished = all.filter((r) => r.event_id && settled.has(r.event_id));
  const rows = finished.filter((r) => !protectedIds.has(r.discord_id));
  out.tournaments = new Set(rows.map((r) => r.event_id)).size;
  // Something a running tournament took over stays in Discord; only the old
  // tournament's claim on it goes.
  for (const r of finished) if (protectedIds.has(r.discord_id)) await forget(ctx, r);
  const targets = [];
  const seen = new Set();
  const add = (kind, id, row) => {
    if (seen.has(id)) { if (row) targets.find((t) => t.id === id).rows.push(row); return; }
    seen.add(id); targets.push({ kind, id, rows: row ? [row] : [] });
  };
  for (const r of rows) if (r.kind === "text" || r.kind === "voice") add("channel", r.discord_id, r);
  for (const r of rows) if (r.kind === "category") add("category", r.discord_id, r);
  for (const r of rows) if (r.kind === "role") add("role", r.discord_id, r);
  for (const role of roles) {
    if (oldNames.has(role.name) && !liveNames.has(role.name) && !protectedIds.has(role.id)) add("role", role.id, null);
  }

  const del = async (t) => {
    const exists = t.kind === "role" ? roleIds.has(t.id) : channelIds.has(t.id);
    if (!exists) out.already++;
    else {
      const path = t.kind === "role" ? `/guilds/${ctx.guild}/roles/${t.id}` : `/channels/${t.id}`;
      const r = await call(ctx.token, path, "DELETE");
      if (r.ok || /unknown (channel|role)/i.test(r.reason || "")) out.deleted++;
      else {
        if (!out.errors.includes(r.reason)) out.errors.push(r.reason);
        return;                                    // keep the row so a re-run retries it
      }
    }
    for (const row of t.rows) await forget(ctx, row);
  };

  // One kind at a time, a few deletes in flight within each.
  for (const kind of ["channel", "category", "role"]) {
    const queue = targets.filter((t) => t.kind === kind);
    await Promise.all(Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        if (outOfTime(ctx, out)) return;
        await del(queue.shift());
      }
    }));
    if (out.partial) break;
  }

  // Older builds named the shared category after whichever tournament was on.
  const shared = all.find((r) => !r.event_id && r.kind === "category" && r.ref === "category");
  if (shared && !out.partial) await renameShared(ctx, shared.discord_id, out);
  return out;
}

// Keep the shared category named after the league.
async function renameShared(ctx, id, out) {
  const ch = (ctx.channels || []).find((c) => c.id === id);
  const want = String(ctx.c.name || "").slice(0, 100);
  if (!ch || !want || ch.name === want) return;
  const r = await call(ctx.token, `/channels/${id}`, "PATCH", { name: want });
  if (r.ok) { ch.name = want; out.renamed = want; }
  else if (!out.errors.includes(`rename: ${r.reason}`)) out.errors.push(`rename: ${r.reason}`);
}

async function forget(ctx, row) {
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/discord_objects` +
      `?community_id=eq.${ctx.community}&event_id=eq.${row.event_id}` +
      `&kind=eq.${encodeURIComponent(row.kind)}&ref=eq.${encodeURIComponent(row.ref)}`, {
      method: "DELETE",
      headers: { apikey: process.env.SUPABASE_SERVICE_KEY,
                 Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`, Prefer: "return=minimal" },
    });
    if (!r.ok) console.error("forget failed", row.kind, row.ref, r.status);
  } catch (e) { console.error("forget", e); }
}

/* ── results + standings ─────────────────────────────────────────────────── */

async function postResult(ctx, payload) {
  const ch = await liveChannel(ctx, "results");
  if (!payload?.teamA) throw new Error("Nothing to post.");

  const rows = (payload.players || []).slice(0, 12)
    .map((p) => `**${p.name}**${p.hero ? ` (${p.hero})` : ""} ${p.kills ?? 0}/${p.deaths ?? 0}/${p.assists ?? 0}`)
    .join("\n");
  // Who called it. Best effort: a result without its prediction line is still
  // a result, so any failure here is logged and the post goes out without it.
  let calls = null;
  try { calls = await predictionLine(ctx, payload); } catch (e) { console.error("prediction line", e); }
  const embed = {
    title: `${payload.teamA} ${payload.scoreA ?? ""} — ${payload.scoreB ?? ""} ${payload.teamB}`,
    color: 0x3d7bff,
    description: (payload.map ? `**${payload.map}**\n` : "") + (rows
      ? `-# K/D/A\n${rows}` : "_No player stats recorded._")
      + (calls ? `\n\n${calls}` : ""),
    footer: { text: payload.tag || ctx.ev.weekend_label || "" },
  };
  const r = await call(ctx.token, `/channels/${ch}/messages`, "POST",
    { embeds: [embed], allowed_mentions: { parse: [] } });
  if (!r.ok) throw new Error(`Couldn't post the result — ${r.reason}`);
  return { ok: true };
}

// The champion post. Everything is read from the board and the banked stats
// rather than taken from the caller, so a re-post always says the same thing.
// It edits its earlier message if there is one (an edit doesn't ping again).
async function postChampion(ctx) {
  const ch = await liveChannel(ctx, "results");
  const [row] = await sb(`/rest/v1/community_kv?community_id=eq.${ctx.community}` +
    `&k=eq.${encodeURIComponent("volt-auction-v2::" + ctx.eventId)}&shared=eq.true&user_id=is.null&select=val`);
  const board = typeof row?.val === "string" ? JSON.parse(row.val) : row?.val;
  const t = board?.tournament;
  if (!t) throw new Error("There's no tournament on the board.");
  // The decider: the grand final, else the last match of a single-elim bracket.
  const last = t.format === "single" && t.rounds?.length ? t.rounds[t.rounds.length - 1]?.[0] : null;
  const fin = t.final?.done && t.final.winner ? t.final : last?.done && last.winner ? last : null;
  if (!fin) throw new Error("The final hasn't been decided yet.");
  const team = (id) => (board.teams || []).find((x) => x.id === id);
  const champ = team(fin.winner);
  const runner = team(fin.winner === fin.teamA ? fin.teamB : fin.teamA);
  if (!champ) throw new Error("Couldn't find the winning team on the board.");

  // Series score from the maps, read from the champion's side.
  const maps = (Array.isArray(fin.maps) ? fin.maps : []).filter((m) => m && m.a != null && m.b != null);
  const champIsA = fin.winner === fin.teamA;
  const mine = (m) => (champIsA ? [m.a, m.b] : [m.b, m.a]);
  const won = maps.filter((m) => { const [x, y] = mine(m); return x > y; }).length;
  const score = fin.forfeit ? "by forfeit"
    : maps.length > 1 ? `${won}–${maps.length - won}`
    : maps.length === 1 ? mine(maps[0]).join("–") : "";
  const mapLines = maps.length > 1 ? maps.map((m, i) => {
    const [x, y] = mine(m);
    return `Map ${i + 1}: **${x}–${y}** ${x > y ? champ.name : runner?.name || "them"}`;
  }).join("\n") : "";

  // Roster: the drafted players plus the captain (the board stores roster as
  // id strings or {id} objects), plus any sub who played for them.
  const ids = new Set((champ.roster || []).map((p) => (typeof p === "string" ? p : p?.id)).filter(Boolean));
  if (champ.captainUserId) ids.add(champ.captainUserId);
  const results = await sb(`/rest/v1/match_results?event_id=eq.${ctx.eventId}` +
    `&select=user_id,match_label,team_won,points_computed,stat_payload`) || [];
  for (const r of results) if (r.user_id && r.stat_payload?.teamId === champ.id) ids.add(r.user_id);
  const list = [...ids].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const [us, contacts] = list.length ? await Promise.all([
    sb(`/rest/v1/users?id=in.(${list.join(",")})&select=id,display_name`),
    sb(`/rest/v1/player_contacts?community_id=eq.${ctx.community}&user_id=in.(${list.join(",")})` +
       `&discord_user_id=not.is.null&select=user_id,discord_user_id`),
  ]) : [[], []];
  const nameOf = Object.fromEntries((us || []).map((u) => [u.id, u.display_name]));
  for (const p of board.players || []) if (p?.id && !nameOf[p.id] && p.name) nameOf[p.id] = p.name;
  const dc = Object.fromEntries((contacts || []).map((c) => [c.user_id, c.discord_user_id]));
  // A player who never linked Discord can still be tagged if the username on
  // their profile is in the server. Usernames are unique, so only an exact
  // username match counts (nicknames aren't). Best effort: no match, no tag.
  const unlinked = list.filter((id) => !dc[id]);
  if (unlinked.length) {
    try {
      const profs = await sb(`/rest/v1/player_profiles?user_id=in.(${unlinked.join(",")})&discord=not.is.null&select=user_id,discord`);
      for (const p of profs || []) {
        const handle = String(p.discord || "").trim().replace(/^@/, "").replace(/#\d{4}$/, "").toLowerCase();
        if (!handle) continue;
        const s = await call(ctx.token, `/guilds/${ctx.guild}/members/search?query=${encodeURIComponent(handle)}&limit=10`, "GET");
        const hit = (Array.isArray(s.body) ? s.body : []).find((m) => String(m.user?.username || "").toLowerCase() === handle);
        if (!hit?.user?.id) continue;
        dc[p.user_id] = hit.user.id;
        // Keep the link, so DMs and later posts reach them too. Only fills an
        // empty link; never overwrites one the player made themselves.
        await fetch(`${process.env.SUPABASE_URL}/rest/v1/player_contacts?community_id=eq.${ctx.community}` +
          `&user_id=eq.${p.user_id}&discord_user_id=is.null`, {
          method: "PATCH",
          headers: { apikey: process.env.SUPABASE_SERVICE_KEY,
                     Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
                     "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ discord_user_id: hit.user.id }),
        }).catch((e) => console.error("champion: save link", e));
      }
    } catch (e) { console.error("champion: profile lookup", e); }
  }
  const roster = list.map((id) => ({ id, name: nameOf[id] || "Player", dc: dc[id] || null,
    cap: id === champ.captainUserId }))
    .sort((a, b) => (b.cap - a.cap) || a.name.localeCompare(b.name));

  // Dota: MVP is the Leaderboard's "Best players" score (bestScores in
  // tournament.jsx, change them together): per game
  //   (kills + assists/2 - deaths/2) x 80 / the game's total kills, +5 for a win,
  // averaged over games played. Top support is the most assists a game.
  const games = {};
  for (const r of results) {
    const sp = r.stat_payload || {};
    const k = Number(sp.k || 0), d = Number(sp.d || 0), as = Number(sp.a || 0);
    const g = (games[r.match_label] ||= { teams: {}, lines: [] });
    const tm = (g.teams[sp.teamId || sp.team || String(r.team_won)] ||= { k: 0, d: 0 });
    tm.k += k; tm.d += d;
    if (k || d || as) g.lines.push({ key: r.user_id || sp.name || "Player", name: sp.name || "Player", k, d, a: as, won: r.team_won });
  }
  const by = {};
  for (const g of Object.values(games)) {
    const [x, y] = Object.values(g.teams);
    const total = Math.max(x?.k || 0, y?.d || 0) + Math.max(y?.k || 0, x?.d || 0);
    const scale = total > 0 ? 80 / total : 1;
    for (const l of g.lines) {
      const o = (by[l.key] ||= { key: l.key, name: l.name, k: 0, d: 0, a: 0, n: 0, sum: 0 });
      o.k += l.k; o.d += l.d; o.a += l.a; o.n++;
      o.sum += (l.k + l.a / 2 - l.d / 2) * scale + (l.won ? 5 : 0);
    }
  }
  // Prefer the profile name (or the board's) over the one typed into the report.
  for (const o of Object.values(by)) if (nameOf[o.key]) o.name = nameOf[o.key];
  const avgs = Object.values(by).map((x) => ({ name: x.name, n: x.n, k: x.k / x.n, d: x.d / x.n, a: x.a / x.n, s: x.sum / x.n }));
  const f1 = (v) => (Math.round(v * 10) / 10).toFixed(1);
  const mvp = [...avgs].sort((x, y) => y.s - x.s || x.d - y.d)[0] || null;
  const sup = [...avgs].sort((x, y) => y.a - x.a || x.d - y.d)[0] || null;

  const label = ctx.ev.weekend_label || "the tournament";
  const tag = (p) => (p.dc ? `<@${p.dc}>` : `**${p.name}**`) + (p.cap ? " (captain)" : "");
  const embed = {
    title: `🏆 ${champ.name} win ${label}!`,
    color: 0xffd166,
    description: [
      runner ? `Beat **${runner.name}** ${score} in the final.` : "",
      mapLines,
      "",
      `**Champions**\n${roster.map(tag).join("\n")}`,
      "",
      mvp ? `⭐ **MVP:** ${mvp.name} (score ${f1(mvp.s)} over ${mvp.n} game${mvp.n === 1 ? "" : "s"}, ${f1(mvp.k)} kills a game)` : "",
      sup && sup.a > 0 ? `🛡️ **Top support:** ${sup.name} (${f1(sup.a)} assists a game)` : "",
    ].join("\n").replace(/\n{3,}/g, "\n\n").trim(),
    footer: { text: `${label} · GGs to every team` },
  };
  const pings = roster.filter((p) => p.dc).map((p) => p.dc);
  const payload = {
    content: `🎉 Congratulations ${pings.length ? pings.map((d) => `<@${d}>`).join(" ") : `**${champ.name}**`}!`,
    embeds: [embed],
    allowed_mentions: { users: pings.slice(0, 100) },
  };
  const prior = await lookup(ctx, "message", "champion");
  if (prior) {
    const upd = await call(ctx.token, `/channels/${ch}/messages/${prior}`, "PATCH", payload);
    if (upd.ok) return { ok: true, edited: true, team: champ.name };
  }
  const r = await call(ctx.token, `/channels/${ch}/messages`, "POST", payload);
  if (!r.ok) throw new Error(`Couldn't post the champions — ${r.reason}`);
  await remember(ctx, "message", "champion", r.body.id, true, { channel: ch });
  return { ok: true, edited: false, team: champ.name };
}

// Every match in a tournament, whatever the format.
function boardMatches(t) {
  if (!t) return [];
  const flat = (x) => (Array.isArray(x) ? x : []).flat().filter(Boolean);
  if (t.format === "group") return [...Object.values(t.matches || {}).flat(), ...flat(t.ko), ...flat(t.semis), ...(t.final ? [t.final] : [])];
  if (t.format === "single") return flat(t.rounds);
  return [...(Array.isArray(t.matches) ? t.matches : []), ...(t.final ? [t.final] : [])];
}

// "🔮 12 of 19 called it (63%): Nia, Axel, … Upset!" for the result post.
// The report's label ends in the fixture's id ("A vs B · 3F2K"), which finds
// the match and its picks on the board. Picks made in Discord are mentions
// (the post pings nobody); picks made on the site use the player's name.
export async function predictionLine(ctx, payload, read = sb) {
  const tail = String(payload?.label || "").split(" · ").pop();
  if (!tail || tail === payload?.label || !payload?.winnerName) return null;
  const [row] = await read(`/rest/v1/community_kv?community_id=eq.${ctx.community}` +
    `&k=eq.${encodeURIComponent("volt-auction-v2::" + ctx.eventId)}&shared=eq.true&user_id=is.null&select=val`);
  const board = typeof row?.val === "string" ? JSON.parse(row.val) : row?.val;
  if (!board?.tournament) return null;
  const nameOf = (id) => (board.teams || []).find((t) => t.id === id)?.name;
  const pair = new Set([payload.teamA, payload.teamB]);
  const m = boardMatches(board.tournament).find((x) => String(x.id).slice(-4).toUpperCase() === tail.toUpperCase()
    && pair.has(nameOf(x.teamA)) && pair.has(nameOf(x.teamB)));
  if (!m) return null;
  const votes = Object.entries(m.votes && typeof m.votes === "object" ? m.votes : {});
  if (!votes.length) return null;
  const won = nameOf(m.teamA) === payload.winnerName ? "a" : nameOf(m.teamB) === payload.winnerName ? "b" : null;
  if (!won) return null;
  const right = votes.filter(([, v]) => v?.side === won).map(([k]) => k);
  const pct = Math.round((right.length / votes.length) * 100);

  const site = right.filter((k) => !k.startsWith("dc:"));
  const us = site.length ? await read(`/rest/v1/users?id=in.(${site.join(",")})&select=id,display_name`) : [];
  const names = Object.fromEntries((us || []).map((u) => [u.id, u.display_name]));
  const shown = right.slice(0, 12).map((k) => (k.startsWith("dc:") ? `<@${k.slice(3)}>` : names[k] || "a player"));
  const more = right.length - shown.length;
  // Under 25% of at least 5 picks is an upset, and those picks score double
  // on the prediction board (same rule as volt_pred_standings).
  const other = won === "a" ? nameOf(m.teamB) : nameOf(m.teamA);
  const upset = votes.length >= 5 && right.length / votes.length < 0.25
    ? ` Upset: most picked ${other}, so these picks count double.`
    : pct < 40 ? ` Most picked ${other}.` : "";
  if (!right.length) return `🔮 **Nobody called it.** All ${votes.length} picks were on ${won === "a" ? nameOf(m.teamB) : nameOf(m.teamA)}.`;
  return `🔮 **${right.length} of ${votes.length}** called it (${pct}%).${upset}\n` +
    `-# ${shown.join(", ")}${more > 0 ? ` and ${more} more` : ""}`;
}

// Like standings, this edits one message rather than posting a new one. A
// fixtures channel that grows by a post per reschedule is a changelog, not a
// schedule — players need the current answer at a glance, not its history.
async function postFixtures(ctx) {
  const ch = await liveChannel(ctx, "fixtures");
  const f = await rpc("volt_dc_fixtures", { p_event: ctx.eventId });
  if (f?.error === "noboard") throw new Error("There's no draft board yet.");
  if (f?.error === "nofixtures") throw new Error("No fixtures have been built yet — set the format and lock the schedule first.");
  const list = f.matches || [];
  if (!list.length) throw new Error("The schedule is empty.");

  // Group by the day a match is actually played, not by round.
  //
  // Rounds are a bracket concept: "Matchday 1" happily contained both Saturday
  // and Sunday games, which is exactly the thing a player scanning for their
  // own fixture gets wrong. Unscheduled matches fall into their own group at
  // the end rather than being silently attached to a day.
  const dayKey = (m) => (m.at ? new Date(m.at).toISOString().slice(0, 10) : "tba");
  const groups = new Map();
  for (const m of list) {
    const k = dayKey(m);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const keys = [...groups.keys()].sort((a, b) => (a === "tba" ? 1 : b === "tba" ? -1 : a < b ? -1 : 1));

  const dayName = (k) => {
    if (k === "tba") return "Time to be confirmed";
    const d = new Date(k + "T12:00:00Z");
    return d.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });
  };

  const blocks = keys.map((k) => {
    const rows = groups.get(k)
      .sort((a, b) => (a.at || "").localeCompare(b.at || ""))
      .map((m) => {
        if (m.done) {
          return `~~${m.a}  vs  ${m.b}~~\n**${m.winner || "Result in"}** won`;
        }
        // <t:unix:t> is the local clock time for each reader — the whole reason
        // this lives in Discord rather than on the site.
        const when = m.at ? `<t:${Math.floor(new Date(m.at).getTime() / 1000)}:t>` : "time TBA";
        return `**${m.a}**  vs  **${m.b}**\n${when}${m.bo ? `  ·  Bo${m.bo}` : ""}`;
      });
    return `### ${dayName(k)}\n\n${rows.join("\n\n")}`;
  });

  const header = `# Fixtures — ${f.tag || ctx.ev.weekend_label || "Tournament"}`;
  const body = [header, "", blocks.join("\n\n"), "",
    "-# Times shown in your own timezone. Be in voice ten minutes before yours."].join("\n");

  // Plain content, not an embed: Discord renders embed text a size smaller and
  // shrinks the headings with it, which is what made this cramped. Fall back to
  // an embed only if a long schedule would breach the 2000-character limit.
  const useEmbed = body.length > 1900;
  const payload = useEmbed
    ? { embeds: [{ description: body.slice(0, 4000), color: 0x3d7bff }] }
    : { content: body };

  // Ping the player role so the schedule actually reaches people.
  if (ctx.c.discord_role_id) {
    const ping = `<@&${ctx.c.discord_role_id}>`;
    if (useEmbed) payload.content = ping;
    else payload.content = `${ping}\n\n${body}`.slice(0, 1990);
    payload.allowed_mentions = { parse: [], roles: [ctx.c.discord_role_id] };
  } else {
    payload.allowed_mentions = { parse: [] };
  }

  const prior = await lookup(ctx, "message", "fixtures");
  if (prior) {
    const upd = await call(ctx.token, `/channels/${ch}/messages/${prior}`, "PATCH", payload);
    if (upd.ok) return { ok: true, edited: true, matches: list.length };
    // Deleted by hand — fall through and post a fresh one.
  }
  const r = await call(ctx.token, `/channels/${ch}/messages`, "POST", payload);
  if (!r.ok) throw new Error(`Couldn't post fixtures — ${r.reason}`);
  await remember(ctx, "message", "fixtures", r.body.id, false, { channel: ch });
  return { ok: true, edited: false, matches: list.length };
}

async function postStandings(ctx) {
  const ch = await liveChannel(ctx, "standings");
  // Two rankings of the same players, fetched separately so each is sorted and
  // cut by its own metric — taking one list and re-sorting it in JS would show
  // the top 25 by performance re-ordered by points, which isn't the top 25 by points.
  // Dota: kills a game, and a support board on assists a game.
  const byPerf = await rpc("volt_dc_leaderboard", { p_guild: ctx.guild, p_sort: "kills" });
  const byPts = await rpc("volt_dc_leaderboard", { p_guild: ctx.guild, p_sort: "assists" });
  if (byPerf?.error || byPts?.error) throw new Error("Couldn't read the leaderboard.");
  if (!byPerf?.length) throw new Error("No games recorded yet.");

  const medal = ["🥇", "🥈", "🥉"];
  // Whichever metric a section ranks by is printed first — showing points under
  // a performance-ordered list is what made the old post look unsorted.
  const f1 = (v) => (Math.round(Number(v || 0) * 10) / 10).toFixed(1);
  const list = (rows, key) => rows.slice(0, 10).map((r, i) =>
    `${medal[i] || `\`${String(i + 1).padStart(2)}\``} **${r.name}** — ` +
    `${f1(key === "kills" ? r.avgK : r.avgA)} ${key} a game · ${f1(r.avgK)}/${f1(r.avgD)}/${f1(r.avgA)}` +
    ` (${r.played})`).join("\n");

  const body = [
    "### ◈ Top kills",
    "-# Kills a game; fewer deaths breaks a tie. K/D/A are per-game averages, games played in brackets.",
    list(byPerf, "kills"),
    "",
    "### ◈ Support board",
    "-# Assists a game",
    list(byPts, "assists"),
  ].join("\n");

  // Plain text, not an embed: embeds render a size down and shrink the section
  // headings with them. Falls back only if it would breach the 2000 limit.
  const header = `# Season standings — ${ctx.ev.weekend_label || ctx.c.name}`;
  const full = `${header}\n\n${body}\n\n-# Matches played in brackets. Updates after every reported result.`;
  const payload = full.length > 1900
    ? { content: header, embeds: [{ description: body.slice(0, 4000), color: 0xf5c453 }],
        allowed_mentions: { parse: [] } }
    : { content: full, allowed_mentions: { parse: [] } };

  // Edit the same message rather than posting a new one each time: a standings
  // channel that grows by one post per match becomes a scroll, not a scoreboard.
  const prior = await lookup(ctx, "message", "standings");
  if (prior) {
    const upd = await call(ctx.token, `/channels/${ch}/messages/${prior}`, "PATCH", payload);
    if (upd.ok) return { ok: true, edited: true };
    // Message was deleted by hand — fall through and post a fresh one.
  }
  const r = await call(ctx.token, `/channels/${ch}/messages`, "POST", payload);
  if (!r.ok) throw new Error(`Couldn't post standings — ${r.reason}`);
  await remember(ctx, "message", "standings", r.body.id, false, { channel: ch });
  return { ok: true, edited: false };
}

/* ── helpers ─────────────────────────────────────────────────────────────── */

// Create if missing, adopt if a channel of that name already exists, and record
// the ID either way. The registry is checked first so a rename in Discord
// doesn't cause a duplicate.
async function ensureChannel(ctx, spec, out) {
  if (outOfTime(ctx, out)) return null;
  const kind = kindOf(spec.type);
  const want = spec.type === 2 || spec.type === 4 ? spec.name : slug(spec.name);

  // Registry first, then the live channel list — both already in memory, so a
  // reused channel costs zero API calls.
  const known = fromRegistry(ctx, kind, spec.ref);
  if (known && ctx.channels.some((x) => x.id === known)) {
    out.reused.push(spec.name);
    return known;
  }
  // Tournament rooms are only adopted from their own category. A new team
  // called CHAOS used to take over last tournament's #chaos-room.
  const found = ctx.channels.find((x) => x.type === spec.type && x.name === want &&
    (!spec.eventScoped || !spec.parent_id || x.parent_id === spec.parent_id));
  if (found) {
    await remember(ctx, kind, spec.ref, found.id, spec.eventScoped, null, out);
    out.reused.push(spec.name);
    return found.id;
  }

  const body = { name: want, type: spec.type };
  if (spec.parent_id) body.parent_id = spec.parent_id;
  if (spec.topic) body.topic = spec.topic;
  if (spec.permission_overwrites) body.permission_overwrites = spec.permission_overwrites;
  // Read-only commons: members can read and react, only the bot writes.
  if (spec.readOnly) {
    body.permission_overwrites = [{ id: ctx.guild, type: 0, deny: P.SEND.toString(), allow: "0" }];
    if (ctx.me) body.permission_overwrites.push({ id: ctx.me, type: 1, allow: P.SEND.toString(), deny: "0" });
  }
  const made = await call(ctx.token, `/guilds/${ctx.guild}/channels`, "POST", body);
  if (!made.ok) { out.errors.push(`${spec.name}: ${made.reason}`); return null; }
  // Keep the in-memory list current so a later spec in the same run sees it.
  ctx.channels.push({ id: made.body.id, type: spec.type, name: want, parent_id: spec.parent_id || null });
  await remember(ctx, kind, spec.ref, made.body.id, spec.eventScoped, null, out);
  out.created.push(spec.name);
  return made.body.id;
}

// Preloaded registry lookup. A row scoped to this tournament beats a
// league-wide one, same as the query it replaces.
function fromRegistry(ctx, kind, ref) {
  const rows = (ctx.registry || []).filter((r) => r.kind === kind && r.ref === ref);
  if (!rows.length) return null;
  return (rows.find((r) => r.event_id === ctx.eventId) || rows[0]).discord_id;
}

// Everything here is idempotent, so stopping early is safe: re-running picks up
// exactly where it left off rather than duplicating what already exists.
function outOfTime(ctx, out) {
  if (!ctx.deadline || Date.now() < ctx.deadline) return false;
  out.partial = true;
  if (!out.errors.some((e) => e.startsWith("Ran out"))) {
    out.errors.push("Ran out of time — press the button again to finish the rest.");
  }
  return true;
}

const kindOf = (t) => (t === 4 ? "category" : t === 2 ? "voice" : "text");
const slug = (n) => String(n).toLowerCase().trim()
  .replace(/[^a-z0-9\-_]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 90) || "channel";
const hexToInt = (h) => { const m = /^#?([0-9a-f]{6})$/i.exec(String(h || "")); return m ? parseInt(m[1], 16) : null; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let _selfId = null;
async function selfId(token) {
  if (_selfId) return _selfId;
  const r = await call(token, "/users/@me", "GET");
  _selfId = r.ok ? r.body?.id : null;
  return _selfId;
}

// Discord ids of the league's host and moderators (those who linked Discord).
async function staffDiscordIds(ctx) {
  try {
    const users = await sb(`/rest/v1/users?community_id=eq.${ctx.community}` +
      `&role=in.(host,moderator)&select=id`);
    const ids = (users || []).map((u) => u.id);
    if (!ids.length) return [];
    const rows = await sb(`/rest/v1/player_contacts?community_id=eq.${ctx.community}` +
      `&user_id=in.(${ids.join(",")})&discord_user_id=not.is.null&select=discord_user_id`);
    return [...new Set((rows || []).map((r) => r.discord_user_id))];
  } catch (e) { console.error("staffDiscordIds", e); return []; }
}

async function listRoles(ctx) {
  const r = await call(ctx.token, `/guilds/${ctx.guild}/roles`, "GET");
  return r.ok && Array.isArray(r.body) ? r.body : [];
}

// Resolve a channel and confirm it still exists in Discord. Hosts rename and
// delete channels freely, so a stored ID is a hint, not a guarantee.
async function liveChannel(ctx, ref) {
  const id = await lookup(ctx, "text", ref);
  if (!id) throw new Error(`Run “Set up channels” first — there's no #${ref} channel yet.`);
  const still = await call(ctx.token, `/channels/${id}`, "GET");
  if (!still.ok) {
    throw new Error(`#${ref} has been deleted or the bot can't see it. Press “Set up channels” to rebuild it.`);
  }
  return id;
}

async function lookup(ctx, kind, ref) {
  const ev = ctx.eventId;
  const rows = await sb(`/rest/v1/discord_objects?community_id=eq.${ctx.community}` +
    `&kind=eq.${encodeURIComponent(kind)}&ref=eq.${encodeURIComponent(ref)}` +
    `&or=(event_id.eq.${ev},event_id.is.null)&select=discord_id,event_id`);
  if (!rows?.length) return null;
  // Prefer a row scoped to this tournament over a league-wide one.
  return (rows.find((r) => r.event_id === ev) || rows[0]).discord_id;
}

// Record what we made. A silent failure here is expensive rather than
// cosmetic: without the registry, "find or create" falls back to matching by
// name, and posted standings/fixtures messages can never be found again to be
// edited in place. So the error is surfaced, not swallowed.
async function remember(ctx, kind, ref, id, eventScoped, meta, out) {
  try {
    const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/discord_objects` +
      `?on_conflict=community_id,event_id,kind,ref`, {
      method: "POST",
      headers: {
        apikey: process.env.SUPABASE_SERVICE_KEY,
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify({ community_id: ctx.community, event_id: eventScoped ? ctx.eventId : null,
                             kind, ref, discord_id: id, meta: meta || null }),
    });
    if (!r.ok) {
      const txt = await r.text().catch(() => "");
      console.error("remember failed", kind, ref, r.status, txt);
      if (out && !out.errors.some((e) => e.startsWith("Couldn't record"))) {
        out.errors.push("Couldn't record what was created — re-running may duplicate channels.");
      }
    }
  } catch (e) { console.error("remember", e); }
}

async function call(token, path, method, body) {
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: `Bot ${token}`, "Content-Type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (r.status === 429) {
    const retry = Number(r.headers.get("retry-after") || 1);
    await sleep(retry * 1000 + 250);
    return call(token, path, method, body);
  }
  if (!r.ok) {
    let reason = `http ${r.status}`;
    try {
      const j = await r.json();
      if (j?.code === 50013) reason = "missing permissions — the bot needs Manage Channels and Manage Roles, and its role must sit above the team roles";
      else if (j?.code === 30013) reason = "this server has hit Discord's 500-channel limit";
      else reason = j?.message || reason;
    } catch { /* keep status */ }
    return { ok: false, reason };
  }
  const text = await r.text();
  return { ok: true, body: text ? JSON.parse(text) : {} };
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

async function sb(path) {
  const r = await fetch(process.env.SUPABASE_URL + path, {
    headers: { apikey: process.env.SUPABASE_SERVICE_KEY,
               Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}` },
  });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${await r.text()}`);
  return r.json();
}

async function rpc(fn, args) {
  const r = await fetch(`${process.env.SUPABASE_URL}/rest/v1/rpc/${fn}`, {
    method: "POST",
    headers: { apikey: process.env.SUPABASE_SERVICE_KEY,
               Authorization: `Bearer ${process.env.SUPABASE_SERVICE_KEY}`,
               "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!r.ok) throw new Error(`supabase ${r.status}: ${await r.text()}`);
  return r.json();
}
