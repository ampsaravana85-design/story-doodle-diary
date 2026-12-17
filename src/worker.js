// Story doodle diary on Cloudflare: live rooms joined with a room code,
// and Paatti's AI (Workers AI).
//
//   POST /api/rooms                 makes a new room, returns {code, token}
//   GET  /api/rooms/<CODE>/ws       WebSocket into that room (two players at most)
//   POST /api/paatti                runs one AI task: {task, prompt} -> {data, model}
//   GET  /api/paatti/health         tests every AI model and shows which ones work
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

// =====================================================================================
//  PAATTI'S AI  (Cloudflare Workers AI, free plan: 10,000 "neurons" a day, reset 00:00 UTC)
// =====================================================================================
//
//  WHAT EACH JOB USES
//  Every job has a ranked list of models. The Worker tries the first one; if it fails,
//  is too slow, or its answer is poor, it moves on to the next. The page only falls back
//  to Paatti's built-in notebook and rules when every model on the list has failed.
//
//  Models were chosen from https://developers.cloudflare.com/workers-ai/models/
//  (checked 17 Dec 2026). Only models that work on the FREE plan are listed:
//  the "paid plan required" ones (Kimi, GLM-5.x, DeepSeek V4, Inkling) are left out.
//
//  | Model                          | Size            | JSON mode      | $ per M tokens in/out | Grammar | Story lines |
//  |--------------------------------|-----------------|----------------|-----------------------|---------|-------------|
//  | mistral-small-3.1-24b-instruct | 24B             | guided_json    | 0.351 / 0.555         | ★★★★★   | ★★★★        |
//  | llama-3.3-70b-instruct-fp8-fast| 70B             | response_format| 0.293 / 2.253         | ★★★★★   | ★★★★        |
//  | gpt-oss-20b                    | 20B, reasoning  | response_format| 0.200 / 0.300         | ★★★★    | ★★★         |
//  | granite-4.0-h-micro            | small           | response_format| 0.017 / 0.112         | ★★★     | ★★★         |
//  | llama-3.2-3b-instruct          | 3B              | (prompt only)  | 0.051 / 0.335         | ★★      | ★★          |
//  Stars are my judgement for this app, not Cloudflare's ratings: Cloudflare publishes no
//  quality scores. Prices are from Cloudflare's pricing page; on the free plan they only
//  show how fast each model uses up the 10,000 daily neurons.
//
//  Taken off the lists on 17 Dec 2026 (after a test on the live site):
//   • gemma-4-26b-a4b-it: gave an empty reply after ~4.5 s every time, so each Paatti line
//     waited for it to fail. It is still in MODEL_INFO; put it back on a list only if the
//     health page shows it green.
//   • qwen3-30b-a3b-fp8: retired by Cloudflare on 2026-11-20 (error 5028).
//
//  Use per story (measured 17 Dec 2026, 10 Paatti lines + check + comic + word swap):
//  about 9,100 tokens ≈ 310 neurons before the shorter Paatti prompt, about 7,100 tokens
//  ≈ 250 neurons after it, so the free allowance covers roughly 40 stories a day.
//  Exact numbers: see "TOKEN COUNTS" below.
//
//  TOKEN COUNTS
//   Every AI request writes one line to the Logs, for example
//     [paatti] tokens line: in 412, out 38 (mistral-small-3.1-24b-instruct)
//   Tokens of models that failed or were skipped are counted too ("wasted"). The reply to
//   the page also carries "usage": { in, out, wasted_in, wasted_out }.
//
//  HOW TO CHANGE THE MODELS (two ways)
//   1. No code: in the Cloudflare dashboard open Workers & Pages → story-doodle-diary →
//      Settings → Variables and Secrets → Add, type "Text", and give a comma-separated
//      list of model IDs. Names: MODELS_LINE, MODELS_CHECK, MODELS_BOARD, MODELS_WORDS.
//      Example: MODELS_LINE = @cf/ibm-granite/granite-4.0-h-micro,@cf/mistralai/mistral-small-3.1-24b-instruct
//      Press Deploy. This list replaces the one below for that job.
//   2. In this file: change the order in CHAINS below, then commit on GitHub.
//   A model not in MODEL_INFO still works: it is just asked without JSON mode.
//
//  HOW TO SEE WHAT IS HAPPENING
//   • Open  https://<your-site>/api/paatti/health  in a browser. It sends one tiny test
//     to every model on every list and shows which ones work, how long they took and
//     what they said. (It uses a few hundred neurons, so it can be run once a minute.)
//   • Every AI reply tells the page which model answered ("model" in the reply).
//   • Every fallback is written to the Worker's log: Workers & Pages →
//     story-doodle-diary → Logs (logging is switched on in wrangler.toml).
//
//  WHAT TO DO WHEN…
//   • A model is removed by Cloudflare (error mentions "No such model" / 5007 / 404):
//     nothing breaks, the next model is used. Remove it from the list when convenient.
//   • The health page shows every model failing with "Authentication" or 10000:
//     Workers AI is not enabled for the account. Open "AI" → "Workers AI" in the
//     dashboard once and accept the terms, then redeploy.
//   • Every model fails with 4006 / "daily free allocation": the 10,000 neurons are
//     used up. Paatti uses her notebook until 00:00 UTC. To get more, move the account
//     to Workers Paid ($5 a month, then $0.011 per 1,000 neurons) or put cheaper models first.
//   • Answers are slow (the page waits 25 s for a line, 50 s for the check and comic):
//     put a faster model first. mistral-small and granite are the quickest (about 1 s).
//     Check the health page: a red model at the top of a list makes every request wait.
//   • Paatti's lines ignore what the child wrote: the line check below already
//     skips a reply that shares no word or name with the child's last two lines.
//     If it still happens, put mistral-small or llama-3.3-70b first in MODELS_LINE.
//   • The day's neurons run out too early: look at the token lines in the Logs. Large
//     "wasted" numbers mean a model near the top of a list keeps failing: move it down.
//   • The writing check flags things that are not mistakes: put mistral-small or
//     llama-3.3-70b first in MODELS_CHECK (never a 3B model), and keep temperature 0.1.
//   • The writing check misses mistakes: the page's own rules still catch the common
//     ones; add the missed words to MISSPELT in public/index.html.
//   • Replies are not valid JSON: the Worker already retries without JSON mode and then
//     tries the next model. If one model keeps doing this, remove it from the list.
//   • A model says something unsuitable for children: its reply is thrown away (UNSAFE
//     below) and the next model is tried. Add words to UNSAFE if needed.
// =====================================================================================

