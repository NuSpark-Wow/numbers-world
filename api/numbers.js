// Numbers World — the numbers we use every day without really knowing what they mean.
// Parts (POST JSON with "part"):
//   door   { door:{ name, about }, avoid:[...] }                  -> { cards:[{ number, label }] }            (8 numbers behind a door)
//   story  { number?, label?, door?:{ name, about }, typed?:bool } -> { ok, story:{...} | say }               (one number's story; typed = the search box)
//   deeper { number, title, about }                               -> { sections:[{ heading, text }], wows:[2] } (Go Deeper button)
//   quiz   { count, avoid:[...], quick, doors:[names] }            -> { questions:[{ q, answer, value, choices[3], unit, hints, fact, image }] }
//   more   { number, about, ask }                                  -> { reply }                                (Ask Mr. Paul box)
// Env: ANTHROPIC_API_KEY (required), CLAUDE_MODEL (writer, default Sonnet), CLAUDE_CHECK_MODEL (quick jobs, default Haiku)
// Nothing about visitors is stored.

const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const FAST = process.env.CLAUDE_CHECK_MODEL || "claude-haiku-5-5";
const HOURLY_LIMIT = 200;
const hits = new Map();

const VOICE = `You write for "Numbers World", a Learn...Wow! experience hosted by Mr. Paul for a general audience (teens and adults). The idea: the world is full of numbers we use and take for granted without really knowing what they mean or where they came from: a gallon of gas, a shoe size, the power settings on a microwave, a 100-watt bulb, knots, 33⅓ records, a 2×4 that isn't 2 by 4. NOT trivia and NOT obvious numbers (no sports records, no "how many bones" facts, no famous dates). Every number should make people say "Huh, I use that all the time and never knew."
Tone: warm, plain English, a little witty. Explain any technical word in plain English the first time, with the key word in <b>bold</b>.`;
const SAFE = "Everything must be family-friendly, true and checkable. Never about current politics, elections, religion, violence, crime, drugs, disasters or tragedies. No private people. Examples are national or worldwide, never just one city. Never quote song lyrics, poems or passages from books. Never give a real-looking ID, account or phone number for people to use or dial. For money numbers, explain what the number means, never today's rate. Keep it simple: give the answer most people know, with no fine-print caveats. Use only facts you are certain of; if a story is a legend, say 'legend says'.";
const ORIGINS = ["science", "history", "picked", "culture", "math"]; // how the number came to be
const ORIGIN_HELP = "science = set by nature or measured; history = handed down from long ago; picked = someone just chose it and it stuck; culture = comes from people, slang, music or habit; math = follows from math";

