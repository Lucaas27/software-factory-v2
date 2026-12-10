import { parentPort, workerData } from "node:worker_threads";
import { ClaimStore } from "../../src/storage/claims.ts";

const port = parentPort;

if (!port) {
  throw new Error("Worker requires a parent port");
}

const signal = new Int32Array(workerData.signal);
const store = new ClaimStore(workerData.path);

try {
  port.postMessage({ kind: "ready" });
  Atomics.wait(signal, 0, 0, 10_000);

  const lease = store.claimNext({
    workerId: workerData.workerId,
    requestId: workerData.requestId,
    providers: ["claude"],
  });

  port.postMessage({ kind: "result", lease });
} finally {
  store.close();
  port.close();
}