const MODEL_INFO = {
  // json: how the model is asked for JSON. "guided_json" = Mistral style, "response_format" =
  // OpenAI style, null = the prompt asks for JSON. reasoning: the model thinks before answering
  // (slower, more tokens), so it is only used for the check.
  "@cf/mistralai/mistral-small-3.1-24b-instruct": { json: "guided_json" },
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast": { json: "response_format" },
  "@cf/google/gemma-4-26b-a4b-it": { json: null },
  "@cf/openai/gpt-oss-20b": { json: "response_format", reasoning: true },
  "@cf/ibm-granite/granite-4.0-h-micro": { json: "response_format" },
  "@cf/meta/llama-3.2-3b-instruct": { json: null },
};

// The ranked lists. First = tried first.
const CHAINS = {
  // Paatti's next line: short, creative, must follow the child. Quick and good first.
  line: ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/ibm-granite/granite-4.0-h-micro", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/openai/gpt-oss-20b", "@cf/meta/llama-3.2-3b-instruct"],
  // The writing check: careful, exact, strict JSON. Strongest first.
  check: ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/openai/gpt-oss-20b", "@cf/ibm-granite/granite-4.0-h-micro"],
  // The comic: a long JSON answer that follows the story.
  board: ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/meta/llama-3.3-70b-instruct-fp8-fast", "@cf/ibm-granite/granite-4.0-h-micro"],
  // Word swaps: other words for key words in the story.
  words: ["@cf/mistralai/mistral-small-3.1-24b-instruct", "@cf/ibm-granite/granite-4.0-h-micro", "@cf/meta/llama-3.3-70b-instruct-fp8-fast"],
};

const AI_TASKS = {
  //        tokens the answer may use, creativity (0 = exact), seconds for one model, seconds in all
  line:  { max_tokens: 220,  temperature: 0.9, perModel: 12, total: 22 },
  words: { max_tokens: 700,  temperature: 0.5, perModel: 15, total: 40 },
  board: { max_tokens: 1800, temperature: 0.7, perModel: 25, total: 45 },
  check: { max_tokens: 1400, temperature: 0.1, perModel: 25, total: 45 },
};

