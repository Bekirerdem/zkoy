// Real Zcash service: drives zingo-cli (patched build with `network clearnet`,
// see docs/zingo-patch.md) as child processes.
//
// Faz 0 findings this design rests on:
// - zingo-cli v5 has no multi-account CLI: isolation = one wallet per data-dir.
//   Offline wallet creation is instant; the UA and UFVK are exported offline.
// - Mixnet transmit correspondents are mainnet-only → testnet sends MUST go
//   clearnet via `network clearnet` (our patch) inside a piped session.
// - quicksend accepts a multi-receiver JSON arg → one tx can carry many memos.
// - Memos are readable from the mempool already (no block wait for reads).

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join as joinPath } from "node:path";
import { MemoEvent } from "../engine/types";
import { NU7_BRANCH, NU8_BRANCH, type ServerState, pickServer, usableServer } from "./lightd";
import { ChainStatus, RoomWallet, ZcashService } from "./service";

// Defaults follow the workstation layout (repo next to zcash-camp, wallets in
// the home dir); every one of them is overridable by env for the VPS.
const REPO_ROOT = joinPath(import.meta.dir, "..", "..");
const ZINGO =
  process.env.ZINGO_BIN ??
  joinPath(
    REPO_ROOT,
    "..",
    "zcash-camp",
    "zingolib",
    "target",
    "release",
    process.platform === "win32" ? "zingo-cli.exe" : "zingo-cli",
  );
const OPS_DIR = process.env.ZKOY_OPS_DIR ?? joinPath(homedir(), ".zingo-testnet");
const WALLETS_ROOT =
  process.env.ZKOY_WALLETS_ROOT ?? joinPath(homedir(), ".zkoy-wallets");
// One light server, or several separated by commas in order of preference: the
// first usable one is taken (see `usableServer` and `pickServer` in lightd.ts).
const SERVERS = (
  process.env.ZKOY_LWD ??
  "https://testnet.zec.rocks:443,https://zaino.testnet.unsafe.zec.rocks:443,https://zcash.mysideoftheweb.com:19067"
)
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const NET = process.env.ZKOY_NET ?? "testnet";
// Sıfır değerli memo çıkışı testnet'te kabul ediliyor (24 Eyl, tx 6af293be…):
// mühür yalnız ücrete mal olur. Gerekirse env ile toz eklenir.
const DUST_ZATS = Number(process.env.ZKOY_DUST_ZATS ?? 0);

// ── Which chain the light server follows ─────────────────────────────────────
// Testnet split at NU8 (block 4,726,000). The zingo-cli fork knows both sides:
// with ZKOY_TESTNET_NU8=off it builds NU7 transactions for a server still on
// the pre-NU8 chain, without it NU8 ones (docs/zingo-patch.md). The server says
// which side it is on; when that changes the ops wallet holds blocks of a chain
// that no longer exists and is rebuilt from its birthday before the next send.

/**
 * What a send has to do, given the branch the wallet last followed and the
 * server's now. A wallet with no record (`null`) was last used by a build that
 * did not know NU8, so whatever it holds above the split is the pre-NU8 chain.
 */
export function chainPlan(last: string | null, now: string): { nu8: boolean; rescan: boolean } {
  return { nu8: now === NU8_BRANCH, rescan: (last ?? NU7_BRANCH) !== now };
}

/**
 * Does a failed send say that the wallet and the node are on different chains?
 * Two signs, both seen on 11 December 2026 when a light server swapped its node
 * but kept serving blocks of the abandoned chain: the node's tip is far past the
 * height the wallet built for, or a transaction the wallet asks for does not exist.
 */
export function looksOffChain(message: string): boolean {
  const m = message.match(/mined at a block Height\((\d+)\) greater than its expiry Height\((\d+)\)/);
  if (m && Number(m[1]) - Number(m[2]) > 200) return true;
  // The last one is pepper-sync itself giving up on a change deeper than it can follow.
  return /server returned invalid transaction|rescan required/.test(message);
}

const BRANCH_FILE = joinPath(WALLETS_ROOT, "chain-branch.json");
// Longer than the minute between two looks of `watchChain`, so a send finds a fresh answer.
const BRANCH_TTL_MS = 90_000;
/** The last look at the light servers: the usable ones, why the others are not, and the one in use. */
let chain: { usable: ServerState[]; why: string; at: number; state: ServerState | null } | null = null;

