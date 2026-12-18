// POST /api/memory  { last: [{role, content}], memory: [{id, text}] }
//   -> { add: ["new fact", ...], remove: ["id", ...] }
//
// After each reply, the page sends the latest exchange here. A small, fast model
// picks out lasting facts about the user worth remembering in future chats
// (name, studies, job, projects, preferences), and handles "remember ..." / "forget ...".

const clean = (v) => (v ? String(v).trim().replace(/^["']|["']$/g, "") : v);

const PROMPT = `You manage the long-term memory of a personal AI assistant.
You get the memory list (with ids) and the latest exchange between the user and the assistant.
Decide what to change in memory. Return ONLY JSON: {"add": ["..."], "remove": ["id", ...]}

Add a fact only if it is:
- something the USER said about themselves, their life, work, studies, projects, people they mention by role, tools they use, or how they want answers (style, language, length)
- likely to still be true and useful in future chats (not a one-time question, not today's task details)
- not already in memory (no duplicates or near-duplicates)
If the user says "remember ...", add it. If they say "forget ..." or a fact changed, put the old fact's id in "remove" (and add the new version if there is one).
Never store passwords, API keys, card or ID numbers, or health details.
Write each fact as one short plain sentence in third person, e.g. "The user studies cybersecurity at AUST."
Most exchanges need no change: then return {"add": [], "remove": []}.`;

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });

  const pass = process.env.SITE_PASSWORD;
  if (pass && req.headers["x-site-password"] !== pass) return res.status(401).json({ error: "Wrong password" });

  const { last, memory } = req.body || {};
  if (!Array.isArray(last) || !last.length) return res.status(400).json({ error: "Bad request" });

  const mem = (Array.isArray(memory) ? memory : []).slice(0, 100)
    .map((m) => `[${String(m.id).slice(0, 20)}] ${String(m.text).slice(0, 300)}`).join("\n") || "(empty)";
  const convo = last.slice(-2).map((m) => `${m.role === "assistant" ? "ASSISTANT" : "USER"}: ${String(m.content || "").slice(0, 4000)}`).join("\n\n");

  const key = clean(process.env.GROQ_API_KEY);
  if (!key) return res.status(200).json({ add: [], remove: [] });

  for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"]) {
    try {
      const body = {
        model,
        messages: [
          { role: "system", content: PROMPT },
          { role: "user", content: `MEMORY:\n${mem}\n\nLATEST EXCHANGE:\n${convo}` },
        ],
        response_format: { type: "json_object" },
        max_completion_tokens: 600,
        temperature: 0,
      };
      if (model.startsWith("openai/")) body.reasoning_effort = "low";
      if (model.startsWith("qwen/")) body.reasoning_format = "hidden";
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok) continue;
      const d = await r.json();
      const out = JSON.parse(d.choices?.[0]?.message?.content || "{}");
      const add = (Array.isArray(out.add) ? out.add : [])
        .map((s) => String(s).trim()).filter((s) => s && s.length <= 300)
        .filter((s) => !/\b(password|api key|sk-|gsk_|AIza|card number)\b/i.test(s))
        .slice(0, 5);
      const remove = (Array.isArray(out.remove) ? out.remove : []).map(String).slice(0, 10);
      return res.status(200).json({ add, remove });
    } catch {}
  }
  return res.status(200).json({ add: [], remove: [] });
}
