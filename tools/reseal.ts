// Bir odanın mühürlerini yeniden gönderir: işlemlerin yazıldığı zincir kolu
// terk edildiyse (testnet, Aralık 2026 NU8 ayrışması) memo'lar aynen kuyruğa
// geri konur. Memo'lar değişmediği için `gameroot` aynı kalır; yalnız txid'ler
// yenilenir. Eski txid'ler ekrana yazılır, bir yere not edin.
//
//   bun tools/reseal.ts <KOD> [<KOD> ...]
//
// Kuyruk açılışta okunur: çalıştırdıktan sonra sunucuyu yeniden başlatın.
// ZKOY_DB ile sunucunun kullandığı dosyayı gösterir.

import { openDb } from "../src/server/db";

const codes = process.argv.slice(2).map((c) => c.toUpperCase());
if (codes.length === 0) {
  console.error("kullanım: bun tools/reseal.ts <KOD> [<KOD> ...]");
  process.exit(2);
}
const db = openDb();
for (const code of codes) {
  const { memos, txids } = db.requeueSealed(code);
  if (memos === 0) console.log(`${code}: mühürlü memo yok, dokunulmadı.`);
  else console.log(`${code}: ${memos} memo kuyruğa geri kondu. Terk edilen işlemler:\n  ${txids.join("\n  ")}`);
}
console.log("Sunucuyu yeniden başlatın: kuyruk açılışta gönderilir.");
