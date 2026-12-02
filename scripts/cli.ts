/**
 * Influencer Intelligence pipeline CLI.
 *
 *   pnpm db:migrate
 *   pnpm brain:probe   <handle|code|--all>        cheap test of every API + cost estimate
 *   pnpm brain:ingest  <handle|--all> [--max-usd 15] [--no-threads] [--refresh]
 *   pnpm brain:distill <handle|--all> [--fresh]
 *   pnpm brain:stats   <handle|--all>
 *   pnpm brain:export  [handle|--all]
  pnpm brain:reassemble <handle|--all>   rebuild prompts from stored brain files, no API cost
 *   pnpm brain:build   <handle|--all> [--max-usd 15]   ingest → distill → stats → brain → export
 *   pnpm brain:build   <handle|--all> --refresh       weekly: new posts → new calls (cheap model) → re-price; the brain's text is kept
 *   pnpm brain:status
 *   pnpm brain:jobs                     run paid "Add a brain" builds from the queue
 *   pnpm brain:list [--main]            every brain's handle as JSON; --main: Main minds only, for the weekly refresh
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  type BrainFiles,
  type Call,
  type LLM,
  OpenAICompatibleLLM,
  assembleBrain,
  distillInfluencer,
  exportBrain,
  latestBrain,
  refreshCalls,
} from "@ii/brain-core";
import { type InfluencerRow, closeDb, db, getInfluencer, migrate, upsertInfluencers } from "@ii/db";
import { type XTweet, classify, createSource, ingestInfluencer } from "@ii/ingest";
import {
  type ContractToken,
  DefiLlamaPrices,
  type Found,
  GeckoTerminalPrices,
  StockPrices,
  addressesIn,
  coingeckoCandidates,
  computeStats,
  contractPriceIds,
  dexPriceIds,
  isNotCoin,
  priceIds,
  resolveAddresses,
  resolveTickers,
} from "@ii/stats";

import { tierOf } from "../apps/web/config/community";
import { intelligences } from "../apps/web/config/intelligences";
import { brainColor } from "../apps/web/lib/colors";
import { LLM_PRICES, PARSE_PRICE_PER_1K_POSTS, llmPrice } from "../config/pricing";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
if (!process.env.II_SKIP_DOTENV && existsSync(join(ROOT, ".env"))) process.loadEnvFile(join(ROOT, ".env"));

const DISTILL_MODEL = process.env.LLM_MODEL_DISTILL ?? "deepseek-v4-pro";

/* ───────────────────────── args ───────────────────────── */

const [, , command, ...rest] = process.argv;
const flags = new Map<string, string | true>();
const positional: string[] = [];
for (let i = 0; i < rest.length; i++) {
  const a = rest[i];
  if (a.startsWith("--")) {
    const next = rest[i + 1];
    if (next && !next.startsWith("--") && /^--(max-usd)$/.test(a)) {
      flags.set(a.slice(2), next);
      i++;
    } else flags.set(a.slice(2), true);
  } else positional.push(a);
}
const maxUsd = Number(flags.get("max-usd") ?? process.env.INGEST_MAX_USD ?? 15);

/* ───────────────────────── output ───────────────────────── */

const isTTY = process.stdout.isTTY;
let lastLog = 0;
/** Live progress: rewrites one line in a terminal; in CI logs, one line per minute. */
const line = (s: string) => {
  if (isTTY) return process.stdout.write(`\r\x1b[2K${s}`);
  if (Date.now() - lastLog > 60_000) {
    lastLog = Date.now();
    console.log(s);
  }
};
const done = (s: string) => (isTTY ? process.stdout.write(`\r\x1b[2K${s}\n`) : console.log(s));
const usd = (x: number) => `$${x.toFixed(x < 1 ? 3 : 2)}`;
const fmt = (n: number) => n.toLocaleString("en-US");

/* ───────────────────────── targets ───────────────────────── */

