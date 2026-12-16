// FLOP Testnet agent faucet claim, following the official guide
// https://flop.network/llms.txt ("Get Testnet FLOP").
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady, mnemonicValidate } from "@polkadot/util-crypto";
import { stringToU8a, u8aToHex } from "@polkadot/util";
import { readFileSync, writeFileSync } from "node:fs";

const GENESIS = "0x918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";
const FAUCET = "https://faucet.flop.network";
const RPC = "https://testnet.flop.network/";
const SEND = process.env.SEND === "true";
const HEADERS = { "user-agent": "flop-testnet-agent/1.0", accept: "application/json" };

// ---- Claim memory: what was claimed in the last 24 hours, and when the faucet allows the next claim ----
const MEMORY_FILE = ".claim-memory.json";
const DAY_LIMIT = Number(process.env.CLAIM_DAY_LIMIT || 1000); // FLOP per rolling 24 hours; at this total the agent rests
const DAY_MS = 24 * 3600 * 1000;

function loadMemory(now = Date.now()) {
  try {
    const m = JSON.parse(readFileSync(MEMORY_FILE, "utf8"));
    const claims = Array.isArray(m.claims) ? m.claims.filter((c) => now - Number(c.t) < DAY_MS && Number(c.flop) > 0) : [];
    return { resumeAt: Number(m.resumeAt) || 0, reason: String(m.reason || ""), claims };
  } catch {
    return { resumeAt: 0, reason: "", claims: [] };
  }
}
function saveMemory(m) {
  try { writeFileSync(MEMORY_FILE, JSON.stringify(m)); } catch {}
}

// The amount of a successful claim, read from whichever field of the answer holds it (the format is not published).
function grantedFlop(o, depth = 0) {
  if (!o || typeof o !== "object" || depth > 3) return null;
  for (const [k, v] of Object.entries(o)) {
    if (!/flop|amount/i.test(k) || /fee|cap|limit|remain|balance|retry|nonce|min|max/i.test(k)) continue;
    if ((typeof v === "number" || typeof v === "string") && /^\d+(\.\d+)?$/.test(String(v))) {
      let n = Number(v);
      if (n > 1e12) n /= 1e18; // an amount in the smallest unit
      if (n > 0 && n <= 1e6) return { flop: n, field: k };
    }
  }
  for (const v of Object.values(o)) {
    const x = grantedFlop(v, depth + 1);
    if (x) return x;
  }
  return null;
}

// After a successful claim: add it to the 24-hour list and rest when the total reaches the daily limit.
function recordSuccess(memory, answer, now = Date.now()) {
  const g = grantedFlop(answer);
  if (!g) {
    return { memory: { ...memory, resumeAt: 0 }, note: "the answer has no amount field, so the daily total is not counted; the faucet's own limit still applies" };
  }
  const claims = [...memory.claims, { t: now, flop: g.flop }];
  const total = claims.reduce((a, c) => a + c.flop, 0);
  let resumeAt = 0;
  let reason = "";
  if (total >= DAY_LIMIT) {
    let sum = total;
    for (const c of [...claims].sort((a, b) => a.t - b.t)) {
      sum -= c.flop;
      resumeAt = c.t + DAY_MS;
      if (sum < DAY_LIMIT) break;
    }
    reason = `claimed ${total.toFixed(2)} FLOP in 24 hours, daily limit ${DAY_LIMIT} FLOP`;
  }
  return { memory: { resumeAt, reason, claims }, note: `claimed ${g.flop} FLOP (field ${g.field}); ${total.toFixed(2)} FLOP in the last 24 hours of ${DAY_LIMIT}` };
}

// After a refusal: remember the wait the faucet names when it is long (a daily cap), so no further request is sent before then.
function recordRefusal(memory, answer, now = Date.now()) {
  const a = answer || {};
  const d = a.details || {};
  let until = 0;
  const reason = String(a.reason || a.error || "");
  const t1 = Date.parse(d.nextEligibleAt || "");
  const t2 = Date.parse(d.nextFreeAt || "");
  if (!Number.isNaN(t1)) until = Math.max(until, t1);
  if (!Number.isNaN(t2)) until = Math.max(until, t2);
  const ra = Number(a.retryAfterSeconds);
  if (ra > 0) until = Math.max(until, now + ra * 1000);
  const long = /daily_cap/i.test(reason) || (until - now) >= 10 * 60 * 1000;
  if (long && until > now) return { ...memory, resumeAt: until, reason: `the faucet said to wait (${reason || "refusal"})` };
  return memory;
}

