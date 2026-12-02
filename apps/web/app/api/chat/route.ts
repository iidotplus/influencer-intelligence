import { type ChatMessage, OpenAICompatibleLLM, mentionedTickers, tickerContext } from "@ii/brain-core";
import { recordSpend } from "@ii/db";

import { withPhoto } from "@/lib/photo";
import { charge, gate } from "@/lib/server/auth";
import { loadBrain, resolveReferences, sql } from "@/lib/server/data";
import { SSE_HEADERS, VERDICT, clientHash, json } from "@/lib/server/http";
import { liveContext } from "@/lib/server/live";
import { logError, noteSpend, overBudget } from "@/lib/server/ops";
import { describePhoto, isPhoto } from "@/lib/server/photo";

// Per turn, not in the brain: the site draws these from its own data (lib/cards.ts), the model only places them.
const CARDS = `=== CARDS ===
The site can draw live cards inside your answer. When one really helps, put its tag alone on its own line right after the sentence it backs up. The site fills it from real data, so don't write out the numbers it shows.
[[calls:TICKER]] the coin's price chart with every call you made on it
[[coin:TICKER]] the coin right now: price, 24h, market cap, distance from its top
[[compare:A,B,C]] two to four coins side by side, with your calls on each
[[record]] your whole call record: hit rate, median moves, best and worst calls
[[rule:entry|exit|sizing|risk|hold|averaging]] your written rules on that, with the posts
At most two tags. None for small talk. If you're asked for a chart, a graph, a table or numbers, use a tag; never say you can't draw charts.`;

// Only on a turn that came with a photo.
const PHOTO_NOTE = `=== PHOTO ===
The person attached a photo. You can't see it; the bracketed text after their question is the site's description of it. Talk about it as something they showed you, in your own voice. Don't mention the description.`;

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
// Netlify streams up to 60s; one intelligence's answer fits well inside that.
export const maxDuration = 60;

const HISTORY_TURNS = 16;

type Body = { handle?: string; chatId?: string | null; message?: string; photo?: string | null };