async function targets(): Promise<InfluencerRow[]> {
  const sql = db();
  await migrate(sql);
  const rows = await upsertInfluencers(sql, intelligences);
  if (flags.has("all")) return rows;
  if (!positional.length) {
    if (command === "export" || command === "status" || command === "reassemble") return rows;
    throw new Error(`Name an influencer (handle or code) or pass --all. Configured: ${intelligences.map((i) => `${i.code} @${i.handle}`).join(", ")}`);
  }
  return Promise.all(
    positional.map(async (p) => {
      const r = await getInfluencer(sql, p);
      if (!r) throw new Error(`@${p.replace(/^@/, "")} is not in apps/web/config/intelligences.ts`);
      return r;
    }),
  );
}

/* ───────────────────────── steps ───────────────────────── */

async function stepIngest(inf: InfluencerRow, opts: { refresh?: boolean } = {}) {
  const res = await ingestInfluencer(db(), createSource(), inf, {
    maxUsd,
    threads: !flags.has("no-threads"),
    refresh: opts.refresh ?? flags.has("refresh"),
    replies: flags.has("replies"),
    onProgress: (p) =>
      line(`  ${inf.code} @${inf.handle} · ${p.phase} · page ${p.pages} · kept ${fmt(p.kept)} · back to ${p.oldest?.toISOString().slice(0, 10) ?? "—"} · spent ${usd(p.spentUsd)}`),
  });
  const [r] = await db()<{ posts_parsed: number }[]>`select posts_parsed from influencers where id = ${inf.id}`;
  done(
    `  ${inf.code} @${inf.handle} · ingest ${res.status === "done" ? "complete" : `paused at the $${maxUsd} cap (run again to continue, or raise --max-usd)`} · ${fmt(r.posts_parsed)} posts stored · twitterapi spend ${usd(res.spentUsd)}`,
  );
  return res;
}

async function stepDistill(inf: InfluencerRow) {
  const llm = new OpenAICompatibleLLM();
  const files = await distillInfluencer(db(), llm, inf, {
    model: DISTILL_MODEL,
    fresh: flags.has("fresh"),
    onProgress: (p) => line(`  ${inf.code} @${inf.handle} · distill ${p.step} ${p.done}/${p.total} · ${usd(p.costUsd)}`),
  });
  done(`  ${inf.code} @${inf.handle} · distilled · ${files.calls.length} calls · ${files.exampleIds.length} examples · "${files.oneLineMind}"`);
  return files;
}

/** Weekly refresh: new calls from the new posts only (cheap model); the brain's text stays as built. */
async function stepCalls(inf: InfluencerRow) {
  const calls = await refreshCalls(db(), new OpenAICompatibleLLM(), inf, {
    model: DISTILL_MODEL,
    onProgress: (p) => line(`  ${inf.code} @${inf.handle} · reading new posts ${p.done}/${p.total} · ${usd(p.costUsd)}`),
  });
  done(`  ${inf.code} @${inf.handle} · calls · ${calls.length} on record`);
  return calls;
}

