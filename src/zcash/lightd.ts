// Asks a lightwalletd server which consensus branch it follows (GetLightdInfo).
//
// Testnet split when NU8 activated at block 4,726,000 (December 2026): for a
// while the public light servers kept serving the pre-NU8 chain. A transaction
// has to carry the branch ID of the chain it is sent to, so the wallet is told
// which one the server is on before every send. One unary gRPC call over
// HTTP/2, decoded by hand: no generated code, no dependency.

import http2 from "node:http2";

/** Branch ID of NU8 (ZIP 280), as lightwalletd reports it. */
export const NU8_BRANCH = "42e13092";
/** Branch ID of NU7, the last upgrade before it: what a pre-NU8 node still reports. */
export const NU7_BRANCH = "77190ad9";

export interface LightdInfo {
  /** Consensus branch ID at the server's tip, lowercase hex without `0x`. */
  branch: string;
  height: number;
  /** The full node behind the server, e.g. `/Zebra:8.0.0/`. */
  node: string;
}

/** Top-level fields of a protobuf message: field number → values in order. */
export function decodeFields(buf: Uint8Array): Map<number, Array<number | Uint8Array>> {
  const out = new Map<number, Array<number | Uint8Array>>();
  let i = 0;
  const varint = (): number => {
    let x = 0;
    let scale = 1;
    for (;;) {
      if (i >= buf.length) throw new Error("truncated varint");
      const b = buf[i++]!;
      x += (b & 0x7f) * scale;
      if (b < 0x80) return x;
      scale *= 128;
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    let value: number | Uint8Array;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error("truncated field");
      value = buf.subarray(i, i + len);
      i += len;
    } else if (wire === 1) {
      value = 0;
      i += 8;
    } else if (wire === 5) {
      value = 0;
      i += 4;
    } else throw new Error(`unsupported wire type ${wire}`);
    const list = out.get(field) ?? [];
    list.push(value);
    out.set(field, list);
  }
  return out;
}

/** LightdInfo: consensusBranchId = 6, blockHeight = 7, zcashdSubversion = 14. */
export function parseLightdInfo(message: Uint8Array): LightdInfo {
  const f = decodeFields(message);
  const text = (n: number): string => {
    const v = f.get(n)?.[0];
    return v instanceof Uint8Array ? new TextDecoder().decode(v) : "";
  };
  const height = f.get(7)?.[0];
  const branch = text(6).toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{8}$/.test(branch)) throw new Error(`lightd info without a branch id: "${branch}"`);
  return { branch, height: typeof height === "number" ? height : 0, node: text(14) };
}

/** One unary gRPC call over HTTP/2; rejects when the server sends no message back. */
function unary(server: string, method: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const session = http2.connect(server);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      session.close();
      fn();
    };
    const timer = setTimeout(() => {
      session.destroy();
      finish(() => reject(new Error(`${method} timed out after ${timeoutMs} ms`)));
    }, timeoutMs);
    session.on("error", (e) => finish(() => reject(e)));
    const req = session.request({
      ":method": "POST",
      ":path": `/cash.z.wallet.sdk.rpc.CompactTxStreamer/${method}`,
      "content-type": "application/grpc",
      te: "trailers",
    });
    const chunks: Buffer[] = [];
    let status = "";
    req.on("data", (d: Buffer) => chunks.push(d));
    req.on("trailers", (t) => (status = `${String(t["grpc-status"] ?? "")} ${String(t["grpc-message"] ?? "")}`.trim()));
    req.on("error", (e) => finish(() => reject(e)));
    req.on("end", () =>
      finish(() => {
        // gRPC frame: 1 byte compression flag, 4 bytes length, then the message.
        const all = Buffer.concat(chunks);
        if (all.length < 5) reject(new Error(`${method}: no reply${status ? ` (grpc ${status.slice(0, 160)})` : ""}`));
        else resolve(new Uint8Array(all.subarray(5, 5 + all.readUInt32BE(1))));
      }),
    );
    const head = Buffer.alloc(5);
    head.writeUInt32BE(body.length, 1);
    req.end(Buffer.concat([head, body]));
  });
}

export async function lightdInfo(server: string, timeoutMs = 15_000): Promise<LightdInfo> {
  return parseLightdInfo(await unary(server, "GetLightdInfo", new Uint8Array(0), timeoutMs));
}

/** Hash of the block at `height` as block explorers print it (CompactBlock.hash = 3, byte-reversed). */
export async function blockHash(server: string, height: number, timeoutMs = 15_000): Promise<string> {
  const id: number[] = [0x08]; // BlockID.height = 1
  for (let n = height; ; n = Math.floor(n / 128)) {
    if (n > 127) id.push((n & 0x7f) | 0x80);
    else {
      id.push(n);
      break;
    }
  }
  const hash = decodeFields(await unary(server, "GetBlock", new Uint8Array(id), timeoutMs)).get(3)?.[0];
  if (!(hash instanceof Uint8Array) || hash.length !== 32) throw new Error(`GetBlock ${height}: reply without a hash`);
  return Buffer.from(hash).reverse().toString("hex");
}

/**
 * The canonical NU8 chain on Testnet, from the Zebra 8.0.0-rc.1 release notes
 * (11 December 2026). Two other chains carry on above block 4,726,000: the one
 * of pre-NU8 nodes, and the one of 8.0.0-rc.0, which left at block 4,727,361
 * while reporting the NU8 branch ID too.
 */
export const NU8_CHECKPOINTS: ReadonlyArray<{ height: number; starts: string; ends?: string }> = [
  { height: 4_726_000, starts: "0000192b58c1", ends: "bad04b6d" },
  { height: 4_727_361, starts: "000007071846" },
];

export interface ServerState extends LightdInfo {
  server: string;
}

/**
 * A server is usable when it answers, hands out the block at its own tip and,
 * if it says NU8, serves the canonical NU8 blocks. Each of the three failed on
 * a public server on the day of the split: one kept answering with the new
 * branch ID while it could no longer parse a single block of the new chain.
 */
export async function usableServer(server: string, timeoutMs = 15_000): Promise<ServerState> {
  const info = await lightdInfo(server, timeoutMs);
  await blockHash(server, info.height, timeoutMs);
  if (info.branch === NU8_BRANCH)
    for (const c of NU8_CHECKPOINTS) {
      const hash = await blockHash(server, c.height, timeoutMs);
      if (!hash.startsWith(c.starts) || !hash.endsWith(c.ends ?? ""))
        throw new Error(`block ${c.height} is ${hash.slice(0, 16)}…, not the canonical NU8 block`);
    }
  return { server, ...info };
}

/**
 * Which of the usable servers (in order of preference) the wallet should talk
 * to. The NU8 chain is the one that lasts, so a server on it wins as soon as
 * one works; and the move is one-way: a wallet already on NU8 waits for its
 * chain to come back rather than write seals to the abandoned one again.
 *
 * Moving costs a rebuild of the wallet, so with `stay` it keeps to the chain it
 * is on (a wallet with no record: the pre-NU8 one) while a server for it works.
 */
export function pickServer(usable: ServerState[], walletBranch: string | null, stay = false): ServerState | null {
  const same = usable.find((s) => s.branch === (walletBranch ?? NU7_BRANCH));
  if (stay && same) return same;
  const nu8 = usable.find((s) => s.branch === NU8_BRANCH);
  if (nu8) return nu8;
  if (walletBranch === NU8_BRANCH) return null;
  return usable[0] ?? null;
}