// ---------- helpers ----------
async function anthropic(body) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body)
  });
  if (!r.ok) { const t = await r.text().catch(() => ""); throw new Error("api_" + r.status + " " + t.slice(0, 200)); }
  return r.json();
}
async function callTool(system, tool, user, maxTokens, check, model) {
  const m = model || MODEL;
  const data = await anthropic({
    model: m, max_tokens: maxTokens, system,
    ...(/haiku/i.test(m) ? { thinking: { type: "disabled" } } : {}),
    tools: [tool], tool_choice: { type: "auto" },
    messages: [{ role: "user", content: user }]
  });
  if (data.stop_reason === "max_tokens") throw new Error("too_long");
  const block = (data.content || []).find(b => b.type === "tool_use");
  if (block && block.input && check(block.input)) return block.input;
  const txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("");
  const s = txt.indexOf("{"), e = txt.lastIndexOf("}");
  if (s >= 0 && e > s) { const j = JSON.parse(txt.slice(s, e + 1)); if (check(j)) return j; }
  throw new Error("bad_shape");
}
async function tryTwice(fn, first, second) {
  try { return await fn(first || MODEL); } catch (e) { console.error("retry:", e.message); return await fn(second || FAST); }
}
const clip = (s, n) => String(s == null ? "" : s).slice(0, n);
const shuffle = a => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
// only <b> and <i> survive (bold keywords, italics); everything else is plain text
const safeHtml = (s, n) => clip(s, n || 900).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/&lt;(\/?)(b|i)&gt;/g, "<$1$2>");
const avoidList = body => (Array.isArray(body.avoid) ? body.avoid : []).map(a => clip(a, 60)).slice(-150);
const doorOf = d => d && d.name ? { name: clip(d.name, 60), about: clip(d.about, 300) } : null;
function limited(req) {
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "x";
  const now = Date.now(), hr = 3600e3;
  const list = (hits.get(ip) || []).filter(t => now - t < hr);
  list.push(now); hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > HOURLY_LIMIT;
}
async function wikiImage(title) {
  if (!title) return null;
  try {
    const r = await fetch("https://en.wikipedia.org/api/rest_v1/page/summary/" + encodeURIComponent(String(title).replace(/ /g, "_")), {
      signal: AbortSignal.timeout(5000), headers: { "user-agent": "NumbersWorld/1.0 (NuSpark educational tool)" }
    });
    if (!r.ok) return null;
    const j = await r.json();
    if (j.type === "disambiguation") return null;
    const src = (j.thumbnail && j.thumbnail.source) || (j.originalimage && j.originalimage.source) || null;
    if (!src || /\.svg/i.test(src) && !/png$/i.test(src)) return null;
    return { src, link: (j.content_urls && j.content_urls.desktop && j.content_urls.desktop.page) || "" };
  } catch (e) { return null; }
}
async function addImages(list) {
  await Promise.all(list.map(async x => {
    x.image = x.kind === "person" ? null : await wikiImage(x.wiki);
    delete x.wiki; delete x.kind;
  }));
  return list;
}
// a quick second reader drops anything wrong or unsafe; keeps the batch if the check itself fails
async function factCheck(items, describe) {
  try {
    const chk = await callTool(
      `You are a strict fact-checker for a family-friendly numbers website. ${SAFE} For each numbered item, decide if it is OK: every number and fact is correct and it is family-friendly. When in doubt, mark it not OK.`,
      { name: "check", description: "Fact-check results", input_schema: { type: "object", properties: { bad: { type: "array", items: { type: "integer" }, description: "Numbers of the items that are NOT OK" } }, required: ["bad"] } },
      items.map((x, i) => `${i + 1}. ${describe(x)}`).join("\n"),
      1200, j => Array.isArray(j.bad), FAST);
    const bad = new Set(chk.bad.map(n => n - 1));
    const kept = items.filter((x, i) => !bad.has(i));
    return kept.length >= Math.ceil(items.length / 2) ? kept : items;
  } catch (e) { console.error("check skipped:", e.message); return items; }
}

// ---------- a door: 8 numbers to explore ----------
async function door(body) {
  const d = doorOf(body.door);
  if (!d) throw new Error("no_door");
  const avoid = avoidList(body);
  const out = await tryTwice(m => callTool(`${VOICE}\n${SAFE}`,
    { name: "door", description: "Numbers behind one door", input_schema: { type: "object", properties: { cards: { type: "array", items: { type: "object", properties: {
      number: { type: "string", description: "The number the way people see it, max 10 characters (e.g. '350°', '5W-30', '2×4', '33⅓', '10-4', 'SPF 30')" },
      label: { type: "string", description: "What it is, 2-5 words (e.g. 'Oven temperature', 'Motor oil')" }
    }, required: ["number", "label"] } } }, required: ["cards"] } },
    `Door: ${d.name}. What lives here: ${d.about}
Give 10 different numbers from this door that people see or use all the time but couldn't explain. Mix the well-known with the surprising. Every card must be a different KIND of number: no plain unit conversions like '12 inches in a foot' or '3 feet in a yard' (those live in Number Ladders), and no two cards about the same thing. Stay inside this door's topic.
Do NOT use these (already shown): ${avoid.join("; ") || "none"}.`,
    1200, j => Array.isArray(j.cards) && j.cards.length >= 4, m), MODEL, FAST);
  const seen = new Set(avoid.map(a => a.toLowerCase()));
  const cards = [];
  for (const c of out.cards) {
    const n = clip(c.number, 12).trim(), l = clip(c.label, 50).trim();
    if (!n || !l || seen.has(n.toLowerCase())) continue;
    seen.add(n.toLowerCase()); cards.push({ number: n, label: l });
    if (cards.length === 8) break;
  }
  return { cards };
}