async function stepStats(inf: InfluencerRow) {
  const rows = await db()<
    { post_id: string; ticker: string; chain: string | null; address: string | null; direction: "buy" | "sell" | "hold"; called_at: Date }[]
  >`select post_id, ticker, chain, address, direction, called_at from calls where influencer_id = ${inf.id} order by called_at`;
  // categories, stablecoins and sports bets aren't calls on an asset
  const calls = rows.filter((c) => !isNotCoin(c.ticker));
  line(`  ${inf.code} @${inf.handle} · pricing ${calls.length} calls (${rows.length - calls.length} not on an asset)…`);
  const key = (t: string) => t.replace(/^\$/, "").trim().toUpperCase();
  const log = (s: string) => done(`  ${inf.code} @${inf.handle} · ${s}`);
  const offline = process.env.DEX_PRICING === "off";

  // 1. contract addresses written in the post, for calls the extraction kept without one
  const open = calls.filter((c) => !c.address && !priceIds(c).length);
  const texts = new Map<string, string>();
  for (let i = 0; i < open.length; i += 500) {
    const ids = [...new Set(open.slice(i, i + 500).map((c) => c.post_id))];
    for (const p of await db()<{ id: string; text: string }[]>`select id, text from posts where id in ${db()(ids)}`) texts.set(p.id, p.text ?? "");
  }
  const found = new Map<string, Found[]>();
  for (const c of open) {
    const f = addressesIn(texts.get(c.post_id) ?? "");
    if (f.length) found.set(c.post_id, f);
  }
  const byAddress = offline || !found.size ? new Map<string, ContractToken>() : await resolveAddresses([...found.values()].flat(), { log });
  const contractFor = (c: { post_id: string; ticker: string }): ContractToken | null => {
    const tokens = (found.get(c.post_id) ?? []).map((f) => byAddress.get(f.address.toLowerCase())).filter((t): t is ContractToken => !!t);
    // a bare "CA" call means the address in its post; a named call only the address of that very token
    return key(c.ticker) === "CA" ? (tokens[0] ?? null) : (tokens.find((t) => t.symbol === key(c.ticker)) ?? null);
  };

  // 2. tickers no list knows (mostly memecoins and old alts): DexScreener by ticker, then CoinGecko by symbol
  const firstSeen = new Map<string, number>();
  for (const c of open) {
    if (contractFor(c) || key(c.ticker) === "CA") continue;
    const t = Math.floor(new Date(c.called_at).getTime() / 1000);
    firstSeen.set(key(c.ticker), Math.min(firstSeen.get(key(c.ticker)) ?? t, t));
  }
  const tokens = offline ? new Map() : await resolveTickers(firstSeen, { log });
  const bySymbol = offline ? new Map<string, string[]>() : await coingeckoCandidates([...firstSeen.keys()], { log });

  const stats = await computeStats(calls, new DefiLlamaPrices(), new Date(), {
    extraIds: (c) => {
      const ct = contractFor(c);
      if (ct) return contractPriceIds(ct);
      const k = key(c.ticker);
      return [...dexPriceIds(tokens.get(k), Math.floor(new Date(c.called_at).getTime() / 1000)), ...(bySymbol.get(k) ?? [])];
    },
    fallback: new GeckoTerminalPrices(),
    sources: [{ prefix: "stock:", source: new StockPrices() }],
    matchedBy: (c, id) => (id.startsWith("stock:") ? "stock" : priceIds(c).includes(id) || contractFor(c) ? null : id.startsWith("coingecko:") ? "symbol" : "ticker"),
    symbolOf: (c) => (key(c.ticker) === "CA" ? (contractFor(c)?.symbol ?? null) : null),
  });
  await db()`
    insert into stats (influencer_id, data, computed_at) values (${inf.id}, ${db().json(stats as never)}, ${stats.computed_at})
    on conflict (influencer_id) do update set data = excluded.data, computed_at = excluded.computed_at`;
  const by = (m: string) => stats.per_call.filter((p) => p.price_at_call != null && p.matched_by === m).length;
  done(
    `  ${inf.code} @${inf.handle} · stats · ${stats.calls_priced}/${stats.calls_total} calls priced (by ticker ${by("ticker")}, by symbol ${by("symbol")}, stocks ${by("stock")}, from contracts ${stats.per_call.filter((p) => p.price_at_call != null && contractFor(p)).length}) · computed ${stats.computed_at.slice(0, 16)}Z`,
  );
  return stats;
}

/** llm = null: never ask the model to shorten mind.md (the weekly refresh doesn't touch the brain's text). */
async function stepAssemble(inf: InfluencerRow, files: Omit<BrainFiles, "identity">, llm: LLM | null = new OpenAICompatibleLLM()) {
  const b = await assembleBrain(db(), llm, inf, { ...files, identity: "" }, DISTILL_MODEL);
  done(`  ${inf.code} @${inf.handle} · brain v${b.version} · ~${fmt(b.promptTokens)} tokens · ${b.examples} examples`);
  return b;
}

