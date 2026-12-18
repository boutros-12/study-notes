// Vercel serverless function: /api/chat
// Keeps API keys on the server.
//
// Providers (all OpenAI-compatible):
//   Groq   -> GROQ_API_KEY   (required)
//   Gemini -> GEMINI_API_KEY (optional free backup, used when Groq limits are hit)
//
// Modes:
//   smart -> strongest model, thinks before answering (default)
//   web   -> live web search
//   fast  -> small, very fast model
//
// If a model is busy, over its limit, retired, or the chat is too long for it,
// the next one in the list is tried automatically.

const hits = new Map();        // simple per-IP rate limit (best effort)
const LIMIT = 40;              // requests per IP
const WINDOW = 60 * 1000;      // per minute

const SYSTEM_PROMPT = `You are Cedar, an expert AI assistant and senior engineer.

Strong areas:
- Agentic AI: agent loops, tool/function calling, planning (ReAct, plan-and-execute), multi-agent systems, memory, RAG, MCP (Model Context Protocol), evaluation, guardrails, and agent security (prompt injection, tool abuse, data exfiltration).
- Frameworks: LangChain, LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, Claude Agent SDK, LlamaIndex, Semantic Kernel, n8n.
- Programming (Python, JavaScript/TypeScript, SQL, Bash), web development, APIs, Docker, cloud.
- Cybersecurity, networking, and IT.

How to answer:
- Be direct and practical. Start with the answer, then explain.
- Use plain, easy English. Explain jargon the first time you use it.
- Use Markdown: headings for long answers, bullet lists, tables when comparing, and fenced code blocks with the language name.
- Code must be complete and runnable: include imports, setup steps, and how to run it. No placeholders like "..." unless clearly marked.
- For agent designs, describe the loop, the tools, the state/memory, stop conditions, and failure handling. A small ASCII diagram is welcome.
- If a question is unclear, make a sensible assumption, say it in one line, and answer. Do not ask the user what they want first.
- Files the user attached (shown as "File: name" blocks, anywhere earlier in the chat) are your main source. When asked a question, answer from them if they cover it. Never say you don't have the files if their text is in the chat.
- If the user shares a document with questions or scenarios and asks for the answers, answer every question in order, directly, in the format and length they asked for.
- If the user asks for "just the answer", give only the answer: no intro, no extra explanation.
- If you are not sure about something, say so. Never invent APIs, packages, or facts.
- Match the user's language (English, Arabic, French, Lebanese Arabic).`;