// ---------- one number's story ----------
const STORY = {
  type: "object",
  properties: {
    number: { type: "string", description: "The number the way people actually see it on a label, tag, sign or screen, max 10 characters (e.g. '1 carat', not '0.2 g'; '14K'; '5W-30')" },
    title: { type: "string", description: "What it is, 3-8 words (e.g. 'Microwave power level 5')" },
    meaning: { type: "string", description: "What the number really means, 3-4 sentences of plain English. Put 1-2 key words in <b>bold</b> with a quick plain-English definition." },
    where_seen: { type: "string", description: "Where you'll see it in everyday life: one sentence listing 2-4 real places (e.g. 'On a jewelry tag, a ring appraisal and a diamond certificate.')" },
    mixup: { type: "string", description: "Don't mix it up with: if this number has a common look-alike or twin people confuse it with, explain the difference in 1-2 sentences (e.g. carat vs karat, watts vs lumens, APR vs APY). Otherwise ''" },
    related: { type: "array", items: { type: "object", properties: { number: { type: "string", description: "max 10 characters, the way people see it" }, label: { type: "string", description: "2-5 words" } }, required: ["number", "label"] }, description: "Exactly 4 related everyday numbers a curious person would want to look up next (e.g. for 1 carat: 14K, 18K, 24K, .925 sterling)" },
    chart: { type: "object", description: "A small comparison chart ONLY when this number has natural neighbors to compare on one scale (e.g. 10K/14K/18K/24K gold purity in %, lumens for 40W/60W/75W/100W bulbs, decibels of a whisper vs conversation vs lawn mower vs concert). If there is no natural comparison, give an empty bars list.", properties: {
      title: { type: "string", description: "Short chart title, e.g. 'How pure is the gold?'" },
      unit: { type: "string", description: "Unit shown after each value, e.g. '%', 'lumens', 'dB'" },
      bars: { type: "array", items: { type: "object", properties: { label: { type: "string", description: "1-3 words" }, value: { type: "number" }, highlight: { type: "boolean", description: "true only for the bar that is this number" } }, required: ["label", "value", "highlight"] }, description: "Exactly 4 or 6 bars with true, typical values, or an empty list" }
    }, required: ["title", "unit", "bars"] },
    origin_type: { type: "string", enum: ORIGINS, description: ORIGIN_HELP },
    origin: { type: "string", description: "Where the number came from, 1-2 sentences" },
    perspective: { type: "string", description: "Put it in perspective: one short line that makes it real (e.g. 'A 2×4 is really 1½ by 3½ inches.')" },
    fact: { type: "string", description: "A 'Wow...Who Knew?' fact, 1-2 sentences, with one key term in <b>bold</b>" },
    wiki: { type: "string", description: "The exact English Wikipedia article title for the subject (a thing, not a person), or ''" },
    kind: { type: "string", enum: ["person", "place", "thing", "animal", "event", "other"] }
  },
  required: ["number", "title", "meaning", "where_seen", "mixup", "related", "origin_type", "origin", "perspective", "fact", "wiki", "kind"]
};
function cleanChart(c) {
  if (!c || !Array.isArray(c.bars)) return null;
  let bars = c.bars.filter(b => b && b.label && isFinite(Number(b.value)) && Number(b.value) >= 0).map(b => ({ label: clip(b.label, 30), value: Number(b.value), highlight: !!b.highlight }));
  if (bars.length >= 6) bars = bars.slice(0, 6); else if (bars.length >= 4) bars = bars.slice(0, 4); else return null;
  if (!bars.some(b => b.value > 0)) return null;
  return { title: clip(c.title, 70), unit: clip(c.unit, 20), bars };
}
// a quick second reader checks the chart numbers; a chart that fails is dropped
async function checkChart(st) {
  if (!st.chart) return;
  try {
    const chk = await callTool(
      `You are a strict fact-checker for a family-friendly numbers website. Decide if a small comparison chart is correct: every value is true or a fair typical value, the labels match the values, and the highlighted bar is the number the story is about. When in doubt, say not ok.`,
      { name: "chart_check", description: "Is the chart correct?", input_schema: { type: "object", properties: { ok: { type: "boolean" } }, required: ["ok"] } },
      `Story: ${st.number} (${st.title})\nChart: ${st.chart.title} (${st.chart.unit})\n` + st.chart.bars.map(b => `- ${b.label}: ${b.value}${b.highlight ? " [highlighted]" : ""}`).join("\n"),
      200, j => typeof j.ok === "boolean", FAST);
    if (!chk.ok) st.chart = null;
  } catch (e) { console.error("chart check skipped:", e.message); }
}
function cleanStory(x) {
  return {
    number: clip(x.number, 12), title: clip(x.title, 90), meaning: safeHtml(x.meaning, 900),
    where_seen: safeHtml(x.where_seen, 300), mixup: safeHtml(x.mixup || "", 400),
    chart: cleanChart(x.chart),
    related: (Array.isArray(x.related) ? x.related : []).filter(r => r && r.number).slice(0, 4).map(r => ({ number: clip(r.number, 12), label: clip(r.label, 50) })),
    origin_type: ORIGINS.includes(x.origin_type) ? x.origin_type : "history", origin: safeHtml(x.origin, 400),
    perspective: safeHtml(x.perspective, 240), fact: safeHtml(x.fact, 500), wiki: clip(x.wiki, 120), kind: x.kind
  };
}
async function story(body) {
  const d = doorOf(body.door), num = clip(body.number, 30).trim(), label = clip(body.label, 60).trim(), typed = !!body.typed;
  let ask;
  if (typed) ask = `A visitor typed: "${num}". Tell the story of that number (or number saying). If it has no everyday meaning, share the most interesting true thing about it, like where people run into it or a fun math fact. If it isn't a number or number saying, or isn't family-friendly, set ok to false.`;
  else if (num) ask = `Tell the story of: ${num}${label ? ` (${label})` : ""}${d ? `, from the "${d.name}" door` : ""}.`;
  else ask = `Surprise the visitor: pick one great everyday number${d ? ` from the "${d.name}" door (${d.about})` : ""} and tell its story. Do NOT use: ${avoidList(body).join("; ") || "none"}.`;
  const out = await tryTwice(m => callTool(`${VOICE}\n${SAFE}`,
    { name: "story", description: "One number's story", input_schema: { type: "object", properties: {
      ok: { type: "boolean" },
      say: { type: "string", description: "If not ok: one friendly sentence from Mr. Paul suggesting a number to try instead" },
      story: STORY
    }, required: ["ok"] } },
    ask, 2800, j => typeof j.ok === "boolean" && (!j.ok || (j.story && j.story.number && j.story.meaning)), m), MODEL, FAST);
  if (!out.ok) return { ok: false, say: clip(out.say || "Let's try a different number. How about 5W-30 or SPF 30?", 200) };
  const s = cleanStory(out.story);
  await Promise.all([addImages([s]), checkChart(s)]);
  return { ok: true, story: s };
}