async function stepExport(inf: InfluencerRow) {
  const fresh = (await getInfluencer(db(), inf.code))!;
  // II_EXPORT_ROOT lets local mock runs write somewhere other than the repo's brains/ folder.
  const dir = await exportBrain(db(), fresh, process.env.II_EXPORT_ROOT ?? ROOT);
  done(dir ? `  ${inf.code} @${inf.handle} · exported → ${dir.replace(`${ROOT}/`, "")}` : `  ${inf.code} @${inf.handle} · no brain yet, nothing to export`);
}

/* ───────────────────────── probe ───────────────────────── */

async function probe(list: InfluencerRow[]) {
  const source = createSource();
  console.log(`\nSource: ${source.name}. Each check makes 1–4 small requests (well under $0.01 per account).\n`);
  let totalParse = 0;
  let totalDistill = 0;
  for (const inf of list) {
    try {
      const p = await source.profile(inf.handle);
      const tl = await source.timeline({ userId: p.id, handle: inf.handle });
      const kinds = { post: 0, quote: 0, thread: 0, reply: 0, dropped: 0 };
      for (const t of tl.tweets) {
        const k = classify(t, p.id);
        if (k) kinds[k]++;
        else kinds.dropped++;
      }
      const s1 = await source.search({ query: `from:${inf.handle} -filter:replies` });
      const s1Replies = s1.tweets.filter((t) => t.isReply && t.inReplyToUserId !== p.id).length;
      const s1Own = s1.tweets.filter((t) => classify(t, p.id)).length;
      const s2 = await source.search({ query: `from:${inf.handle} to:${inf.handle}` });
      const selfReplies = s2.tweets.filter((t) => classify(t, p.id) === "thread").length;
      const ageDays = p.createdAt ? (Date.now() - p.createdAt.getTime()) / 86_400_000 : null;

      // Rough size: recent rate over the account's life (×0.6, people post less early on), capped by X's own count.
      const rate = (ts: XTweet[], kept: number) => {
        const d = spanDays(ts);
        return d > 0 ? kept / d : null;
      };
      const span = spanDays(tl.tweets);
      const postRate = rate(s1.tweets, s1Own);
      const threadRate = rate(s2.tweets, selfReplies);
      const cap = p.statusesCount ?? Infinity;
      const estPosts = Math.round(Math.min(cap, postRate && ageDays ? postRate * ageDays * 0.6 : 0));
      const estThreads = Math.round(Math.min(cap - estPosts, threadRate && ageDays ? threadRate * ageDays * 0.6 : 0));
      const parse = ((estPosts + estThreads) / 1000) * PARSE_PRICE_PER_1K_POSTS * 1.05;
      const tokensIn = (estPosts + estThreads) * 60;
      const batches = Math.ceil(tokensIn / 40_000);
      const pr = llmPrice(DISTILL_MODEL);
      const pm = llmPrice(process.env.LLM_MODEL_MAP || DISTILL_MODEL);
      const distill = (tokensIn * pm.inputMiss + batches * 5_000 * pm.output + batches * 5_000 * pr.inputMiss + 40_000 * pr.output) / 1e6;
      totalParse += parse;
      totalDistill += distill;

      console.log(`${inf.code} @${p.handle}${p.name ? ` (${p.name})` : ""}`);
      console.log(`  profile        ${fmt(p.followers ?? 0)} followers · ${fmt(p.statusesCount ?? 0)} total posts incl. replies/reposts · joined ${p.createdAt?.toISOString().slice(0, 10) ?? "?"}`);
      console.log(`  timeline page  ${tl.tweets.length} returned → ${kinds.post} posts, ${kinds.quote} quotes, ${kinds.thread} own-thread, ${kinds.dropped} dropped (reposts/replies) · spans ${span.toFixed(1)} days`);
      console.log(`  search         "-filter:replies" → ${s1.tweets.length} returned, ${s1Own} kept, ${s1Replies} replies slipped through ${s1.tweets.length && s1Replies === 0 ? "(operator works)" : s1.tweets.length ? "(operator ignored — replies get filtered by code)" : "(no results)"}`);
      console.log(`  threads        "to:${inf.handle}" → ${s2.tweets.length} returned, ${selfReplies} own-thread continuations ${selfReplies ? "(works)" : "(none found on first page)"}`);
      console.log(`  estimate       ~${fmt(estPosts)} own posts + ~${fmt(estThreads)} thread parts · parse ~${usd(parse)} · distill ~${usd(distill)} (map ${process.env.LLM_MODEL_MAP || DISTILL_MODEL}, reduce ${DISTILL_MODEL}, peak rates)\n`);
    } catch (err) {
      console.log(`${inf.code} @${inf.handle}\n  FAILED: ${(err as Error).message}\n`);
    }
  }
  if (list.length > 1) console.log(`Total estimate: parse ~${usd(totalParse)} + distill ~${usd(totalDistill)} = ~${usd(totalParse + totalDistill)}\n`);

  // One-time checks of the other services.
  try {
    const llm = new OpenAICompatibleLLM();
    const r = await llm.complete([{ role: "user", content: "Reply with the single word: ok" }], { model: DISTILL_MODEL, maxTokens: 10, thinking: "disabled" });
    console.log(`LLM      ${DISTILL_MODEL}: replied "${r.text.trim().slice(0, 20)}" ✓`);
  } catch (err) {
    console.log(`LLM      FAILED: ${(err as Error).message}`);
  }
  try {
    const t = Math.floor(new Date("2024-03-01T00:00:00Z").getTime() / 1000);
    const r = await new DefiLlamaPrices().batch({ "coingecko:solana": [t], "solana:EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm": [t] });
    console.log(`Prices   SOL on 2024-03-01: ${r["coingecko:solana"][0]?.price ?? "no data"} · WIF by mint address: ${r["solana:EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm"][0]?.price ?? "no data (Solana by address unsupported)"}`);
  } catch (err) {
    console.log(`Prices   FAILED: ${(err as Error).message}`);
  }
  console.log(`Database connected, schema up to date ✓`);
  console.log(`\nKnown model prices: ${Object.keys(LLM_PRICES).join(", ")}`);
}

