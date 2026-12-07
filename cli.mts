import { openMigration, operate, GateClosed, snapshot } from "./migration.mts";

const db = await openMigration();
try {
  await operate(db, "start");
  await operate(db, "batch", 60);
  await operate(db, "append");
  await operate(db, "revise");
  for (let i = 0; i < 3; i++) await operate(db, "batch", 60);
  const before = await operate(db, "drift");
  let rejected = false;
  try {
    await operate(db, "cutover");
  } catch (error) {
    if (!(error instanceof GateClosed)) throw error;
    rejected = true;
  }
  if (!rejected) throw new Error("Cutover should have been blocked.");
  await operate(db, "repair");
  await operate(db, "cutover");
  const after = await snapshot(db);
  console.log(JSON.stringify({before, rejected, after}, null, 2));
} finally {
  await db.close();
}