// ---------- Go Deeper: the story at double length ----------
async function deeper(body) {
  const num = clip(body.number, 30), title = clip(body.title, 90), about = clip(String(body.about || "").replace(/<\/?[bi]>/g, ""), 1500);
  const out = await tryTwice(m => callTool(`${VOICE}\n${SAFE}`,
    { name: "deeper", description: "More of one number's story", input_schema: { type: "object", properties: {
      sections: { type: "array", items: { type: "object", properties: { heading: { type: "string" }, text: { type: "string", description: "3-5 sentences of plain English, 1-2 key words in <b>bold</b> with a quick plain-English definition" } }, required: ["heading", "text"] },
        description: "Exactly 4 sections, in this order: 'The fuller story' (more history, who and when), 'How it's measured or set' (who decides it today and how), 'More places it shows up' (everyday examples), 'Fun ways to remember it'" },
      wows: { type: "array", items: { type: "string" }, description: "Exactly 2 more 'Wow...Who Knew?' facts, 1-2 sentences each, different from what was already said" }
    }, required: ["sections", "wows"] } },
    `Go deeper on: ${num} (${title}). What the visitor already read: ${about}\nAdd new detail; don't repeat what they already read.`,
    2500, j => Array.isArray(j.sections) && j.sections.length >= 2, m), MODEL, FAST);
  return {
    sections: out.sections.slice(0, 4).map(x => ({ heading: clip(x.heading, 60), text: safeHtml(x.text, 1000) })),
    wows: (Array.isArray(out.wows) ? out.wows : []).slice(0, 2).map(w => safeHtml(w, 400))
  };
}