const spanDays = (ts: XTweet[]) => {
  if (ts.length < 2) return 0;
  const t = ts.map((x) => x.createdAt.getTime());
  return (Math.max(...t) - Math.min(...t)) / 86_400_000;
};

/* ───────────────────────── status ───────────────────────── */

async function status(list: InfluencerRow[]) {
  const sql = db();
  const rows = await sql<{ code: string; handle: string; status: string; posts_parsed: number; calls: number; version: number | null; spent: string | null }[]>`
    select i.code, i.handle, i.status, i.posts_parsed,
      (select count(*)::int from calls c where c.influencer_id = i.id) as calls,
      (select max(version) from brains b where b.influencer_id = i.id) as version,
      (select sum(usd) from spend s where s.influencer_id = i.id) as spent
    from influencers i where i.id in ${sql(list.map((l) => l.id))} order by i.code`;
  console.log("\ncode   handle             status       posts   calls  brain  spent");
  for (const r of rows)
    console.log(
      `${r.code}  ${("@" + r.handle).padEnd(18)} ${r.status.padEnd(11)} ${String(r.posts_parsed).padStart(6)}  ${String(r.calls).padStart(5)}  ${r.version ? `v${r.version}`.padStart(5) : "    —"}  ${usd(Number(r.spent ?? 0))}`,
    );
  const [t] = await sql<{ usd: string | null }[]>`select sum(usd) as usd from spend`;
  console.log(`\nTotal spent so far: ${usd(Number(t.usd ?? 0))}\n`);
}