// The shape of each answer, given to models that support JSON mode
const SCHEMAS = {
  line: { type: "object", properties: { line: { type: "string" }, cheer: { type: "string" } }, required: ["line", "cheer"] },
  check: { type: "object", properties: { lines: { type: "array", items: { type: "object", properties: {
    n: { type: "integer" }, issues: { type: "array", items: { type: "object", properties: {
      wrong: { type: "string" }, fix: { type: "string" }, type: { type: "string", enum: ["spelling", "grammar", "capital", "punctuation"] }, tip: { type: "string" } },
      required: ["wrong", "fix", "type", "tip"] } } }, required: ["n", "issues"] } } }, required: ["lines"] },
  board: { type: "object", properties: { panels: { type: "array", items: { type: "object" } } }, required: ["panels"] },
  words: { type: "object", properties: { words: { type: "array", items: { type: "object", properties: {
    word: { type: "string" }, alts: { type: "array", items: { type: "string" } } }, required: ["word", "alts"] } } }, required: ["words"] },
};

const SYSTEM = "You help children aged 8 to 12 write stories. Everything you write must be kind, simple and safe for children. " +
  "Reply with exactly one JSON object and nothing else: no explanation, no markdown, no code fences.";
// words that must never reach a child; a reply containing one is thrown away and the next model is tried
const UNSAFE = /\b(kill(s|ed|ing)?|blood(y)?|dead|death|die[sd]?|murder\w*|gun(s)?|knife|knives|stab\w*|shoot\w*|weapon\w*|sex\w*|naked|drunk|beer|drugs?|suicide|hell|damn|stupid|idiot|shut up|hate)\b/i;

// a few requests per visitor, so one person can't use up the day's free AI (best effort, per server)
const hits = new Map();
function tooMany(ip, limit = 80) {
  const now = Date.now(), h = hits.get(ip);
  if (!h || now - h.t > 10 * 60 * 1000) { hits.set(ip, { t: now, n: 1 }); return false; }
  h.n++;
  if (hits.size > 5000) hits.clear();
  return h.n > limit;
}

function chainFor(env, task) {
  const custom = String((env && env["MODELS_" + task.toUpperCase()]) || "").split(",").map(s => s.trim()).filter(s => s.startsWith("@"));
  return custom.length ? custom : CHAINS[task];
}

// Models answer in different shapes; this finds the text in any of them
function replyText(out) {
  if (out == null) return "";
  if (typeof out === "string") return out;
  if (typeof out.response === "string") return out.response;
  if (out.response && typeof out.response === "object") return out.response;
  if (out.choices && out.choices[0]) { const c = out.choices[0]; return (c.message && (c.message.content ?? c.message.reasoning_content)) || c.text || ""; }
  if (typeof out.output_text === "string") return out.output_text;
  if (Array.isArray(out.output)) {
    const parts = [];
    for (const o of out.output) if (o && o.type === "message" && Array.isArray(o.content)) for (const c of o.content) if (c && typeof c.text === "string") parts.push(c.text);
    if (parts.length) return parts.join("\n");
  }
  return out;
}

function findJSON(text) {
  if (text && typeof text === "object") return Array.isArray(text) ? null : text;
  // drop "thinking" that some models write before the answer
  const s = String(text || "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  const a = s.indexOf("{"), b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  const body = s.slice(a, b + 1);
  for (const t of [body, body.replace(/,\s*([}\]])/g, "$1"), body.replace(/[“”]/g, '"')]) {
    try { const v = JSON.parse(t); if (v && typeof v === "object" && !Array.isArray(v)) return v; } catch (e) {}
  }
  return null;
}