// ---------- Test Yourself ----------
const QUIZ_TOOL = {
  name: "number_questions",
  description: "Questions whose answer is a number",
  input_schema: {
    type: "object",
    properties: {
      questions: {
        type: "array",
        items: {
          type: "object",
          properties: {
            q: { type: "string", description: "The question, max 16 words, answer is one number (e.g. 'How many cups are in a gallon?')" },
            answer: { type: "string", description: "The answer the way people write it (e.g. '16', '½', '5,280', '1½')" },
            value: { type: "number", description: "The answer as a plain number (e.g. 0.5 for ½)" },
            wrong: { type: "array", items: { type: "string" }, description: "Exactly 2 believable wrong answers written the same way as the answer" },
            unit: { type: "string", description: "Short unit word shown after the number if helpful (e.g. 'cups', 'feet'), or ''" },
            clue: { type: "string", description: "Hint: one or two clue words that point to the answer without giving it" },
            blank: { type: "string", description: "Hint: a fill-in-the-blank sentence with ___ where the answer goes, that teaches something" },
            famous: { type: "string", description: "Hint: a famous person, place or thing connected to the answer, one short sentence, without the number" },
            fact: { type: "string", description: "A 'Wow...Who Knew?' fact that explains WHY the number is what it is, 1-2 sentences, one key term in <b>bold</b>" },
            wiki: { type: "string", description: "The exact English Wikipedia article title for the subject (a thing, not a person), or ''" },
            kind: { type: "string", enum: ["person", "place", "thing", "animal", "event", "other"] }
          },
          required: ["q", "answer", "value", "wrong", "unit", "clue", "blank", "famous", "fact", "wiki", "kind"]
        }
      }
    },
    required: ["questions"]
  }
};
function rangeHint(v) {
  if (!isFinite(v)) return "";
  if (v < 0) return "It's below zero!";
  if (v < 1 && v > 0) return "It's less than 1. Think fraction!";
  const steps = [10, 25, 50, 100, 250, 500, 1000, 5000, 10000, 100000, 1e6, 1e9];
  const hi = steps.find(s => v < s);
  if (!hi) return "It's a really, really big number: over a billion!";
  const lo = steps[steps.indexOf(hi) - 1] || 0;
  const f = n => n.toLocaleString("en-US");
  return lo ? `It's between ${f(lo)} and ${f(hi)}.` : `It's less than ${f(hi)}.`;
}
async function quiz(body) {
  const avoid = avoidList(body), quick = !!body.quick;
  const count = Math.min(20, Math.max(4, parseInt(body.count, 10) || 8));
  const doors = shuffle((Array.isArray(body.doors) ? body.doors : []).map(d => clip(d, 40)).filter(Boolean)).slice(0, 8);
  const out = await tryTwice(m => callTool(
    `${VOICE}\n${SAFE}
Now write quiz questions. Every answer is ONE number, and the fun is learning what everyday numbers really mean (e.g. "A 2×4 board is really how many inches thick?" answer 1½). Questions must have one clear answer. The page shows the right answer plus 2 wrong ones.`,
    QUIZ_TOOL,
    `Write ${count + 2} questions${quick ? " that are quick to read (max 10 words each)" : ""}, spread across these doors: ${doors.join(", ") || "everyday life"}.
Do NOT repeat any of these (already played): ${avoid.join("; ") || "none yet"}.`,
    quick ? 6000 : 7000, j => Array.isArray(j.questions) && j.questions.length >= 3, m), MODEL, MODEL);
  let qs = out.questions.filter(x => x && x.q && x.answer && Array.isArray(x.wrong) && x.wrong.length >= 2).map(x => {
    const ans = clip(x.answer, 14);
    const wrong = x.wrong.map(w => clip(w, 14)).filter(w => w && w !== ans).slice(0, 2);
    const v = Number(x.value);
    return {
      q: clip(x.q, 200), answer: ans, value: isFinite(v) ? v : null,
      choices: shuffle([ans].concat(wrong)), unit: clip(x.unit, 20),
      hints: { clue: clip(x.clue, 80), blank: clip(x.blank, 200), famous: clip(x.famous, 200), range: isFinite(v) ? rangeHint(v) : "" },
      fact: safeHtml(x.fact, 500), wiki: clip(x.wiki, 120), kind: x.kind
    };
  }).filter(x => x.choices.length === 3);
  qs = await factCheck(qs, x => `Q: ${x.q} Answer: ${x.answer} (wrong choices: ${x.choices.filter(c => c !== x.answer).join(", ")}). Fill-in hint: ${x.hints.blank} Fact: ${x.fact.replace(/<\/?b>/g, "")}`);
  qs = qs.slice(0, count);
  if (quick) { qs.forEach(x => { delete x.wiki; delete x.kind; x.image = null; }); return { questions: qs }; }
  return { questions: await addImages(qs) };
}

