// Vercel Serverless Function: every token launched through Zoza on Robinhood
// Chain, for Explore.
//
// The launch factory is busy (thousands of launches a day from every app on
// it), so scanning its TokenLaunched events only reaches the last few hundred
// launches. Zoza therefore keeps its own record:
//
//   POST { tx }  after a launch, the browser sends the launch transaction. The
//                server checks it on chain (a successful transaction whose
//                TokenLaunched event comes from the factory, for a token whose
//                on-chain description says "Launched with Zoza", which Zoza
//                writes into every launch) and stores the token's details in
//                Vercel Blob as launches/<token>.json.
//   GET          the recorded launches, merged with a scan of the newest
//                factory launches (so one that was never recorded still shows
//                while it's recent). Cached at the edge for a minute.
//
// Recording needs a Blob store connected to the project (BLOB_READ_WRITE_TOKEN);
// without one, GET falls back to the scan alone.
import { list, put } from "@vercel/blob";
import { createPublicClient, decodeEventLog, http, parseAbi } from "viem";

const RPC = process.env.ZOZA_RPC_URL || "https://rpc.mainnet.chain.robinhood.com";
const FACTORY = "0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e";
// the scan: newest launches only (the factory sees ~2,000 per 5M blocks)
const SCAN_BLOCKS = BigInt(process.env.ZOZA_SCAN_BLOCKS || 2_000_000);
const SCAN_MAX = 150;
const MAX_TOKENS = 300;
const ZOZA_MARK = /launched with zoza/i;
const PREFIX = "launches/";
const HAS_BLOB = !!process.env.BLOB_READ_WRITE_TOKEN;

const factoryAbi = parseAbi([
  "event TokenLaunched(address indexed token, address indexed curve, address indexed deployer, address pairToken, uint256 launchConfigId, uint256 graduationThreshold)",
]);
const tokenAbi = parseAbi([
  "struct Socials { string twitter; string telegram; string discord; string website; string farcaster; }",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function getTokenInfo() view returns (address tokenDeployer, string tokenLogo, string tokenDescription, Socials tokenSocials)",
]);

const client = createPublicClient({ transport: http(RPC, { timeout: 12_000, retryCount: 1 }) });

async function inBatches(items, n, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += n) out.push(...(await Promise.all(items.slice(i, i + n).map(fn))));
  return out;
}

