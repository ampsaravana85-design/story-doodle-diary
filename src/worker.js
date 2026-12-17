// Story doodle diary on Cloudflare: live rooms joined with a room code,
// and Paatti's AI (Workers AI).
//
//   POST /api/rooms                 makes a new room, returns {code, token}
//   GET  /api/rooms/<CODE>/ws       WebSocket into that room (two players at most)
//   POST /api/paatti                runs one AI task: {task, prompt} -> {data}
//   everything else                 the page in ./public (served by Cloudflare)
//
// Each room is one Durable Object, named by its code. It keeps the two
// players' names, the title and each player's lines, checks that every line
// is in that player's turn, and sends the room to both screens whenever
// something changes. Rooms delete themselves 24 hours after they were last used.

import { DurableObject } from "cloudflare:workers";

const MAX_LINES = 20;
const MAX_TEXT = 160;
const MAX_TITLE = 60;
const MAX_NAME = 16;
const KEEP_MS = 24 * 60 * 60 * 1000;
// no 0/O, 1/I/L: easy for children to read out and type
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function newCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => ALPHABET[b % ALPHABET.length]).join("");
}

function cleanName(v) {
  return String(v || "").replace(/[\u0000-\u001f\u007f​-‏‪-‮]/g, "").trim().slice(0, MAX_NAME);
}

// What one player may store: their own lines only (player A writes lines 1, 3, 5…, player B lines 2, 4, 6…)
function cleanGame(g, seat) {
  if (!g || typeof g !== "object") return null;
  const odd = seat === "a" ? 1 : 0;
  const seen = new Set();
  const lines = (Array.isArray(g.lines) ? g.lines : [])
    .filter(l => l && Number.isInteger(l.n) && l.n >= 1 && l.n <= MAX_LINES && l.n % 2 === odd && typeof l.t === "string" && !seen.has(l.n) && seen.add(l.n))
    .slice(0, MAX_LINES / 2)
    .map(l => ({ n: l.n, t: l.t.slice(0, MAX_TEXT) }));
  return {
    begun: !!g.begun,
    title: seat === "a" ? String(g.title || "").slice(0, MAX_TITLE) : "",
    done: !!g.done,
    typing: !!g.typing,
    lines,
  };
}

// ---------- Paatti's AI (Workers AI) ----------
// Change these to try other models from the Workers AI catalog.
const MODEL_SMALL = "@cf/meta/llama-3.1-8b-instruct";          // quick jobs: Paatti's next line, word swaps
const MODEL_BIG = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";  // careful jobs: the writing check, the comic
const AI_TASKS = {
  line:  { model: MODEL_SMALL, max_tokens: 200,  temperature: 0.9 },
  words: { model: MODEL_SMALL, max_tokens: 700,  temperature: 0.5 },
  board: { model: MODEL_BIG,   max_tokens: 1600, temperature: 0.7 },
  check: { model: MODEL_BIG,   max_tokens: 1200, temperature: 0.1 },
};
const SYSTEM = "You help children aged 8 to 12 write stories. Everything you write must be kind, simple and safe for children. " +
  "Reply with exactly one JSON object and nothing else: no explanation, no markdown, no code fences.";
// words that must never reach a child; a reply containing one is thrown away and the page uses its backup
const UNSAFE = /\b(kill(s|ed|ing)?|blood(y)?|dead|death|die[sd]?|murder\w*|gun(s)?|knife|knives|stab\w*|shoot\w*|weapon\w*|sex\w*|naked|drunk|beer|drugs?|suicide|hell|damn|stupid|idiot|shut up|hate)\b/i;

// a few requests per visitor, so one person can't use up the day's free AI (best effort, per server)
const hits = new Map();
function tooMany(ip) {
  const now = Date.now(), h = hits.get(ip);
  if (!h || now - h.t > 10 * 60 * 1000) { hits.set(ip, { t: now, n: 1 }); return false; }
  h.n++;
  if (hits.size > 5000) hits.clear();
  return h.n > 80;
}

function findJSON(text) {
  if (text && typeof text === "object") return text;
  const s = String(text || "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  const body = s.slice(a, b + 1);
  for (const t of [body, body.replace(/,\s*([}\]])/g, "$1")]) {
    try { const v = JSON.parse(t); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch (e) {}
  }
  return null;
}

async function runAI(env, task, prompt) {
  const cfg = AI_TASKS[task];
  const models = cfg.model === MODEL_BIG ? [MODEL_BIG, MODEL_SMALL] : [cfg.model];
  let lastError = null;
  for (const model of models) {
    try {
      const out = await env.AI.run(model, {
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
        max_tokens: cfg.max_tokens,
        temperature: cfg.temperature,
      });
      const data = findJSON(out && out.response !== undefined ? out.response : out);
      if (data) return { data };
    } catch (e) {
      lastError = e;
      // the day's free allowance is used up: no point trying another model
      if (/4006|daily free|neurons|quota|limit/i.test(String(e && e.message))) return { tired: true };
    }
  }
  return { error: lastError ? "ai failed" : "no json" };
}