/** The branch the ops wallet follows, and whether it is still being read again after a reset. */
function savedChain(): { branch: string | null; rebuilding: boolean } {
  try {
    const j = JSON.parse(readFileSync(BRANCH_FILE, "utf8")) as { branch?: unknown; rebuilding?: unknown };
    return { branch: typeof j.branch === "string" ? j.branch : null, rebuilding: j.rebuilding === true };
  } catch {
    return { branch: null, rebuilding: false };
  }
}

function saveChain(branch: string | null, rebuilding: boolean): void {
  mkdirSync(WALLETS_ROOT, { recursive: true });
  writeFileSync(BRANCH_FILE, JSON.stringify({ branch, rebuilding, at: new Date().toISOString() }));
}

/**
 * The light server to talk to right now; the servers are looked at at most
 * once a minute. With `stay` the wallet keeps to the chain it is on while a
 * server for it works: only `followChain` asks without it, to move the wallet.
 * Throws when no server is usable: a send then fails at once and the seal
 * queue tries again later, instead of a wallet session waiting out its timers
 * against a server that cannot serve its own chain.
 */
async function lightServer(stay = true): Promise<ServerState> {
  // Only Testnet has split; elsewhere the first server is taken as it is.
  if (NET !== "testnet") return { server: SERVERS[0]!, branch: "", height: 0, node: "" };
  if (!chain || Date.now() - chain.at > BRANCH_TTL_MS) {
    const why: string[] = [];
    const usable: ServerState[] = [];
    const answers = await Promise.allSettled(SERVERS.map((s) => usableServer(s, 8_000)));
    answers.forEach((a, i) => {
      if (a.status === "fulfilled") usable.push(a.value);
      else why.push(`${SERVERS[i]}: ${String(a.reason).slice(0, 160)}`);
    });
    chain = { usable, why: why.join("; "), at: Date.now(), state: chain?.state ?? null };
  }
  const picked = pickServer(chain.usable, savedChain().branch, stay);
  if (picked?.server !== chain.state?.server || picked?.branch !== chain.state?.branch)
    console.error(
      picked
        ? `[zingo] light server: ${picked.server} (branch ${picked.branch}, ${picked.node}, height ${picked.height})`
        : `[zingo] no usable light server: ${chain.why || "the ones that work are on the pre-NU8 chain, which this wallet has left"}`,
    );
  chain.state = picked;
  if (!picked)
    throw new Error(`no usable light server: ${chain.why || "the ones that work are on the pre-NU8 chain, which this wallet has left"}`);
  return picked;
}

/** Environment for a zingo-cli process that builds or reads transactions on that server's chain. */
function chainEnv(on: ServerState): Record<string, string | undefined> {
  // zingolib reports the end of a sync only through tracing: without
  // RUST_LOG=info nothing on stderr marks it and a session waits out its timer.
  const env: Record<string, string | undefined> = { ...process.env, RUST_LOG: process.env.RUST_LOG ?? "info" };
  if (NET === "testnet" && on.branch !== NU8_BRANCH) env.ZKOY_TESTNET_NU8 = "off";
  else delete env.ZKOY_TESTNET_NU8;
  return env;
}

const SYNC_DONE = /SYNC_SPAN=close|Sync successfully shutdown|Sync completed/;

/**
 * `balance` prints `confirmed_<pool>_balance: 215_000` lines, not JSON.
 * Spendable = confirmed shielded pools (ironwood, orchard, sapling).
 */
export function parseShieldedBalance(text: string): number | null {
  let total = 0;
  let found = false;
  for (const m of text.matchAll(/confirmed_(ironwood|orchard|sapling)_balance:\s*([\d_]+)/g)) {
    total += Number(m[2]!.replaceAll("_", ""));
    found = true;
  }
  return found ? total : null;
}

/** Extract the last balanced top-level JSON value from noisy CLI output. */
export function extractLastJson(out: string): unknown {
  let best: unknown = undefined;
  for (let i = 0; i < out.length; i++) {
    const ch = out[i];
    if (ch !== "{" && ch !== "[") continue;
    let depth = 0;
    let inStr = false;
    for (let j = i; j < out.length; j++) {
      const c = out[j];
      if (inStr) {
        if (c === "\\") j++;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === "{" || c === "[") depth++;
      else if (c === "}" || c === "]") {
        depth--;
        if (depth === 0) {
          try {
            best = JSON.parse(out.slice(i, j + 1));
          } catch {
            // not JSON after all; keep scanning
          }
          i = j;
          break;
        }
      }
    }
  }
  return best;
}