const handleFrom = (url) => url.match(/(?:x|twitter)\.com\/@?([A-Za-z0-9_]{1,15})/i)?.[1] ?? null;
const siteFrom = (url) => url.replace(/^https?:\/\//i, "").replace(/\/$/, "") || null;

function profileFrom(description, website) {
  const m = description.match(/a tokenized (fomo|pump\.fun) profile: (https:\/\/\S+?)\.?(\s|$)/i);
  if (!m) return undefined;
  return { platform: m[1].toLowerCase() === "fomo" ? "fomo" : "pumpfun", url: m[2] || `https://${website}`, ...(/unofficial:/i.test(description) ? { unofficial: true } : {}) };
}

/** A launch's card from chain, or null when the token isn't a Zoza launch. */
async function readLaunch(log) {
  const t = { address: log.args.token, abi: tokenAbi };
  const [name, symbol, info] = await Promise.all([
    client.readContract({ ...t, functionName: "name" }),
    client.readContract({ ...t, functionName: "symbol" }),
    client.readContract({ ...t, functionName: "getTokenInfo" }),
  ]);
  const [, logo, description, socials] = info;
  if (!ZOZA_MARK.test(description)) return null;
  const website = siteFrom(socials.website);
  return {
    name,
    ticker: symbol,
    x: handleFrom(socials.twitter),
    website,
    address: log.args.token,
    curve: log.args.curve,
    logo: logo || undefined,
    block: Number(log.blockNumber),
    creator: log.args.deployer,
    tx: log.transactionHash,
    profile: profileFrom(description, website),
  };
}

async function stampTimes(tokens) {
  const times = new Map();
  await inBatches([...new Set(tokens.filter((t) => !t.createdAt).map((t) => t.block))], 8, async (b) => {
    try {
      const block = await client.getBlock({ blockNumber: BigInt(b) });
      times.set(b, Number(block.timestamp) * 1000);
    } catch {
      // leave it out; the card shows no age
    }
  });
  for (const t of tokens) if (!t.createdAt) t.createdAt = times.get(t.block) ?? 0;
}

/** The newest factory launches that carry the Zoza mark. */
async function scanRecent() {
  const head = await client.getBlockNumber();
  const out = [];
  let size = BigInt(500_000);
  let end = head;
  const stop = head > SCAN_BLOCKS ? head - SCAN_BLOCKS : BigInt(0);
  while (end >= stop && out.length < SCAN_MAX) {
    const start = end - size + BigInt(1) > stop ? end - size + BigInt(1) : stop;
    try {
      const logs = await client.getLogs({ address: FACTORY, event: factoryAbi[0], fromBlock: start, toBlock: end });
      out.push(...logs.reverse());
      end = start - BigInt(1);
    } catch (err) {
      if (size <= BigInt(10_000)) throw err;
      size /= BigInt(4);
    }
  }
  const cards = await inBatches(out.slice(0, SCAN_MAX), 8, (l) => readLaunch(l).catch(() => null));
  return { head: Number(head), tokens: cards.filter(Boolean) };
}

/** Every launch recorded in Blob, newest first. */
async function recorded() {
  if (!HAS_BLOB) return [];
  const blobs = [];
  let cursor;
  do {
    const page = await list({ prefix: PREFIX, cursor, limit: 1000 });
    blobs.push(...page.blobs);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor && blobs.length < 5000);
  blobs.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
  const cards = await inBatches(blobs.slice(0, MAX_TOKENS), 10, async (b) => {
    try {
      const r = await fetch(b.url, { signal: AbortSignal.timeout(8_000) });
      return r.ok ? await r.json() : null;
    } catch {
      return null;
    }
  });
  return cards.filter((c) => c && /^0x[0-9a-fA-F]{40}$/.test(c.address));
}

async function readBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") return JSON.parse(req.body);
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

async function register(req, res) {
  res.setHeader("cache-control", "no-store");
  if (!HAS_BLOB) return res.status(503).json({ error: "Launch records aren’t set up on this site yet." });
  let tx;
  try {
    tx = String((await readBody(req)).tx || "");
  } catch {
    return res.status(400).json({ error: "Bad JSON" });
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return res.status(400).json({ error: "tx must be a transaction hash" });
  try {
    let receipt;
    try {
      receipt = await client.getTransactionReceipt({ hash: tx });
    } catch (err) {
      if (err?.name === "TransactionReceiptNotFoundError") return res.status(404).json({ error: "That transaction isn’t on Robinhood Chain (yet)." });
      throw err;
    }
    if (receipt.status !== "success") return res.status(422).json({ error: "That transaction failed." });
    let log = null;
    for (const l of receipt.logs) {
      if (l.address.toLowerCase() !== FACTORY.toLowerCase()) continue;
      try {
        const ev = decodeEventLog({ abi: factoryAbi, data: l.data, topics: l.topics });
        if (ev.eventName === "TokenLaunched") log = { ...l, args: ev.args };
      } catch {
        // another factory event
      }
    }
    if (!log) return res.status(422).json({ error: "That transaction didn’t launch a token on the launchpad." });
    const card = await readLaunch(log);
    if (!card) return res.status(422).json({ error: "That token wasn’t launched with Zoza." });
    await stampTimes([card]);
    await put(`${PREFIX}${card.address.toLowerCase()}.json`, JSON.stringify(card), {
      access: "public",
      contentType: "application/json",
      addRandomSuffix: false,
      allowOverwrite: true,
      cacheControlMaxAge: 60,
    });
    return res.status(200).json({ ok: true, token: card });
  } catch {
    return res.status(502).json({ error: "Robinhood Chain did not respond. Try again." });
  }
}

export default async function handler(req, res) {
  if (req.method === "POST") return register(req, res);
  try {
    const [saved, scan] = await Promise.all([recorded().catch(() => []), scanRecent().catch(() => null)]);
    if (!scan && !saved.length) throw new Error("no source answered");
    const scanned = scan?.tokens ?? [];
    await stampTimes(scanned);
    const byAddress = new Map();
    for (const t of [...scanned, ...saved]) byAddress.set(t.address.toLowerCase(), t);
    const tokens = [...byAddress.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)).slice(0, MAX_TOKENS);
    res.setHeader("cache-control", "public, s-maxage=60, stale-while-revalidate=600");
    return res.status(200).json({ head: scan?.head ?? null, recorded: HAS_BLOB, tokens });
  } catch {
    res.setHeader("cache-control", "no-store");
    return res.status(502).json({ error: "Robinhood Chain did not respond." });
  }
}