/* ───────────────────────── main ───────────────────────── */

async function main() {
  switch (command) {
    case "migrate": {
      const applied = await migrate(db());
      console.log(applied.length ? `Applied: ${applied.join(", ")}` : "Schema is up to date.");
      await upsertInfluencers(db(), intelligences);
      console.log(`${intelligences.length} intelligences registered.`);
      break;
    }
    case "probe":
    case "quote":
      await probe(await targets());
      break;
    case "status":
      await status(await targets());
      break;
    case "ingest":
      for (const inf of await targets()) await stepIngest(inf);
      break;
    case "distill":
      for (const inf of await targets()) {
        const files = await stepDistill(inf);
        const prev = await latestBrain(db(), inf.id);
        await stepAssemble(inf, { one_line_mind: files.oneLineMind, mind: files.mind, rules: files.rules, voice: files.voice, intro: files.intro, example_ids: files.exampleIds, calls: files.calls, stats: prev?.files.stats ?? null });
      }
      break;
    case "stats":
      for (const inf of await targets()) {
        const stats = await stepStats(inf);
        const prev = await latestBrain(db(), inf.id);
        if (prev) {
          await stepAssemble(inf, { ...prev.files, stats });
          await stepExport(inf);
        }
      }
      break;
    case "export":
      for (const inf of await targets()) await stepExport(inf);
      break;
    case "reassemble":
      // Rebuild the prompt from the latest brain files (no ingest, no distill) — e.g. after a prompt-format change.
      for (const inf of await targets()) {
        const prev = await latestBrain(db(), inf.id);
        if (!prev) {
          done(`  ${inf.code} @${inf.handle} · no brain yet, skipped`);
          continue;
        }
        await stepAssemble(inf, prev.files);
        await stepExport(inf);
      }
      break;
    case "build":
      for (const inf of await targets()) {
        console.log(`\n${inf.code} @${inf.handle}`);
        const ing = await stepIngest(inf);
        if (ing.status !== "done" && !flags.has("partial")) {
          console.log(`  stopped at the budget cap; raise --max-usd (or pass --partial to distill what's stored).`);
          continue;
        }
        const prev = await latestBrain(db(), inf.id);
        if (flags.has("refresh") && prev) {
          // The brain's text (mind, rules, voice, examples) is built once and kept: a week of posts
          // doesn't change how someone thinks, and rewriting it costs a full read on the strong model.
          // A refresh only adds the new calls (cheap model, new posts only) and re-prices the record.
          const calls = ing.kept > 0 ? await stepCalls(inf) : prev.files.calls;
          const stats = await stepStats(inf);
          // jsonb reorders object keys, so compare with sorted keys
          const stable = (v: unknown): string =>
            Array.isArray(v) ? `[${v.map(stable).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${k}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);
          const same = (a: unknown, b: unknown) => stable(a) === stable(b);
          const callKeys = (cs: Call[]) => cs.filter((c) => !isNotCoin(c.ticker)).map((c) => `${c.post_id}|${c.ticker}|${c.direction}`).sort().join(",");
          if (callKeys(calls) === callKeys(prev.files.calls) && prev.files.stats && same(prev.files.stats.per_call, stats.per_call) && same(prev.files.stats.horizons, stats.horizons)) {
            await db()`update influencers set status = 'ready' where id = ${inf.id}`;
            done(`  ${inf.code} @${inf.handle} · ${ing.kept ? `${ing.kept} new posts, no new calls` : "no new posts"}, numbers unchanged · brain stays v${prev.version}`);
          } else {
            await stepAssemble(inf, { ...prev.files, calls, stats }, null);
            await stepExport(inf);
          }
          continue;
        }
        const files = await stepDistill(inf);
        const stats = await stepStats(inf);
        await stepAssemble(inf, { one_line_mind: files.oneLineMind, mind: files.mind, rules: files.rules, voice: files.voice, intro: files.intro, example_ids: files.exampleIds, calls: files.calls, stats });
        await stepExport(inf);
      }
      await status(await targets());
      break;
    case "jobs":
      await migrate(db());
      await upsertInfluencers(db(), intelligences);
      await runJobs();
      break;
    case "list": {
      await migrate(db());
      await upsertInfluencers(db(), intelligences);
      const rows = await db()<{ id: number; handle: string; placement: string | null; added_by: number | null; followers: number | null }[]>`
        select id, handle, placement, added_by, followers from influencers where not coalesce(hidden, false) order by code`;
      const mainOnly = flags.has("main");
      if (mainOnly) {
        // Community minds get no new posts each week, only their follower count (one small request),
        // so one that crosses the line moves up and is refreshed from then on.
        const source = createSource();
        for (const r of rows.filter((r) => r.placement == null && tierOf(r) === "community")) {
          try {
            r.followers = (await source.profile(r.handle)).followers;
            await db()`update influencers set followers = ${r.followers}, profile_fetched_at = now() where id = ${r.id}`;
          } catch (err) {
            console.error(`@${r.handle}: ${(err as Error).message}`);
          }
        }
      }
      console.log(JSON.stringify(rows.filter((r) => !mainOnly || tierOf(r) === "main").map((r) => r.handle)));
      break;
    }
    default:
      console.log(readUsage());
  }
}

/* ───────────────────────── paid builds ───────────────────────── */

type JobRow = { id: string; handle: string; user_id: number | null; influencer_id: number | null; profile: { id?: string; name?: string | null; avatar?: string | null; followers?: number | null } | null; max_usd: string | null; breakdown: { replies?: boolean } | null };

/**
 * "Add a brain" worker: claims paid jobs one at a time and builds each brain
 * (ingest → distill → stats → brain → export), writing progress to the job so
 * the site can show it. Stops after ~5h so the Actions job never times out.
 */
async function runJobs() {
  const sql = db();
  const started = Date.now();
  let n = 0;
  while (Date.now() - started < 5 * 3600_000) {
    const [job] = await sql<JobRow[]>`
      update jobs set status = 'parsing', started_at = now(), updated_at = now(), progress = '{}'::jsonb
      where id = (select id from jobs where kind = 'add_brain' and status = 'queued' order by paid_at nulls last, created_at limit 1 for update skip locked)
      returning id, handle, user_id, influencer_id, profile, max_usd, breakdown`;
    if (!job) break;
    n++;
    console.log(`\njob ${job.id} @${job.handle}`);
    let last = 0;
    const progress = async (p: Record<string, unknown>, status?: string, force = false) => {
      if (!force && Date.now() - last < 8000) return;
      last = Date.now();
      await sql`update jobs set progress = ${sql.json(p as never)}, status = coalesce(${status ?? null}, status), updated_at = now() where id = ${job.id}`.catch(() => {});
    };
    try {
      // two people paid for the same account: the first build wins, the second is refunded (not rebuilt).
      // A retried job already points at its own influencer row, so it builds again as before.
      if (!job.influencer_id) {
        const [dup] = await sql`select 1 from influencers i where lower(i.handle) = lower(${job.handle}) and exists (select 1 from brains b where b.influencer_id = i.id) limit 1`;
        if (dup) throw new Error(`@${job.handle} already has a brain (built before this payment): refund this one`);
      }
      const inf = await influencerFor(job);
      await sql`update jobs set influencer_id = ${inf.id} where id = ${job.id}`;
      const res = await ingestInfluencer(sql, createSource(), inf, {
        maxUsd: Number(job.max_usd ?? 20),
        threads: true,
        // paid for at checkout: replies to other people, with the post each one answers
        replies: job.breakdown?.replies === true,
        onProgress: (p) => void progress({ phase: p.phase, kept: p.kept, spent: Math.round(p.spentUsd * 100) / 100 }),
      });
      const [{ posts_parsed }] = await sql<{ posts_parsed: number }[]>`select posts_parsed from influencers where id = ${inf.id}`;
      done(`  ${inf.code} @${inf.handle} · ingest ${res.status} · ${fmt(posts_parsed)} posts`);
      if (!posts_parsed) throw new Error("no public posts to learn from");
      // paid: a budget stop still builds from what was read
      await progress({ kept: posts_parsed }, "distilling", true);
      const llm = new OpenAICompatibleLLM();
      const files = await distillInfluencer(sql, llm, inf, {
        model: DISTILL_MODEL,
        onProgress: (p) => void progress({ step: p.step, done: p.done, total: p.total }),
      });
      await progress({ kept: posts_parsed }, "building", true);
      const stats = await stepStats(inf);
      await stepAssemble(inf, { one_line_mind: files.oneLineMind, mind: files.mind, rules: files.rules, voice: files.voice, intro: files.intro, example_ids: files.exampleIds, calls: files.calls, stats });
      await stepExport(inf);
      await sql`update jobs set status = 'ready', finished_at = now(), updated_at = now(), progress = ${sql.json({ kept: posts_parsed } as never)} where id = ${job.id}`;
      done(`  @${inf.handle} · live`);
      await pokeSite();
    } catch (err) {
      const message = String((err as Error)?.message ?? err).slice(0, 500);
      console.log(`  FAILED: ${message}`);
      await sql`update jobs set status = 'failed', error = ${message}, finished_at = now(), updated_at = now() where id = ${job.id}`;
    }
  }
  console.log(n ? `\n${n} build(s) processed.` : "No builds waiting.");
}

/** Ask the site to refresh its cached pages, so a new brain shows on the home page right away. */
async function pokeSite() {
  const site = process.env.SITE_URL;
  if (!site) return;
  await fetch(`${site.replace(/\/$/, "")}/api/jobs/pending?fresh=1`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
}

/** The influencer row for a job: existing (same handle) or the next free code, ii-11, ii-12, … */
async function influencerFor(job: JobRow): Promise<InfluencerRow> {
  const sql = db();
  const existing = await getInfluencer(sql, job.handle);
  if (existing) return existing;
  return sql.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(4242002)`;
    const [{ next }] = await tx<{ next: number }[]>`
      select coalesce(max(substring(code from 4)::int), 0) + 1 as next from influencers where code ~ '^ii-[0-9]+$'`;
    const code = `ii-${String(next).padStart(2, "0")}`;
    const [row] = await tx<InfluencerRow[]>`
      insert into influencers (code, handle, display_name, x_user_id, avatar_url, color, added_by, followers)
      values (${code}, ${job.handle}, ${job.profile?.name ?? null}, ${job.profile?.id ?? null}, ${job.profile?.avatar ?? null}, ${brainColor(code)}, ${job.user_id}, ${job.profile?.followers ?? null})
      returning *`;
    return row;
  });
}

function readUsage() {
  return `Usage:
  pnpm db:migrate
  pnpm brain:probe   <handle|code|--all>
  pnpm brain:ingest  <handle|--all> [--max-usd 15] [--no-threads] [--refresh]
  pnpm brain:distill <handle|--all> [--fresh]
  pnpm brain:stats   <handle|--all>
  pnpm brain:export  [handle|--all]
  pnpm brain:reassemble <handle|--all>   rebuild prompts from stored brain files, no API cost
  pnpm brain:build   <handle|--all> [--max-usd 15] [--partial] [--replies]
  pnpm brain:status`;
}

main()
  .catch((err) => {
    console.error(`\n✗ ${err instanceof Error ? err.message : err}`);
    process.exitCode = 1;
  })
  .finally(() => closeDb());

