import { DatabaseSync } from "node:sqlite";
import { parentPort, workerData } from "node:worker_threads";

if (!parentPort) {
  throw new Error("Worker requires a parent port");
}

const signal = new Int32Array(workerData.signal);
const db = new DatabaseSync(workerData.path);

try {
  db.exec("BEGIN IMMEDIATE");
  parentPort.postMessage("locked");
  Atomics.wait(signal, 0, 0, 300);
  Atomics.store(signal, 1, 6_000);
  db.exec("COMMIT");
} finally {
  db.close();
  parentPort.close();
}