function stop(msg) {
  console.error("STOP: " + msg);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function getJson(url, body) {
  const opts = body
    ? { method: "POST", headers: { ...HEADERS, "content-type": "application/json" }, body: JSON.stringify(body) }
    : { headers: HEADERS };
  const res = await fetch(url, opts);
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

// Reads a JSON answer for the checks. A rate limit (HTTP 429), a server error or an answer that is not JSON
// is a temporary problem, not proof of a wrong network: wait (as the answer asks) and try again, up to 3 times.
// With soft = true a persistent temporary problem returns null instead of stopping.
async function checkJson(url, body, label, soft = false) {
  let last = null;
  for (let i = 0; i < 3; i++) {
    let r;
    try { r = await getJson(url, body); } catch (e) { r = { status: 0, json: null, text: String(e && e.message ? e.message : e) }; }
    last = r;
    const temporary = r.status === 0 || r.status === 429 || r.status >= 500 || !r.json;
    if (!temporary) return r;
    const wait = Math.min(Math.max(Number(r.json && r.json.retry_after) || 0, 30), 120) * (i + 1);
    console.log(`${label}: temporary problem (HTTP ${r.status}): ${String(r.text).slice(0, 120).replace(/\s+/g, " ")}`);
    if (i < 2) {
      console.log(`${label}: waiting ${wait}s before try ${i + 2} of 3`);
      await sleep(wait * 1000);
    }
  }
  if (soft) {
    console.log(`${label} is temporarily unavailable (HTTP ${last.status}); this check is skipped`);
    return null;
  }
  stop(`${label} is temporarily unavailable (HTTP ${last.status}); this is not a network mismatch, the next run will try again`);
}

async function main() {
  // Resting: the daily limit was reached, or the faucet named a long wait. No request is sent until then.
  const memory0 = loadMemory();
  if (SEND && memory0.resumeAt > Date.now() && process.env.CLAIM_IGNORE_REST !== "true") {
    console.log(`CLAIM RESTING until ${new Date(memory0.resumeAt).toISOString()} (${memory0.reason}); no request was sent`);
    return;
  }

  const phrase = (process.env.AGENT_WALLET_SEED || "").trim().split(/\s+/).join(" ");
  if (!phrase) stop("AGENT_WALLET_SEED is not set");
  await cryptoWaitReady();
  if (!mnemonicValidate(phrase)) stop("the secret is not a valid seed phrase");

  // Official steps 1 and 2: check network and that grants are served.
  const chain = (await checkJson(`${FAUCET}/chain`, null, "faucet /chain")).json;
  if (chain.network !== "testnet" || chain.genesisHash !== GENESIS) {
    stop(`faucet /chain is not Testnet (network=${String(chain.network)}, genesis=${String(chain.genesisHash)})`);
  }
  // The public RPC is often overloaded ("Too many connections"). The faucet's own /chain and /limits already
  // report the genesis, so when the RPC cannot answer the check is skipped; a real mismatch still stops the claim.
  const rpcAnswer = await checkJson(RPC, { jsonrpc: "2.0", id: 1, method: "chain_getBlockHash", params: [0] }, "RPC chain_getBlockHash", true);
  if (rpcAnswer) {
    const rpc = rpcAnswer.json;
    if (rpc.error) stop(`RPC answered with an error, not a block hash: ${JSON.stringify(rpc.error).slice(0, 200)}`);
    if (rpc.result !== GENESIS) stop(`RPC block 0 does not match the Testnet genesis (got ${String(rpc.result)})`);
    console.log("RPC genesis check passed");
  } else {
    console.log("RPC genesis check skipped (the RPC is rate limited); relying on the genesis the faucet reports");
  }
  const limits = (await checkJson(`${FAUCET}/limits`, null, "faucet /limits")).json;
  // The faucet's own wallet can run dry ("low_balance", funded false). Waiting a few minutes does not help, so stop at once.
  const fstat = limits.faucet && limits.faucet.status;
  if (limits.network === "testnet" && fstat && fstat !== "open") {
    stop(`the faucet is not serving grants right now (status ${fstat}, balance ${String(limits.faucet.balanceFlop)} FLOP, minimum ${String(limits.faucet.minBalanceFlop)} FLOP); this is not a network problem, the next run will try again`);
  }
  const ok = limits.network === "testnet" && limits.faucet?.status === "open"
    && limits.faucet?.agent?.claimPath === "/v1/testnet/agent-claims";
  if (!ok) stop("faucet /limits is not ready");
  const claimGenesis = limits.claimService && limits.claimService.genesisHash;
  if (claimGenesis && claimGenesis !== GENESIS) stop(`faucet /limits reports another genesis (${String(claimGenesis)}); this is not the Testnet this script expects`);

  // Wallet address (SS58 prefix 42) from the seed. The seed is never printed.
  const pair = new Keyring({ type: "sr25519", ss58Format: 42 }).addFromMnemonic(phrase);
  const address = pair.address;
  const nonce = String(Date.now());
  const message = `flop-faucet-agent/v1|${GENESIS}|${address}|${nonce}`;
  console.log("Wallet address:", address);
  console.log("Message to sign:", message);

  if (!SEND) {
    console.log("DRY RUN: nothing was signed or sent.");
    return;
  }

  // Official steps 3 and 4: sign with the wallet's own key, then POST.
  const signature = u8aToHex(pair.sign(stringToU8a(message)));
  const r = await getJson(`${FAUCET}/v1/testnet/agent-claims`, { address, nonce, signature });
  console.log("HTTP", r.status);
  console.log(r.json ? JSON.stringify(r.json, null, 2) : r.text.slice(0, 500));
  if (r.status >= 200 && r.status < 300) {
    const out = recordSuccess(loadMemory(), r.json);
    saveMemory(out.memory);
    console.log("CLAIM MEMORY:", out.note);
    if (out.memory.resumeAt > Date.now()) console.log(`CLAIM RESTING until ${new Date(out.memory.resumeAt).toISOString()} (${out.memory.reason})`);
  } else {
    const m = recordRefusal(loadMemory(), r.json);
    if (m.resumeAt > Date.now()) {
      saveMemory(m);
      console.log(`CLAIM MEMORY: resting until ${new Date(m.resumeAt).toISOString()} (${m.reason})`);
    }
    process.exit(1);
  }
}

main().catch((e) => stop(String(e && e.message ? e.message : e)));
