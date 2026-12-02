import { rpcUrl } from "@/lib/server/solana";

export const dynamic = "force-dynamic";

/** Minimal Solana RPC proxy for the in-browser wallet flow: only what building a transfer needs. */
const ALLOWED = new Set(["getLatestBlockhash", "getAccountInfo", "getTokenAccountBalance", "getMinimumBalanceForRentExemption", "getSignatureStatuses"]);

// a wallet payment needs a few dozen calls a minute at most; this keeps the proxy from being used as a free RPC
const calls = new Map<string, number[]>();

export async function POST(req: Request) {
  const ip = req.headers.get("x-nf-client-connection-ip") ?? req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "?";
  const now = Date.now();
  const recent = (calls.get(ip) ?? []).filter((t) => now - t < 60_000);
  if (recent.length >= 120) return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32005, message: "too many requests" } }, { status: 429 });
  if (calls.size > 5000) calls.clear();
  calls.set(ip, [...recent, now]);
  const body = (await req.json().catch(() => null)) as { method?: string } | null;
  if (!body?.method || !ALLOWED.has(body.method)) return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "method not allowed" } }, { status: 400 });
  const res = await fetch(rpcUrl(), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return new Response(await res.text(), { status: res.status, headers: { "Content-Type": "application/json" } });
}