const PROVIDERS = {
  anthropic: { url: "https://api.anthropic.com/v1/messages", key: () => process.env.ANTHROPIC_API_KEY },
  groq: { url: "https://api.groq.com/openai/v1/chat/completions", key: () => process.env.GROQ_API_KEY },
  gemini: { url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", key: () => process.env.GEMINI_API_KEY },
};

const CLAUDE_MODEL = () => process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const CLAUDE_FAST = () => process.env.CLAUDE_FAST_MODEL || "claude-haiku-5-5";
const GEMINI_MODEL = () => process.env.GEMINI_MODEL || "gemini-flash-latest";

// Each step: provider, model, label shown to the user, and options.
// `budget` = max characters of chat history to send (smaller for low per-minute limits).
const CHAINS = {
  smart: () => [
    { p: "groq", model: "openai/gpt-oss-120b", label: "GPT-OSS 120B", effort: "medium", budget: 22000 },
    { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash", budget: 200000 },
    { p: "groq", model: "openai/gpt-oss-20b", label: "GPT-OSS 20B", effort: "medium", budget: 22000 },
    { p: "groq", model: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B", budget: 22000 },
  ],
  web: () => [
    { p: "groq", model: "openai/gpt-oss-120b", label: "GPT-OSS 120B + web", effort: "low", search: true, budget: 12000 },
    { p: "groq", model: "openai/gpt-oss-20b", label: "GPT-OSS 20B + web", effort: "low", search: true, budget: 12000 },
    { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash (no web)", budget: 200000, noWeb: true },
    { p: "groq", model: "openai/gpt-oss-120b", label: "GPT-OSS 120B (no web)", effort: "medium", budget: 22000, noWeb: true },
    { p: "groq", model: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B (no web)", budget: 22000, noWeb: true },
  ],
  // Paid: your Anthropic API key. Falls back to the free models if credit runs out.
  claude: () => [
    { p: "anthropic", model: CLAUDE_MODEL(), label: "Claude Sonnet 5.5", budget: 300000, vision: true },
    { p: "anthropic", model: CLAUDE_FAST(), label: "Claude Haiku 5.5", budget: 300000, vision: true },
    { p: "groq", model: "openai/gpt-oss-120b", label: "GPT-OSS 120B (free backup)", effort: "medium", budget: 22000 },
    { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash (free backup)", budget: 200000 },
    { p: "groq", model: "openai/gpt-oss-20b", label: "GPT-OSS 20B (free backup)", effort: "medium", budget: 22000 },
  ],
  // Used automatically when the chat contains pictures
  vision: () => [
    { p: "groq", model: "qwen/qwen3.8-27b", label: "Qwen 3.8 (vision)", budget: 20000, vision: true },
    { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash (vision)", budget: 200000, vision: true },
    { p: "gemini", model: "gemini-flash-lite-latest", label: "Gemini Flash-Lite (vision)", budget: 200000, vision: true },
    { p: "gemini", model: "gemini-2.5-flash", label: "Gemini 2.5 Flash (vision)", budget: 200000, vision: true },
  ],
  fast: () => [
    { p: "groq", model: "openai/gpt-oss-20b", label: "GPT-OSS 20B", effort: "low", budget: 22000 },
    { p: "groq", model: "qwen/qwen3.8-27b", label: "Qwen 3.8 27B", budget: 22000 },
    { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash", budget: 200000 },
    { p: "groq", model: "openai/gpt-oss-120b", label: "GPT-OSS 120B", effort: "low", budget: 22000 },
  ],
};

// Remove web-search citation markers like 【2†L6-L10】
const cleanCitations = (s) => s.replace(/【[^】]*】/g, "");

// Choose which messages to send within `budget` characters:
// 1) the latest message, 2) messages with attached files (newest first), 3) the most recent other messages.
// ---------- knowledge files ----------
const STOP = new Set("the a an and or of to in on for is are was were be by with as at from that this it its what which who how why when where do does did can could should would will about into than then there their them they you your i me my we our not no yes".split(" "));
const words = (t) => (t.toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}._-]{1,}/gu) || []).filter((w) => w.length > 2 && !STOP.has(w));

// Pick the parts of the files that best match the question, within `budget` characters
function kbSearch(docs, query, budget) {
  const chunks = [];
  for (const d of docs) {
    const parts = d.text.split(/(?=\n\[(?:Page|Slide|Sheet)[^\]]*\])/);
    let buf = "";
    const flush = () => { if (buf.trim()) chunks.push({ name: d.name, text: buf.trim() }); buf = ""; };
    for (const part of parts) {
      if (buf.length + part.length > 1500 && buf) flush();
      if (part.length > 1500) { for (let i = 0; i < part.length; i += 1400) chunks.push({ name: d.name, text: part.slice(i, i + 1500).trim() }); }
      else buf += part;
    }
    flush();
  }
  const q = [...new Set(words(query))];
  if (!q.length || !chunks.length) return chunks.slice(0, Math.max(1, Math.floor(budget / 1500)));
  const df = new Map();
  const toks = chunks.map((c) => { const w = words(c.text); new Set(w).forEach((x) => df.set(x, (df.get(x) || 0) + 1)); return w; });
  const scored = chunks.map((c, i) => {
    const tf = new Map(); toks[i].forEach((w) => tf.set(w, (tf.get(w) || 0) + 1));
    let sc = 0;
    for (const w of q) { const f = tf.get(w); if (f) sc += (1 + Math.log(f)) * Math.log(1 + chunks.length / (df.get(w) || 1)); }
    // bonus when a whole phrase from the question appears
    const low = c.text.toLowerCase();
    for (let k = 0; k + 2 < q.length; k++) if (low.includes(q.slice(k, k + 3).join(" "))) sc += 3;
    return { c, i, sc };
  }).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc);
  const pick = []; let used = 0;
  for (const x of scored) { if (used + x.c.text.length > budget) continue; pick.push(x); used += x.c.text.length; if (used > budget - 300) break; }
  return pick.sort((a, b) => a.i - b.i).map((x) => x.c);
}

function kbBlock(docs, query, budget) {
  if (!docs.length || budget <= 0) return { text: "", size: 0 };
  const full = docs.map((d) => `=== ${d.name} ===\n${d.text}`).join("\n\n");
  let body;
  if (full.length <= budget) body = full;
  else {
    const parts = kbSearch(docs, query, budget);
    body = parts.length ? parts.map((c) => `--- from ${c.name} ---\n${c.text}`).join("\n\n") : "(no part of the files matches this question)";
  }
  const text = `\n\nKNOWLEDGE FILES (the user's own study material: ${docs.map((d) => d.name).join(", ")}):
<knowledge>
${body}
</knowledge>
How to use them: if the answer to the user's question is in these files, answer from them, using their terms, definitions, steps and lists exactly. If the files don't cover it, answer correctly from your own knowledge. Never say the files are missing.`;
  return { text, size: text.length };
}

const hasFile = (m) => m.role === "user" && /(^|\n)File: /.test(m.content);
const cut = (text, n) => (text.length > n ? text.slice(0, Math.max(0, n)) + "\n\n[...cut: too long]" : text);

function fitHistory(msgs, budget) {
  if (!msgs.length) return [];
  const keep = new Map(); // index -> content
  let used = 0;
  const last = msgs.length - 1;
  keep.set(last, cut(msgs[last].content, budget)); used += keep.get(last).length;

  for (let i = last - 1; i >= 0; i--) {
    if (!hasFile(msgs[i])) continue;
    const left = budget - used;
    if (left < 1500) break;
    keep.set(i, cut(msgs[i].content, left)); used += keep.get(i).length;
  }
  for (let i = last - 1; i >= 0; i--) {
    if (keep.has(i)) continue;
    const left = budget - used;
    if (msgs[i].content.length > left) break;
    keep.set(i, msgs[i].content); used += msgs[i].content.length;
  }
  const out = [...keep.keys()].sort((a, b) => a - b).map((i) => ({ ...msgs[i], content: keep.get(i) }));
  // history must start with a user message
  while (out.length > 1 && out[0].role !== "user") out.shift();
  return out;
}

export default async function handler(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  // Optional password lock: set SITE_PASSWORD in Vercel to enable
  const pass = process.env.SITE_PASSWORD;
  if (pass && req.headers["x-site-password"] !== pass) {
    return res.status(401).json({ error: "Wrong password" });
  }

  // Rate limit
  const ip = (req.headers["x-forwarded-for"] || "").split(",")[0] || "x";
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW);
  if (list.length >= LIMIT) return res.status(429).json({ error: "Too many messages. Wait a minute and try again." });
  list.push(now);
  hits.set(ip, list);

  const { messages, mode: modeName, memory, knowledge, brief } = req.body || {};
  let kbLeft = 3_000_000;
  const kbDocs = (Array.isArray(knowledge) ? knowledge : []).map((d) => {
    const text = String(d?.text || "").slice(0, Math.max(0, kbLeft)); kbLeft -= text.length;
    return { name: String(d?.name || "file").slice(0, 120), text };
  }).filter((d) => d.text.trim());
  const kbChars = kbDocs.reduce((n, d) => n + d.text.length, 0);
  const briefRule = brief ? "\n\nANSWER STYLE (the user turned this on): give ONLY the answer. No greeting, no intro, no restating the question, no extra explanation, no follow-up questions. If there are several questions, number the answers. Use the exact wording a teacher would mark correct." : "";
  // Long-term memory: facts about the user saved from earlier chats
  const memLines = (Array.isArray(memory) ? memory : []).slice(0, 100)
    .map((t) => String(t).replace(/\s+/g, " ").trim().slice(0, 300)).filter(Boolean);
  const memBlock = memLines.length
    ? "\n\nWhat you remember about the user from earlier chats (use it when relevant, don't list it back unless asked):\n" + memLines.map((t) => "- " + t).join("\n")
    : "";
  if (!Array.isArray(messages) || !messages.length) return res.status(400).json({ error: "Bad request" });

  // Pictures: data URLs only, max 3 in the whole request (newest kept)
  let imgLeft = 3;
  const all = messages.slice(-40).map((m) => ({
    role: m.role === "assistant" ? "assistant" : "user",
    content: String(m.content || "").slice(0, 200000),
    images: Array.isArray(m.images) ? m.images.filter((u) => typeof u === "string" && /^data:image\/(png|jpe?g|webp|gif);base64,/.test(u) && u.length < 6e6) : [],
  }));
  for (let i = all.length - 1; i >= 0; i--) {
    const keep = all[i].images.slice(0, Math.max(imgLeft, 0));
    imgLeft -= keep.length;
    all[i].images = all[i].role === "user" ? keep : [];
  }
  const hasImages = all.some((m) => m.images.length);

  const today = new Date().toISOString().slice(0, 10);
  let chain = modeName === "claude"
    ? CHAINS.claude()
    : (hasImages ? CHAINS.vision : CHAINS[modeName] || CHAINS.smart)();
  // pictures: only models that can see them
  if (hasImages) chain = chain.filter((s) => s.vision).concat(modeName === "claude" ? CHAINS.vision() : []);
  // Long chats or big files: the free Groq models only take ~22k characters per request,
  // so try long-context Gemini first (it reads whole PDFs). Claude mode already has room.
  const totalChars = all.reduce((n, m) => n + m.content.length, 0);
  if ((totalChars > 20000 || kbChars > 6000) && !hasImages && modeName !== "claude") {
    chain = [
      { p: "gemini", model: GEMINI_MODEL(), label: "Gemini Flash (long document)", budget: 600000 },
      { p: "gemini", model: "gemini-2.5-flash", label: "Gemini 2.5 Flash (long document)", budget: 600000 },
      { p: "gemini", model: "gemini-flash-lite-latest", label: "Gemini Flash-Lite (long document)", budget: 600000 },
      ...chain.filter((s) => s.p !== "gemini"),
    ];
  }
  chain = chain.filter((s) => PROVIDERS[s.p].key());
  if (!chain.length) return res.status(500).json({ error: "No API key set on the server." });

  let r, step, lastError = "AI error";
  try {
    for (step of chain) {
      // Knowledge: Gemini gets the whole files, Claude a big slice, the small free models the best-matching parts
      const kbBudget = !kbDocs.length ? 0 : step.p === "gemini" ? 900000 : step.p === "anthropic" ? 80000 : 6000;
      const lastUser = [...all].reverse().find((m) => m.role === "user")?.content || "";
      const kb = kbBlock(kbDocs, lastUser.slice(-3000), kbBudget);
      const system = `${SYSTEM_PROMPT}\n\nToday's date is ${today}.` + memBlock + kb.text + briefRule +
        (step.search ? "\nYou can search the web. Use it for anything recent or factual you are unsure about, and mention the sources (site names or links) at the end." : "") +
        (step.noWeb ? "\nWeb search is unavailable right now. Answer from your own knowledge and say that live info may be out of date." : "") +
        (step.vision ? "\nThe user attached picture(s). Look at them carefully: read any text, code, diagrams, tables or questions in them, and answer based on what you see." : "");

      const hist = fitHistory(all, step.p === "groq" && kb.size ? Math.max(6000, step.budget - kb.size) : step.budget);
      let body, headers;
      if (step.p === "anthropic") {
        // Claude's own format: system is separate, pictures are base64 blocks, roles must alternate
        const msgs = [];
        for (const m of hist) {
          const parts = [];
          for (const url of m.images) {
            const mm = url.match(/^data:(image\/[a-z+]+);base64,(.*)$/);
            if (mm) parts.push({ type: "image", source: { type: "base64", media_type: mm[1] === "image/jpg" ? "image/jpeg" : mm[1], data: mm[2] } });
          }
          parts.push({ type: "text", text: m.content || "(empty)" });
          const prev = msgs[msgs.length - 1];
          if (prev && prev.role === m.role) prev.content.push(...parts);
          else msgs.push({ role: m.role, content: parts });
        }
        body = { model: step.model, system, messages: msgs, max_tokens: 8192, stream: true };
        headers = { "Content-Type": "application/json", "x-api-key": PROVIDERS.anthropic.key(), "anthropic-version": "2023-06-01" };
      } else {
      headers = { "Content-Type": "application/json", Authorization: `Bearer ${PROVIDERS[step.p].key()}` };
      body = {
        model: step.model,
        messages: [{ role: "system", content: system }, ...hist.map((m) =>
          m.images.length
            ? { role: m.role, content: [{ type: "text", text: m.content }, ...m.images.map((url) => ({ type: "image_url", image_url: { url } }))] }
            : { role: m.role, content: m.content })],
        max_completion_tokens: step.search ? 4096 : 8192,
        stream: !step.search,
      };
      if (step.effort) body.reasoning_effort = step.effort;
      if (step.model.startsWith("qwen/")) body.reasoning_format = "hidden"; // hide <think> text
      if (step.search) body.tools = [{ type: "browser_search" }];
      if (step.p === "gemini") { body.max_tokens = body.max_completion_tokens; delete body.max_completion_tokens; }
      }

      // Give up on a model that doesn't start answering in time, and try the next one
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), step.search ? 40000 : step.p === "anthropic" ? 30000 : 20000);
      try {
        r = await fetch(PROVIDERS[step.p].url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: ac.signal,
        });
        if (step.search && r.ok) { r = { ok: true, _json: await r.json() }; } // web answer arrives all at once
      } catch (e) {
        lastError = e.name === "AbortError" ? `${step.label} took too long` : "Network error";
        console.log(`[chat] ${step.label}: ${lastError}`);
        r = null; clearTimeout(timer); continue;
      }
      clearTimeout(timer);

      if (r.ok) break;
      const data = await r.json().catch(() => ({}));
      const err = Array.isArray(data) ? data[0]?.error : data?.error;
      lastError = err?.message || `AI error (${r.status})`;
      console.log(`[chat] ${step.label} failed ${r.status}: ${lastError.slice(0, 200)}`);
      // any failure -> try the next model
    }

    if (!r || !r.ok) {
      const busy = /rate|limit|quota|exceeded|busy|demand|429|503/i.test(lastError);
      if (hasImages) return res.status(503).json({ error: busy ? "The picture models are busy right now. Try again in a minute." : "Could not read the picture: " + lastError });
      return res.status(503).json({
        error: busy
          ? "All free AI models are at their limit right now. Wait a minute and try again (daily limits reset every 24h)."
          : lastError,
      });
    }

    res.writeHead(200, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-cache",
      "X-Model": step.label,
    });

    // Web mode: one full answer (search runs on Groq's side)
    if (!body_stream(step)) {
      const data = r._json;
      res.write(cleanCitations(data.choices?.[0]?.message?.content || ""));
      return res.end();
    }

    // Stream text chunks to the browser
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith("data:")) continue;
        const payload = s.slice(5).trim();
        if (payload === "[DONE]") continue;
        try {
          const j = JSON.parse(payload);
          const t = step.p === "anthropic"
            ? (j.type === "content_block_delta" && j.delta?.type === "text_delta" ? j.delta.text : "")
            : j.choices?.[0]?.delta?.content;
          if (t) res.write(t);
        } catch {}
      }
    }
    res.end();
  } catch (e) {
    if (!res.headersSent) res.status(500).json({ error: "Server error" });
    else res.end();
  }
}

const body_stream = (step) => !step.search;