async function paatti(request, env) {
  if (request.method !== "POST") return json({ error: "use POST" }, 405);
  if (!env.AI) return json({ error: "Workers AI is not connected" }, 503);
  const ip = request.headers.get("CF-Connecting-IP") || "local";
  if (tooMany(ip)) return json({ error: "tired" }, 429);
  const raw = await request.text();
  if (raw.length > 20000) return json({ error: "too big" }, 413);
  let body;
  try { body = JSON.parse(raw); } catch (e) { return json({ error: "bad json" }, 400); }
  const task = String(body.task || "");
  const prompt = String(body.prompt || "");
  if (!AI_TASKS[task] || !prompt || prompt.length > 12000) return json({ error: "bad request" }, 400);
  const r = await runAI(env, task, prompt);
  if (r.tired) return json({ error: "tired" }, 429);
  if (!r.data) return json({ error: r.error }, 502);
  if (task !== "check" && UNSAFE.test(JSON.stringify(r.data))) return json({ error: "unsafe" }, 422);
  return json({ data: r.data });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/paatti") return paatti(request, env);

    if (url.pathname === "/api/rooms") {
      if (request.method !== "POST") return json({ error: "use POST" }, 405);
      let name = "";
      try { name = cleanName((await request.json()).name); } catch (e) {}
      for (let i = 0; i < 8; i++) {
        const code = newCode();
        const stub = env.ROOMS.get(env.ROOMS.idFromName(code));
        const r = await stub.fetch("https://room/claim", { method: "POST", body: JSON.stringify({ name }) });
        if (r.status === 200) return json({ code, token: (await r.json()).token });
      }
      return json({ error: "busy" }, 503);
    }

    const m = url.pathname.match(/^\/api\/rooms\/([A-Za-z0-9]{6})\/ws$/);
    if (m) {
      const code = m[1].toUpperCase();
      if (!CODE_RE.test(code)) return json({ error: "bad code" }, 400);
      if ((request.headers.get("Upgrade") || "").toLowerCase() !== "websocket") return json({ error: "expected a WebSocket" }, 426);
      return env.ROOMS.get(env.ROOMS.idFromName(code)).fetch(request);
    }

    return new Response("Not found", { status: 404 });
  },
};

export class StoryRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    // the page sends "ping" every 30 seconds so the connection stays open;
    // this answers without waking the room up
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request) {
    const url = new URL(request.url);

    // a new room: seat A is kept for the child who made it
    if (url.pathname === "/claim") {
      if (await this.ctx.storage.get("room")) return json({ error: "taken" }, 409);
      let name = "";
      try { name = cleanName((await request.json()).name); } catch (e) {}
      const token = crypto.randomUUID();
      await this.ctx.storage.put("room", { made: Date.now(), seats: { a: { name: name || "A friend", token, game: null } } });
      await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
      return json({ token });
    }

    // a player connecting: reclaim a seat with its token, or take the free seat
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    const room = await this.ctx.storage.get("room");
    const token = String(url.searchParams.get("token") || "").slice(0, 64);
    const name = cleanName(url.searchParams.get("name"));
    let seat = null;
    let error = null;
    if (!room) error = "no-room";
    else {
      for (const s of ["a", "b"]) if (token && room.seats[s] && room.seats[s].token === token) seat = s;
      if (!seat) {
        if (!room.seats.b) {
          seat = "b";
          room.seats.b = { name: name || "A friend", token: crypto.randomUUID(), game: null };
        } else error = "full";
      }
    }

    if (error) {
      // tell the page why, then hang up
      server.accept();
      server.send(JSON.stringify({ type: "error", reason: error }));
      server.close(4000, error);
      return new Response(null, { status: 101, webSocket: client });
    }

    if (name) room.seats[seat].name = name;
    // the same player on a reloaded page: close the old connection
    for (const old of this.ctx.getWebSockets(seat)) { try { old.close(4001, "replaced"); } catch (e) {} }
    this.ctx.acceptWebSocket(server, [seat]);
    server.serializeAttachment({ seat });
    await this.ctx.storage.put("room", room);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    server.send(JSON.stringify({ type: "welcome", seat, token: room.seats[seat].token }));
    this.broadcast(room);
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string" || message.length > 20000) return;
    let m;
    try { m = JSON.parse(message); } catch (e) { return; }
    const seat = (ws.deserializeAttachment() || {}).seat;
    const room = await this.ctx.storage.get("room");
    if (!seat || !room || !room.seats[seat]) return;

    if (m.type === "state") {
      room.seats[seat].game = cleanGame(m.game, seat);
      const n = cleanName(m.name);
      if (n) room.seats[seat].name = n;
    } else if (m.type === "leave") {
      // frees the seat, so another friend can join with the same code
      delete room.seats[seat];
      try { ws.close(1000, "left"); } catch (e) {}
    } else return;

    await this.ctx.storage.put("room", room);
    await this.ctx.storage.setAlarm(Date.now() + KEEP_MS);
    this.broadcast(room);
  }

  async webSocketClose(ws, code) {
    try { ws.close(code === 1005 ? 1000 : code, "closed"); } catch (e) {}
    const room = await this.ctx.storage.get("room");
    if (room) this.broadcast(room);
  }

  async webSocketError() {
    const room = await this.ctx.storage.get("room");
    if (room) this.broadcast(room);
  }

  // 24 hours without use: the room and its story are deleted
  async alarm() {
    for (const ws of this.ctx.getWebSockets()) { try { ws.close(4002, "expired"); } catch (e) {} }
    await this.ctx.storage.deleteAll();
  }

  broadcast(room) {
    const open = this.ctx.getWebSockets().filter(ws => ws.readyState === 1);
    const here = s => open.some(ws => (ws.deserializeAttachment() || {}).seat === s);
    const view = s => room.seats[s] ? { name: room.seats[s].name, here: here(s), game: room.seats[s].game } : null;
    const msg = JSON.stringify({ type: "room", seats: { a: view("a"), b: view("b") } });
    for (const ws of open) { try { ws.send(msg); } catch (e) {} }
  }
}