// ---------- quality checks: is this answer good enough, or should the next model try? ----------
// Each returns { ok: true, data } (use it), { weak: why, data } (keep it in case nothing better
// comes, but try the next model), or { bad: why } (throw it away).
const STOP = new Set("the and was were with that this then they them their there have from into onto over just very what when where your about after before could would should said says went came back some more than even like look looked going went also because while every".split(" "));
const words = s => (String(s).toLowerCase().match(/[a-z][a-z']{2,}/g) || []).filter(w => !STOP.has(w));
const stem = w => w.replace(/'s$/, "").replace(/(ing|ed|es|s)$/, "").slice(0, 6);

const QUALITY = {
  line(data, prompt) {
    if (!data || typeof data.line !== "string") return { bad: "no line" };
    const line = data.line.trim();
    const n = line.split(/\s+/).length;
    if (n < 4 || n > 40) return { bad: `line has ${n} words` };
    if (/[{}<>\[\]]|^line\s*\d/i.test(line)) return { bad: "line looks like code" };
    const story = [...prompt.matchAll(/^\d+\. \((?:Paatti|Child)\) (.*)$/gm)].map(m => m[1].trim().toLowerCase());
    if (story.includes(line.toLowerCase())) return { bad: "repeats an earlier line" };
    const fixed = { line, cheer: typeof data.cheer === "string" ? data.cheer.trim().slice(0, 200) : "" };
    // does it follow the child? it should share a word or a name with the child's last two lines
    const kid = [...prompt.matchAll(/^\d+\. \(Child\) (.*)$/gm)].map(m => m[1]).slice(-2);
    if (!kid.length) return { ok: true, data: fixed };
    const theirs = new Set(kid.flatMap(words).map(stem));
    const shared = words(line).map(stem).filter(w => theirs.has(w));
    const title = (prompt.match(/Story title: "(.*)"/) || [])[1] || "";
    const titleShared = words(line).map(stem).filter(w => words(title).map(stem).includes(w));
    if (!shared.length && !titleShared.length) return { weak: "does not follow the child's line", data: fixed };
    return { ok: true, data: fixed };
  },
  check(data, prompt) {
    if (!data || !Array.isArray(data.lines)) return { bad: "no lines list" };
    const sentences = new Map([...prompt.matchAll(/^(\d+): (.*)$/gm)].map(m => [Number(m[1]), m[2]]));
    let given = 0, kept = 0;
    const lines = [];
    for (const l of data.lines) {
      const text = sentences.get(Number(l && l.n));
      if (!text || !Array.isArray(l.issues)) continue;
      const issues = [];
      for (const i of l.issues) {
        given++;
        if (!i || typeof i.wrong !== "string" || typeof i.fix !== "string") continue;
        const wrong = i.wrong.trim(), fix = i.fix.trim();
        if (!wrong || wrong === fix || !text.includes(wrong)) continue;   // must quote the child's words exactly
        kept++;
        issues.push({ wrong, fix, type: String(i.type || "grammar").toLowerCase(), tip: String(i.tip || "").slice(0, 120) });
      }
      if (issues.length) lines.push({ n: Number(l.n), issues });
    }
    const fixed = { lines };
    // many made-up findings means the model did not read carefully
    if (given >= 3 && kept < given / 2) return { weak: `only ${kept} of ${given} findings quote the sentence`, data: fixed };
    return { ok: true, data: fixed };
  },
  board(data) {
    if (!data || !Array.isArray(data.panels)) return { bad: "no panels" };
    const panels = data.panels.filter(p => p && typeof p === "object" && (typeof p.caption === "string" || Array.isArray(p.bubbles)));
    if (panels.length < 3) return panels.length ? { weak: `only ${panels.length} panels`, data: { panels } } : { bad: "no usable panels" };
    return { ok: true, data: { panels: panels.slice(0, 6) } };
  },
  words(data) {
    if (!data || !Array.isArray(data.words)) return { bad: "no words list" };
    const list = data.words.filter(w => w && typeof w.word === "string" && Array.isArray(w.alts) && w.alts.length);
    if (!list.length) return { bad: "no usable words" };
    return { ok: true, data: { words: list } };
  },
};

function aiInput(model, task, prompt, withSchema) {
  const cfg = AI_TASKS[task], info = MODEL_INFO[model] || { json: null };
  const input = {
    messages: [{ role: "system", content: SYSTEM }, { role: "user", content: prompt }],
    max_tokens: info.reasoning ? cfg.max_tokens * 3 : cfg.max_tokens,
    temperature: cfg.temperature,
  };
  if (withSchema && info.json === "guided_json") input.guided_json = SCHEMAS[task];
  if (withSchema && info.json === "response_format") input.response_format = { type: "json_schema", json_schema: SCHEMAS[task] };
  if (info.reasoning) input.reasoning = { effort: "low" };
  return input;
}

function withTimeout(promise, seconds) {
  let t;
  return Promise.race([promise, new Promise((_, no) => { t = setTimeout(() => no(new Error(`timeout after ${seconds}s`)), seconds * 1000); })]).finally(() => clearTimeout(t));
}

const TIRED = /4006|daily free|free allocation|neurons/i;
const short = m => m.split("/").pop();

// Tokens one model call used, from the reply's "usage" (Workers AI reports it for its text
// models). If a model leaves it out, it is estimated at 4 characters per token.
function tokensOf(out, input) {
  const u = out && typeof out === "object" && out.usage;
  const tin = u && (u.prompt_tokens ?? u.input_tokens), tout = u && (u.completion_tokens ?? u.output_tokens);
  if (Number.isFinite(tin) && Number.isFinite(tout)) return { in: tin, out: tout, est: false };
  const reply = replyText(out);
  return { in: Math.round(input.messages.reduce((s, m) => s + m.content.length, 0) / 4), out: Math.round((typeof reply === "string" ? reply : JSON.stringify(reply || "")).length / 4), est: true };
}

async function runAI(env, task, prompt) {
  const cfg = AI_TASKS[task];
  const started = Date.now();
  const tried = [];
  const usage = { in: 0, out: 0, wasted_in: 0, wasted_out: 0 };
  let estimated = false;
  const count = (t, used) => { estimated = estimated || t.est; if (used) { usage.in += t.in; usage.out += t.out; } else { usage.wasted_in += t.in; usage.wasted_out += t.out; } };
  const logUsage = model => console.log(`[paatti] tokens ${task}: in ${usage.in}, out ${usage.out}` +
    (usage.wasted_in || usage.wasted_out ? `, wasted in ${usage.wasted_in}, out ${usage.wasted_out}` : "") +
    ` (${model ? short(model) : "no model"}${estimated ? ", estimated" : ""})`);
  let fallback = null;   // the best "weak" answer, used if no model gives a good one
  let fallbackTokens = null;
  for (const model of chainFor(env, task)) {
    const left = cfg.total - (Date.now() - started) / 1000;
    if (left < 3) { tried.push(short(model) + ": skipped, out of time"); break; }
    const hasSchema = !!(MODEL_INFO[model] && MODEL_INFO[model].json);
    // with JSON mode first; if the model rejects JSON mode, once more without it
    for (const withSchema of hasSchema ? [true, false] : [false]) {
      try {
        const input = aiInput(model, task, prompt, withSchema);
        const out = await withTimeout(env.AI.run(model, input), Math.min(cfg.perModel, left));
        const t = tokensOf(out, input);
        const data = findJSON(replyText(out));
        if (!data) { count(t, false); tried.push(short(model) + ": reply was not JSON"); continue; }
        if (task !== "check" && UNSAFE.test(JSON.stringify(data))) { count(t, false); tried.push(short(model) + ": unsuitable words"); break; }
        const q = QUALITY[task](data, prompt);
        if (q.ok) {
          count(t, true);
          if (fallbackTokens) count(fallbackTokens, false);   // the weak answer kept aside was not used
          if (tried.length) console.log(`[paatti] ${task}: used ${short(model)} after`, tried);
          logUsage(model);
          return { data: q.data, model, usage };
        }
        if (q.weak) {
          tried.push(short(model) + ": weak, " + q.weak);
          // the first weak answer is kept; its tokens count as used only if it is the one sent
          if (!fallback) { fallback = { data: q.data, model }; fallbackTokens = t; } else count(t, false);
          break;
        }
        count(t, false);
        tried.push(short(model) + ": " + q.bad);
        break;
      } catch (e) {
        const msg = String((e && e.message) || e).slice(0, 200);
        tried.push(short(model) + (withSchema ? " (JSON mode)" : "") + ": " + msg);
        if (TIRED.test(msg)) { console.log(`[paatti] ${task}: daily allowance used up`); return { tired: true, why: tried }; }
        // an error that is about the request (not the model) is worth one more try without JSON mode
        if (withSchema && /schema|response_format|guided|json|invalid|input/i.test(msg)) continue;
        break;
      }
    }
  }
  console.log(`[paatti] ${task}: ${fallback ? "used a weak answer from " + short(fallback.model) : "every model failed"}`, tried);
  if (fallback) { count(fallbackTokens, true); logUsage(fallback.model); return { ...fallback, usage, why: tried }; }
  logUsage(null);
  return { error: "ai failed", why: tried, usage };
}

async function paatti(request, env) {
  if (request.method !== "POST") return json({ error: "use POST" }, 405);
  if (!env.AI) return json({ error: "Workers AI is not connected: check the [ai] lines in wrangler.toml" }, 503);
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
  if (r.tired) return json({ error: "tired", why: r.why }, 429);
  if (!r.data) return json({ error: r.error, why: r.why, usage: r.usage }, 502);
  return json({ data: r.data, model: r.model, usage: r.usage, why: r.why });
}

// ---------- /api/paatti/health: one tiny test per model, so you can see which ones work ----------
const HEALTH_PROMPTS = {
  line: `Story title: "The Cricket Match"\nStory so far:\n1. (Child) Kabir hit the ball so hard it flew over the school wall.\nWrite line 2: one sentence of 8 to 20 simple words that follows on from the child's line. Also a "cheer" for the child, at most 12 words.\nReply with JSON only: {"line": "...", "cheer": "..."}`,
  check: `Check sentences written by children aged 8 to 12. Find spelling, grammar and capital letter mistakes.\nSentences:\n1: the dog runned to the park on tuesdy.\n2: We was very hapy.\nFor each mistake give "wrong" (exact words from the sentence), "fix", "type" (spelling, grammar, capital or punctuation) and a short "tip".\nReply with JSON only: {"lines": [{"n": 1, "issues": [{"wrong": "...", "fix": "...", "type": "spelling", "tip": "..."}]}]}`,
};
let lastHealth = 0;
async function health(request, env) {
  if (!env.AI) return json({ error: "Workers AI is not connected: check the [ai] lines in wrangler.toml" }, 503);
  if (Date.now() - lastHealth < 60 * 1000) return json({ error: "wait a minute between health checks" }, 429);
  lastHealth = Date.now();
  const all = [...new Set([...chainFor(env, "line"), ...chainFor(env, "check"), ...chainFor(env, "board"), ...chainFor(env, "words")])];
  const rows = [];
  for (const model of all) {
    const row = { model };
    for (const task of ["line", "check"]) {
      const t0 = Date.now();
      const hasSchema = !!(MODEL_INFO[model] && MODEL_INFO[model].json);
      try {
        const out = await withTimeout(env.AI.run(model, aiInput(model, task, HEALTH_PROMPTS[task], hasSchema)), AI_TASKS[task].perModel);
        const data = findJSON(replyText(out));
        const q = data ? QUALITY[task](data, HEALTH_PROMPTS[task]) : { bad: "reply was not JSON" };
        row[task] = { result: q.ok ? "good" : q.weak ? "weak: " + q.weak : "bad: " + q.bad, seconds: (Date.now() - t0) / 1000, sample: JSON.stringify(q.data || data || replyText(out)).slice(0, 220) };
      } catch (e) {
        row[task] = { result: "error: " + String((e && e.message) || e).slice(0, 200), seconds: (Date.now() - t0) / 1000 };
      }
    }
    rows.push(row);
  }
  const html = `<!doctype html><meta charset="utf-8"><title>Paatti's AI health</title><style>body{font:15px system-ui;margin:20px}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px 8px;vertical-align:top;max-width:420px}.good{background:#e7f7e7}.weak{background:#fff6d6}.bad,.error{background:#fde8e8}small{color:#555}</style>
<h1>Paatti's AI health</h1><p>One test per model and job. Green = good, yellow = usable but weak, red = failed. Lists in use: ${["line", "check", "board", "words"].map(t => `<b>${t}</b>: ${chainFor(env, t).map(short).join(" → ")}`).join("<br>")}</p>
<table><tr><th>Model</th><th>Paatti's line</th><th>Writing check</th></tr>${rows.map(r => `<tr><td>${esc(r.model)}</td>${["line", "check"].map(t => `<td class="${r[t].result.split(/[: ]/)[0]}">${esc(r[t].result)} <small>(${r[t].seconds}s)</small>${r[t].sample ? `<br><small>${esc(r[t].sample)}</small>` : ""}</td>`).join("")}</tr>`).join("")}</table>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/paatti") return paatti(request, env);
    if (url.pathname === "/api/paatti/health") return health(request, env);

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
