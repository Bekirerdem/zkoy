// Zcash service seam: the engine emits MemoEvents; the server's SealQueue
// batches and persists them, and a service sends one multi-memo tx per batch
// (zingo) or pretends to (mock). The game stays playable with the mock alone.

import { MemoEvent } from "../engine/types";

export interface RoomWallet {
  address: string;
  ufvk: string;
}

export interface ZcashService {
  readonly kind: "zingo" | "mock";
  /** Create (or load) the room wallet; its UFVK is the ghost/audit key. */
  createRoomWallet(code: string): Promise<RoomWallet>;
  /** Create (or load) a receive-only player wallet, returns its UA. */
  createPlayerWallet(code: string, playerId: string): Promise<string>;
  /** Send one tx carrying every memo of the batch; resolves to its txid. */
  send(code: string, events: MemoEvent[]): Promise<string>;
  /** Last known chain height — the village clock tower. */
  height(): Promise<number>;
  /** Ops wallet spendable balance in zatoshis (null when unknown). */
  balance(): Promise<number | null>;
  /** Which chain the seals go to right now. */
  chainStatus?(): ChainStatus;
  /** Keep following the chain between sends; `gameOn` tells whether a game is being played. */
  watchChain?(gameOn: () => boolean): void;
}

export interface ChainStatus {
  /** Consensus branch ID the ops wallet follows, hex (`42e13092` = NU8); null before the first send. */
  branch: string | null;
  /** The light server in use; null when none of the configured ones is usable. */
  server: string | null;
  /** True while the ops wallet reads the chain again from its birthday: seals wait until it is done. */
  rebuilding: boolean;
}