/**
 * The quicksend argument travels inside single quotes on zingo-cli's command
 * line, so it must not contain one. An apostrophe in a name or a will is
 * written as its JSON escape ('): the wallet's JSON parser turns it back,
 * and the memo on chain is byte for byte the memo that was hashed into the
 * gameroot. (It used to be deleted, which changed the sealed text.)
 */
export function quicksendArg(
  receivers: Array<{ address: string; amount: number; memo: string }>,
): string {
  return JSON.stringify(receivers).replaceAll("'", "\\u0027");
}

// NOT (17 Ağu): zingo süreçlerinin önceliği, istek yolunu asan per-spawn
// PowerShell yerine sunucudan bağımsız bir gözcü döngüyle düşürülür
// (bkz. docs/archive/DEMO-v1.md — "öncelik gözcüsü"). ZK proving aksi halde tüm
// çekirdekleri doyurup faz sayaçlarını geciktiriyor.

/** One in-flight process per data-dir — zingo wallets are single-writer. */
const locks = new Map<string, Promise<unknown>>();
async function withWalletLock<T>(dir: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(dir) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(dir, next);
  return next;
}

async function runOffline(dataDir: string, cmd: string[]): Promise<unknown> {
  return withWalletLock(dataDir, async () => {
    const p = Bun.spawn(
      [ZINGO, "--chain", NET, "--data-dir", dataDir, "--offline", ...cmd],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(p.stdout).text();
    const err = await new Response(p.stderr).text();
    if ((await p.exited) !== 0)
      throw new Error(`zingo offline ${cmd[0]} failed: ${err || out}`);
    return extractLastJson(out);
  });
}

/**
 * Online piped session. The session's background sync races any send:
 * proposing from stale state reports "Insufficient balance (have 0)". The
 * sweep bootstrap time varies (10-60s), so a fixed grace is not enough — we
 * stream stderr and hold the commands until the sync-completed marker (or
 * the sweep-failed marker, in which case disk state is all we will get).
 */
const SYNC_WAIT_MS = Number(process.env.ZKOY_SYNC_WAIT_MS ?? 120_000);
const LOG_DIR = joinPath(WALLETS_ROOT, "logs");
let sessionSeq = 0;

async function runOnlineSession(
  dataDir: string,
  cmds: string[],
  timeoutMs = 300_000,
): Promise<string> {
  return withWalletLock(dataDir, async () => {
    const on = await lightServer();
    // A piped session counts as interactive, and an interactive zingo-cli writes
    // its tracing to a log file, not to stderr: the end-of-sync marker is read
    // from there. (Watching stderr alone, every send waited out SYNC_WAIT_MS.)
    mkdirSync(LOG_DIR, { recursive: true });
    const logFile = joinPath(LOG_DIR, `session-${process.pid}-${++sessionSeq}.log`);
    const log = (): string => {
      try {
        return readFileSync(logFile, "utf8");
      } catch {
        return "";
      }
    };
    const p = Bun.spawn(
      [ZINGO, "--chain", NET, "--server", on.server, "--data-dir", dataDir, "--log-file", logFile],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: chainEnv(on) },
    );
    const killer = setTimeout(() => p.kill(), timeoutMs);
    const decoder = new TextDecoder();
    let errBuf = "";
    let outBuf = "";
    const errPump = (async () => {
      for await (const chunk of p.stderr) errBuf += decoder.decode(chunk);
    })();
    const outPump = (async () => {
      for await (const chunk of p.stdout) outBuf += decoder.decode(chunk);
    })();

    p.stdin.write("network clearnet\n");
    const deadline = Date.now() + SYNC_WAIT_MS;
    while (Date.now() < deadline) {
      if (SYNC_DONE.test(errBuf) || SYNC_DONE.test(log()) || /no sync indexer selected/.test(errBuf)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    p.stdin.write(cmds.join("\n") + "\nquit\n");
    p.stdin.end();

    await Promise.all([outPump, errPump]);
    const exit = await p.exited;
    clearTimeout(killer);
    rmSync(logFile, { force: true });
    // A txid on stdout means the transaction was built and handed to the
    // network. An unrelated "Error:" line in the info log (sync noise) must not
    // void it: the queue would send the same memos a second time.
    const sent = /"txids"\s*:\s*\[\s*"[0-9a-f]{64}"/.test(outBuf);
    if (exit !== 0 || (/Error:/.test(errBuf) && !sent))
      throw new Error(
        `zingo session failed:\n--- stderr ---\n${errBuf.slice(-1200)}\n--- stdout ---\n${outBuf.slice(-800)}`,
      );
    return outBuf;
  });
}

const RESCAN_TIMEOUT_MS = Number(process.env.ZKOY_RESCAN_TIMEOUT_MS ?? 2 * 60 * 60_000);
/** Sends failing this many times in a row make the next one rescan first… */
const STUCK_AFTER = 3;
/** …but no more often than this. */
const RESCAN_GAP_MS = Number(process.env.ZKOY_RESCAN_GAP_MS ?? 60 * 60_000);
/** A sync attempt shorter than this got nowhere; five of them in a row end the rebuild for now. */
const SYNC_IDLE_MS = 20_000;

/**
 * Rebuilding the ops wallet takes two steps, because reading the chain again
 * from the wallet's birthday can run for the better part of an hour:
 *
 * 1. `resetWallet` drops everything the wallet learned from the chain;
 * 2. `syncWallet` reads it again and returns only when that is done.
 *
 * The second step picks up where an interrupted one stopped, so a restart or a
 * timeout in the middle does not throw the progress away.
 */
async function resetWallet(dataDir: string, on: ServerState): Promise<void> {
  return withWalletLock(dataDir, async () => {
    const p = Bun.spawn(
      [ZINGO, "--chain", NET, "--server", on.server, "--data-dir", dataDir],
      { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: chainEnv(on) },
    );
    const killer = setTimeout(() => p.kill(), 180_000);
    p.stdin.write("network clearnet\nrescan\nquit\n");
    p.stdin.end();
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    await p.exited;
    clearTimeout(killer);
    if (!/Launching rescan/.test(out))
      throw new Error(`zingo rescan did not start:\n--- stderr ---\n${err.slice(-800)}\n--- stdout ---\n${out.slice(-400)}`);
  });
}

/**
 * The reason zingo-cli gave, on one line: its `error:` line and the `caused by:`
 * chain under it. Leads the thrown message, so the cut the log makes keeps it.
 */
export function zingoCause(stderr: string): string {
  const said = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /^(error|caused by):/i.test(l))
    .map((l) => l.replace(/^(error|caused by):\s*/i, ""));
  return said.length ? said.join(" < ").slice(-320) : "no reason given";
}

async function syncWallet(dataDir: string): Promise<void> {
  return withWalletLock(dataDir, async () => {
    const deadline = Date.now() + RESCAN_TIMEOUT_MS;
    let idle = 0;
    for (;;) {
      const on = await lightServer();
      const began = Date.now();
      const p = Bun.spawn(
        [ZINGO, "--chain", NET, "--server", on.server, "--data-dir", dataDir, "--waitsync", "height"],
        { stdout: "pipe", stderr: "pipe", env: chainEnv(on) },
      );
      const killer = setTimeout(() => p.kill(), Math.max(1_000, deadline - Date.now()));
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      const exit = await p.exited;
      clearTimeout(killer);
      const height = (extractLastJson(out) as { height?: number } | undefined)?.height;
      if (exit === 0 && !/Sync error/i.test(err) && height) return;
      // Public servers cut long block streams; what was read so far is saved, so
      // the next attempt goes on from there. Attempts that end at once read nothing.
      idle = Date.now() - began < SYNC_IDLE_MS ? idle + 1 : 0;
      if (idle >= 5 || Date.now() > deadline)
        throw new Error(
          `zingo sync did not finish: ${zingoCause(err)}\n--- stderr ---\n${err.slice(-800)}\n--- stdout ---\n${out.slice(-400)}`,
        );
      await new Promise((r) => setTimeout(r, 3_000));
    }
  });
}

export class ZingoService implements ZcashService {
  readonly kind = "zingo" as const;

  constructor() {
    // Cache'i açılışta ısıt: kilit henüz boşken bir kez dolarsa perde asla
    // "yükseklik 0" göstermez (29 Ağu provası — oyun boyunca 0 kaldı).
    void this.height();
  }
  private rooms = new Map<string, RoomWallet>();
  private playerAddrs = new Map<string, string>(); // `${code}/${playerId}` → UA

  private roomDir(code: string): string {
    return joinPath(WALLETS_ROOT, code, "room");
  }
  private playerDir(code: string, playerId: string): string {
    return joinPath(WALLETS_ROOT, code, "players", playerId);
  }

  private async walletAddress(dataDir: string): Promise<string> {
    const json = (await runOffline(dataDir, ["addresses"])) as Array<{
      encoded_address: string;
    }>;
    const ua = json?.[0]?.encoded_address;
    if (!ua) throw new Error(`no address in wallet ${dataDir}`);
    return ua;
  }

  async createRoomWallet(code: string): Promise<RoomWallet> {
    const cached = this.rooms.get(code);
    if (cached) return cached;
    const dir = this.roomDir(code);
    const address = await this.walletAddress(dir);
    const ufvkJson = (await runOffline(dir, ["export_ufvk"])) as {
      ufvk: string;
    };
    const wallet = { address, ufvk: ufvkJson.ufvk };
    this.rooms.set(code, wallet);
    return wallet;
  }

  async createPlayerWallet(code: string, playerId: string): Promise<string> {
    const key = `${code}/${playerId}`;
    const cached = this.playerAddrs.get(key);
    if (cached) return cached;
    const ua = await this.walletAddress(this.playerDir(code, playerId));
    this.playerAddrs.set(key, ua);
    return ua;
  }

  /** One multi-receiver quicksend; the server's SealQueue retries on throw. */
  async send(code: string, events: MemoEvent[]): Promise<string> {
    try {
      await this.followChain();
      const txid = await this.sendBatch(code, events);
      this.failsInARow = 0;
      return txid;
    } catch (e) {
      const msg = String(e);
      // A server that is merely down must not cost a rebuild: only failures that
      // say the wallet and the node disagree about the chain are counted.
      this.failsInARow = looksOffChain(msg) ? this.failsInARow + 1 : 0;
      // Süresi dolmuş imzalı tx cüzdanda takılı kalır: notları rehin tutar
      // ("have 0") ve her denemede yeniden gönderilir (asla geçemez).
      // Tespit edince söküyoruz — kuyruk kendini iyileştirir (17 Ağu dersi).
      const stuck = msg.match(/transaction::Hash\("([0-9a-f]{64})"\)/);
      if (stuck && /expiry Height/.test(msg)) {
        try {
          await runOffline(OPS_DIR, ["remove_transaction", stuck[1]!]);
          console.error(`[zingo] süresi dolmuş tx söküldü: ${stuck[1]}`);
        } catch (re) {
          console.error("[zingo] remove_transaction başarısız:", re);
        }
      }
      throw e;
    }
  }

  /**
   * Also follows the chain between sends, once a minute. Reading the chain
   * again takes more than an hour, so a move to another chain should happen
   * while nobody plays: `gameOn` says whether a game is being played, and while
   * one is the wallet stays on its chain as long as a server for it works.
   */
  watchChain(gameOn: () => boolean): void {
    this.gameOn = gameOn;
    const tick = () => {
      if (this.following) return;
      void this.followChain().catch((e) => console.error("[zingo] following the chain:", String(e).slice(0, 400)));
    };
    tick();
    setInterval(tick, 60_000).unref?.();
  }
  private gameOn: (() => boolean) | null = null;
  private following: Promise<void> | null = null;

  /** One at a time: a send that arrives during a rebuild waits for it. */
  private followChain(): Promise<void> {
    const run = (this.following ?? Promise.resolve())
      .catch(() => {})
      .then(() => this.followChainNow())
      .finally(() => {
        if (this.following === run) this.following = null;
      });
    this.following = run;
    return run;
  }

  /**
   * If the light server to use follows another branch than the one the ops
   * wallet was last synced on, rebuild the wallet first. The rebuild is
   * written down as unfinished until the chain has been read again, so one that
   * is cut short goes on with the next send or the next look.
   */
  private async followChainNow(): Promise<void> {
    const on = await lightServer(this.gameOn?.() ?? false);
    const now = on.branch;
    const known = NET === "testnet";
    const last = savedChain().branch;
    const moved = known && chainPlan(last, now).rescan;
    // The same branch can still hide a replaced chain (a server that swapped its
    // node but served stale blocks for a while did exactly that). Sends that keep
    // failing are the symptom; the wallet is rebuilt, at most once per gap.
    const stuck = this.failsInARow >= STUCK_AFTER && Date.now() - this.rescannedAt > RESCAN_GAP_MS;
    if (moved || stuck) {
      console.error(
        moved
          ? `[zingo] light server follows branch ${now}, the ops wallet was on ${last ?? "an unrecorded one"}: rescanning`
          : `[zingo] ${this.failsInARow} sends failed in a row: rescanning the ops wallet`,
      );
      this.rescannedAt = Date.now();
      await resetWallet(OPS_DIR, on);
      saveChain(known ? now : last, true);
      this.failsInARow = 0;
    } else if (known && last === null) saveChain(now, false);
    // Also true after a restart or a timeout in the middle of an earlier rebuild.
    const state = savedChain();
    if (state.rebuilding) {
      await syncWallet(OPS_DIR);
      saveChain(state.branch, false);
      console.error("[zingo] ops wallet read again from its birthday");
    }
  }
  private failsInARow = 0;
  private rescannedAt = 0;

  /** Where the seals go right now; shown on /stats. */
  chainStatus(): ChainStatus {
    const saved = savedChain();
    return {
      branch: saved.branch,
      server: chain?.state?.server ?? null,
      rebuilding: saved.rebuilding,
    };
  }

  /** Ops wallet spendable zatoshis (offline read of the last synced state). */
  async balance(): Promise<number | null> {
    try {
      const text = await withWalletLock(OPS_DIR, async () => {
        const p = Bun.spawn(
          [ZINGO, "--chain", NET, "--data-dir", OPS_DIR, "--offline", "balance"],
          { stdout: "pipe", stderr: "pipe" },
        );
        const out = await new Response(p.stdout).text();
        await p.exited;
        return out;
      });
      return parseShieldedBalance(text);
    } catch {
      return null;
    }
  }

  private async sendBatch(code: string, events: MemoEvent[]): Promise<string> {
    const room = await this.createRoomWallet(code);
    const receivers: Array<{ address: string; amount: number; memo: string }> =
      [];
    for (const e of events) {
      const address =
        e.to === "room"
          ? room.address
          : await this.createPlayerWallet(code, e.to.player);
      receivers.push({
        address,
        amount: e.zats && e.zats > 0 ? e.zats : DUST_ZATS,
        memo: JSON.stringify(e.memo),
      });
    }
    const out = await runOnlineSession(OPS_DIR, [`quicksend '${quicksendArg(receivers)}'`]);
    const json = extractLastJson(out) as { txids?: string[] } | undefined;
    const txid = json?.txids?.[0];
    if (!txid) throw new Error(`quicksend returned no txid: ${out.slice(-1500)}`);
    return txid;
  }

  // Never await the wallet lock here: a busy seal queue holds OPS_DIR for
  // minutes, and this is on the GET state path — 29 Ağu provası: state 72sn
  // askıda kaldı. Serve stale, refresh in the background.
  private heightCache = { value: 0, at: 0 };
  private heightRefreshing = false;
  async height(): Promise<number> {
    if (Date.now() - this.heightCache.at >= 45_000 && !this.heightRefreshing) {
      this.heightRefreshing = true;
      void runOffline(OPS_DIR, ["height"])
        .then((raw) => {
          const h =
            typeof raw === "number"
              ? raw
              : Number((raw as { height?: number })?.height ?? 0);
          if (h > 0) this.heightCache = { value: h, at: Date.now() };
        })
        .catch(() => {
          // stale clock beats a dead clock on stage
        })
        .finally(() => {
          this.heightRefreshing = false;
        });
    }
    return this.heightCache.value;
  }

  async readRoomMemos(code: string): Promise<string[]> {
    const dir = this.roomDir(code);
    const out = await withWalletLock(dir, async () => {
      const on = await lightServer();
      const p = Bun.spawn(
        [ZINGO, "--chain", NET, "--server", on.server, "--data-dir", dir, "--waitsync", "messages"],
        { stdout: "pipe", stderr: "pipe", env: chainEnv(on) },
      );
      const text = await new Response(p.stdout).text();
      await p.exited;
      return text;
    });
    const json = extractLastJson(out) as
      | { value_transfers?: Array<{ memos?: string[] }> }
      | undefined;
    return (json?.value_transfers ?? []).flatMap((t) => t.memos ?? []);
  }
}
