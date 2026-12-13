import { describe, expect, test } from "bun:test";
import { NU7_BRANCH, NU8_BRANCH, type ServerState, decodeFields, parseLightdInfo, pickServer } from "../src/zcash/lightd";
import { chainPlan, looksOffChain, zingoCause } from "../src/zcash/zingo";

/** Hand-encodes a LightdInfo with the fields the server fills in. */
function lightdInfoBytes(branch: string, height: number, node: string): Uint8Array {
  const text = (field: number, s: string) => {
    const b = new TextEncoder().encode(s);
    return [(field << 3) | 2, b.length, ...b];
  };
  const varint = (n: number) => {
    const out: number[] = [];
    while (n > 127) {
      out.push((n & 127) | 128);
      n = Math.floor(n / 128);
    }
    out.push(n);
    return out;
  };
  return new Uint8Array([
    ...text(1, "v0.6.3"),
    3 << 3, 1, // taddrSupport = true
    ...text(4, "test"),
    5 << 3, ...varint(280_000),
    ...text(6, branch),
    7 << 3, ...varint(height),
    ...text(14, node),
  ]);
}

describe("light server info", () => {
  test("reads branch, height and node from a LightdInfo message", () => {
    const info = parseLightdInfo(lightdInfoBytes("77190ad9", 4_728_274, "/Zakura:1.9.1/"));
    expect(info).toEqual({ branch: "77190ad9", height: 4_728_274, node: "/Zakura:1.9.1/" });
  });

  test("normalises the branch id", () => {
    expect(parseLightdInfo(lightdInfoBytes("0x42E13092", 4_730_000, "/Zebra:8.0.0/")).branch).toBe(NU8_BRANCH);
  });

  test("refuses a reply without a branch id", () => {
    expect(() => parseLightdInfo(lightdInfoBytes("", 1, ""))).toThrow();
    expect(() => parseLightdInfo(new Uint8Array([0x32, 0x05, 0x41]))).toThrow("truncated");
  });

  test("keeps repeated fields in order", () => {
    const f = decodeFields(new Uint8Array([0x08, 0x01, 0x08, 0xac, 0x02]));
    expect(f.get(1)).toEqual([1, 300]);
  });
});

describe("following the chain", () => {
  test("a server on the pre-NU8 chain gets NU7 transactions", () => {
    expect(chainPlan("77190ad9", "77190ad9")).toEqual({ nu8: false, rescan: false });
  });

  test("a server on NU8 gets NU8 transactions", () => {
    expect(chainPlan(NU8_BRANCH, NU8_BRANCH)).toEqual({ nu8: true, rescan: false });
  });

  test("a wallet with no recorded branch counts as pre-NU8: the build before this one knew nothing else", () => {
    expect(chainPlan(null, NU8_BRANCH)).toEqual({ nu8: true, rescan: true });
    expect(chainPlan(null, NU7_BRANCH)).toEqual({ nu8: false, rescan: false });
  });

  const at = (server: string, branch: string): ServerState => ({ server, branch, height: 1, node: "" });

  test("a working NU8 server wins over the order of preference", () => {
    const usable = [at("old", NU7_BRANCH), at("new", NU8_BRANCH)];
    expect(pickServer(usable, NU7_BRANCH)?.server).toBe("new");
    expect(pickServer(usable, null)?.server).toBe("new");
  });

  test("until one works, the first usable server is taken", () => {
    expect(pickServer([at("a", NU7_BRANCH), at("b", NU7_BRANCH)], null)?.server).toBe("a");
    expect(pickServer([], null)).toBeNull();
  });

  test("a wallet on NU8 never goes back to the abandoned chain", () => {
    expect(pickServer([at("old", NU7_BRANCH)], NU8_BRANCH)).toBeNull();
    expect(pickServer([at("old", NU7_BRANCH)], NU8_BRANCH, true)).toBeNull();
  });

  test("while a game is on the wallet stays on its chain, unless no server for it works", () => {
    const usable = [at("new", NU8_BRANCH), at("old", NU7_BRANCH)];
    expect(pickServer(usable, NU7_BRANCH, true)?.server).toBe("old");
    expect(pickServer(usable, null, true)?.server).toBe("old");
    expect(pickServer([at("new", NU8_BRANCH)], NU7_BRANCH, true)?.server).toBe("new");
    expect(pickServer(usable, NU8_BRANCH, true)?.server).toBe("new");
  });

  test("a wallet that pepper-sync cleared itself counts as off the chain", () => {
    expect(
      looksOffChain(
        "server returned blocks that could not be verified against wallet block data. exceeded max verification window. wallet data has been cleared as shard tree data cannot be truncated further. wallet rescan required.",
      ),
    ).toBe(true);
  });

  test("only failures that show a chain mismatch count towards a rebuild", () => {
    // 11 December 2026, testnet.zec.rocks after its node moved to the NU8 chain.
    const farAhead =
      'transaction must not be mined at a block Height(4732470) greater than its expiry Height(4728340), failing transaction transaction::Hash("5491")';
    expect(looksOffChain(farAhead)).toBe(true);
    expect(looksOffChain("Sync error: Error: server error\ncaused by: server returned invalid transaction. Unknown transaction format")).toBe(true);
    // An ordinary expired transaction is a few blocks late, not thousands.
    expect(looksOffChain("must not be mined at a block Height(4728345) greater than its expiry Height(4728340)")).toBe(false);
    expect(looksOffChain("transport error: connection refused")).toBe(false);
    expect(looksOffChain("Insufficient balance (have 0, need 10000)")).toBe(false);
  });

  test("the reason zingo-cli gave leads the error, innermost cause last", () => {
    const stderr = [
      "Launching sync task...",
      "error: Sync error.",
      "caused by: scan error",
      "caused by: server request failed",
      `caused by: code: 'Some requested entity was not found', message: "GetTransaction: getrawtransaction e5bf failed"`,
      "Save task shutdown successfully.",
    ].join("\n");
    expect(zingoCause(stderr)).toBe(
      `Sync error. < scan error < server request failed < code: 'Some requested entity was not found', message: "GetTransaction: getrawtransaction e5bf failed"`,
    );
    expect(zingoCause("Launching sync task...\n")).toBe("no reason given");
  });

  test("the wallet is rebuilt when the server changes chain, in either direction", () => {
    expect(chainPlan("77190ad9", NU8_BRANCH)).toEqual({ nu8: true, rescan: true });
    expect(chainPlan(NU8_BRANCH, "77190ad9")).toEqual({ nu8: false, rescan: true });
  });
});