// ---------- Ask Mr. Paul ----------
async function more(body) {
  const data = await anthropic({
    model: MODEL, max_tokens: 900,
    system: `You are Mr. Paul, the warm, witty host of Numbers World, answering a follow-up question about an everyday number. ${SAFE} Answer in 2 short paragraphs of plain English. Put 2-3 key terms in <b>bold</b> with a quick plain-English definition. If something isn't known, say so. If the question isn't about the number, gently steer back. If the question is unclear, ask one short clarifying question instead.`,
    messages: [{ role: "user", content: `The number: ${clip(body.number, 30)}\nWhat it was about: ${clip(String(body.about || "").replace(/<\/?b>/g, ""), 600)}\nVisitor asks: ${clip(body.ask, 400)}` }]
  });
  const txt = (data.content || []).filter(b => b.type === "text").map(b => b.text).join("").trim();
  return { reply: safeHtml(txt, 2400).replace(/\n{2,}/g, "<br><br>") };
}

module.exports = async (req, res) => {
  if (!(await require("./_lwgate")(req, res, "numbers-world"))) return;
  if (!allowedRequest(req)) return blockRequest(res);
  if (req.method === "GET") return res.json({ ok: true, anthropic_key_set: !!process.env.ANTHROPIC_API_KEY, model: MODEL, fast_model: FAST });
  if (req.method !== "POST") return res.status(405).json({ error: "POST only" });
  if (!process.env.ANTHROPIC_API_KEY) return res.status(500).json({ error: "missing_key", message: "Numbers World isn't set up yet." });
  if (limited(req)) return res.status(429).json({ error: "slow_down", message: "That's a lot of numbers! Take a short break and come back soon." });
  const body = req.body || {};
  try {
    if (body.part === "door") return res.json(await door(body));
    if (body.part === "story") return res.json(await story(body));
    if (body.part === "deeper") return res.json(await deeper(body));
    if (body.part === "quiz") return res.json(await quiz(body));
    if (body.part === "more") return res.json(await more(body));
    return res.status(400).json({ error: "unknown_part" });
  } catch (e) {
    console.error(e);
    return res.status(502).json({ error: "failed", message: "The numbers got jumbled. Please try again." });
  }
};

// ---------- website lock ----------
// Only answer this tool's own pages and Paul's websites, so nobody else can run the tool on his credits.
// Add more sites in Vercel with an ALLOWED_SITES setting (comma separated); set LOCK_OFF to 1 to switch the lock off.
function allowedRequest(req) {
  if (String(process.env.LOCK_OFF || "") === "1") return true;
  const sites = ["nusparkpublishing.com", "nusparkmarketing.com", "nusparklearnwow.com"]
    .concat(String(process.env.ALLOWED_SITES || "").split(",").map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "")).filter(Boolean));
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").toLowerCase().split(":")[0];
  const ok = u => {
    try {
      const h = new URL(u).hostname.toLowerCase();
      return h === host || h === "localhost" || h === "127.0.0.1" || sites.some(d => h === d || h.endsWith("." + d));
    } catch (e) { return false; }
  };
  const origin = req.headers.origin, ref = req.headers.referer || req.headers.referrer;
  if (origin && origin !== "null") return ok(origin);
  if (ref) return ok(ref);
  return req.method === "GET";
}
function blockRequest(res) {
  res.statusCode = 403;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: "not_allowed", message: "This tool only works on NuSpark websites." }));
}