export async function POST(req: Request) {
  let body: Body;
  try {
    body = (await req.json()) as Body;
  } catch {
    return json({ error: "Send JSON: { handle, message, chatId? }" }, 400);
  }
  const message = String(body.message ?? "").trim();
  const handle = String(body.handle ?? "").replace(/^@/, "");
  const photo = body.photo ?? null;
  if (photo != null && !isPhoto(photo)) return json({ error: "That photo didn't come through. Try a JPG or PNG under 3 MB." }, 400);
  if (!handle || (!message && !photo)) return json({ error: "Both handle and message are required." }, 400);
  if (message.length > 1000) return json({ error: "Keep questions under 1,000 characters." }, 400);

  const brain = await loadBrain(handle);
  if (!brain) return json({ error: `@${handle} has no brain yet. It appears here as soon as it's distilled.` }, 404);

  // Daily ceiling on model spend across the whole site.
  const busy = await overBudget();
  if (busy) return json(busy, 503);

  const db = sql();
  const client = clientHash(req);
  // Guests: one message, then log in. Logged in: a session budget in real model cost.
  const g = await gate(client);
  if (!g.ok) return json(g.body, g.status);
  const { user, usage } = g;
  if (photo && !user) return json({ error: "Log in with X to send photos — it's free.", reason: "login" }, 401);

  // A photo is described in text first (the mind can't see images); the photo itself is not kept.
  let seen = "";
  let photoCost = 0;
  if (photo) {
    try {
      const d = await describePhoto(photo, message);
      photoCost = d.usage.costUsd;
      noteSpend(photoCost);
      await recordSpend(db, { influencerId: brain.influencerId, kind: "llm", units: d.usage.input + d.usage.output, usd: photoCost, meta: { step: "photo", model: d.model, ...d.usage } });
      if (!d.text) {
        await charge(user, photoCost);
        return json({ error: "That photo can't be used here. Try another one." }, 400);
      }
      seen = d.text;
    } catch (err) {
      await logError("server", "/api/chat photo", err, { userId: user?.id, clientHash: client });
      return json({ error: "Couldn't read that photo. Try again in a moment." }, 502);
    }
  }
  const question = seen ? withPhoto(message, seen) : message;

  // Conversation: history comes from the database, never from the client — and only from your own chats.
  let chatId = body.chatId && /^[0-9a-f-]{36}$/i.test(body.chatId) ? body.chatId : null;
  let history: ChatMessage[] = [];
  if (chatId) {
    const [owner] = await db<{ user_id: number | null }[]>`select user_id from chats where id = ${chatId} and kind = 'single'`;
    if (!owner || (owner.user_id ?? null) !== (user?.id ?? null)) chatId = null;
  }
  if (chatId) {
    const rows = await db<{ role: "user" | "assistant"; content: string }[]>`
      select role, content from messages where chat_id = ${chatId} order by id desc limit ${HISTORY_TURNS}`;
    history = rows.reverse().map((r) => ({ role: r.role, content: r.content }));
    if (!rows.length) chatId = null;
  }
  if (!chatId) {
    const [c] = await db<{ id: string }[]>`insert into chats (kind, influencer_ids, user_id) values ('single', ${[brain.influencerId]}, ${user?.id ?? null}) returning id`;
    chatId = c.id;
  }
  await db`insert into messages (chat_id, role, influencer_id, content, client_hash, user_id) values (${chatId}, 'user', ${brain.influencerId}, ${question}, ${client}, ${user?.id ?? null})`;
  await db`update chats set updated_at = now() where id = ${chatId}`;

  // Identical first questions within the hour reuse the answer (same brain version).
  const cached = history.length || seen
    ? null
    : (
        await db<{ content: string; verdict: string | null }[]>`
          select a.content, a.verdict from messages u
          join lateral (select content, verdict, brain_version from messages a where a.chat_id = u.chat_id and a.role = 'assistant' and a.id > u.id order by a.id limit 1) a on true
          where u.role = 'user' and u.influencer_id = ${brain.influencerId} and lower(trim(u.content)) = lower(${message})
            and a.brain_version = ${brain.version} and u.created_at > now() - interval '1 hour'
            and not exists (select 1 from messages p where p.chat_id = u.chat_id and p.id < u.id)
          order by u.id desc limit 1`
      )[0] ?? null;

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown) => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      send("meta", { chatId, brainVersion: brain.version, code: brain.code });
      let full = "";
      let cost = photoCost;
      try {
        if (cached) {
          for (const piece of cached.content.match(/\S+\s*/g) ?? []) {
            full += piece;
            send("delta", { t: piece });
          }
          if (cached.verdict) full += `\nVERDICT: ${cached.verdict}`;
        } else {
          const llm = new OpenAICompatibleLLM();
          const model = process.env.LLM_MODEL_CHAT ?? process.env.LLM_MODEL_DISTILL ?? "deepseek-v4-pro";
          // Brain first and identical for every message → provider prompt caching applies.
          // Tickers asked about (here or in the previous question) get their complete call record attached to this turn only,
          // so big brains keep a compact ledger in the cached prompt and still answer specifics exactly.
          const lastUser = [...history].reverse().find((m) => m.role === "user")?.content ?? "";
          const asked = seen ? `${message}\n${seen}` : message;
          let tickers = mentionedTickers(brain.files.calls, asked);
          if (!tickers.length) tickers = mentionedTickers(brain.files.calls, lastUser, 3);
          const context = tickerContext(brain.files, tickers);
          // what the brain can't know: prices now, and posts since it was built
          const live = await liveContext(brain, asked);
          const turn = [question, seen && PHOTO_NOTE, context, live, CARDS].filter(Boolean).join("\n\n");
          const messages: ChatMessage[] = [{ role: "system", content: brain.prompt }, ...history, { role: "user", content: turn }];
          for await (const ev of llm.stream(messages, { model, temperature: 0.7, maxTokens: usage.maxAnswerTokens, thinking: "disabled" })) {
            if ("delta" in ev) {
              full += ev.delta;
              send("delta", { t: ev.delta });
            } else {
              cost += ev.usage.costUsd;
              noteSpend(ev.usage.costUsd);
              await recordSpend(db, { influencerId: brain.influencerId, kind: "llm", units: ev.usage.input + ev.usage.output, usd: ev.usage.costUsd, meta: { step: "chat", model, ...ev.usage } });
            }
          }
          await charge(user, cost);
        }
        const verdict = full.match(VERDICT)?.[1]?.toUpperCase() ?? null;
        const content = full.replace(VERDICT, "").trim();
        const refs = await resolveReferences(brain, content);
        const [m] = await db<{ id: string }[]>`
          insert into messages (chat_id, role, influencer_id, brain_version, content, verdict, refs, user_id, cost_usd)
          values (${chatId}, 'assistant', ${brain.influencerId}, ${brain.version}, ${content}, ${verdict}, ${db.json(refs.map((r) => r.postId) as never)}, ${user?.id ?? null}, ${cost})
          returning id`;
        send("done", { verdict, refs, messageId: String(m.id), cached: Boolean(cached) });
      } catch (err) {
        console.error("chat:", err);
        await logError("server", "/api/chat", err, { userId: user?.id, clientHash: client });
        send("error", { message: "The model didn't answer. Try again in a moment." });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: SSE_HEADERS });
}
