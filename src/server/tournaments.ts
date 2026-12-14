// Tournaments: an evening of games with one leaderboard (/e/<CODE>.json).
// Only a host who holds the key can open a table that counts for one, and only
// while it runs; the key itself is never in the repository, only its hash.
// A rehearsal tournament (`test: true`) labels its tables as tests, so its
// games never reach /stats or /games.

import { sha256Hex } from "../engine/fair";
import { ProtocolError } from "./protocol";

export interface Tournament {
  code: string;
  title: string;
  titleEn: string;
  /** sha256 of each host key; any one of them opens a table. */
  keyHashes: string[];
  from: number;
  to: number;
  test?: boolean;
  /** Prizes in US dollars by rank, paid in ZEC by the organisers outside the game. */
  prizesUsd?: number[];
}

export const TOURNAMENTS: Tournament[] = [
  {
    code: "BTU23",
    title: "BTÜ oyun gecesi",
    titleEn: "BTÜ game night",
    // The second key was made on the morning of the event, when the first
    // link could not be found; the first stays valid for whoever still has it.
    keyHashes: [
      "82432b39dea984d4e0797df03ca93815e7c4856b854277607313a5eb9c59f138",
      "96cc87399c862c8608ba0d93472f7f947ced53374d19d4e39e65ad7936a30e8d",
    ],
    // Zcash Kampüs at BTÜ, Tuesday 15 December 2026, 11.30. The code keeps the
    // first date's number because the host links were already handed out.
    from: Date.parse("2026-12-15T00:00:00+03:00"),
    to: Date.parse("2026-12-16T06:00:00+03:00"),
    prizesUsd: [50, 30, 20],
  },
  {
    code: "PROVA",
    title: "Turnuva provası",
    titleEn: "Tournament rehearsal",
    keyHashes: [
      "5a7c8f8f5086f4f23d82fcd6c5ba3d91155350e1880a1f1f7d89612d28b31f77",
      "46cc17a24feaa533ba97b60ce98f5059361f5c80a124835c4ddfec61d1867beb",
    ],
    from: Date.parse("2026-11-17T00:00:00+03:00"),
    // Open until the end of January, so the evening can be rehearsed before and after the BTÜ date.
    to: Date.parse("2027-01-31T23:59:00+03:00"),
    test: true,
    // The rehearsal shows the real evening's prizes so the page is tried as it will be.
    prizesUsd: [50, 30, 20],
  },
];

export function findTournament(code: string, list = TOURNAMENTS): Tournament | null {
  return list.find((t) => t.code === code.toUpperCase()) ?? null;
}

/** Is the window of a real tournament (not a rehearsal) open right now? */
export function eventOn(now = Date.now(), list = TOURNAMENTS): boolean {
  return list.some((t) => !t.test && now >= t.from && now <= t.to);
}

/** The tournament a host may open a table for, or a refusal they can read. */
export function admit(code: string, key: string, now = Date.now(), list = TOURNAMENTS): Tournament {
  const t = findTournament(code, list);
  if (!t || !t.keyHashes.includes(sha256Hex(key))) throw new ProtocolError("turnuva anahtarı geçersiz");
  if (now < t.from || now > t.to) throw new ProtocolError("turnuva şu an açık değil");
  return t;
}
