import { Database } from "bun:sqlite";
import { Queue } from "./queue";
import { c, message, verifier, signed } from "./example";
import { action, type Ports } from "./policy";

const q = new Queue(new Database(":memory:"), c);
const ports: Ports = {
  async read() {
    return {
      ...message,
      subject: "Fwd: Launch poster",
      to: message.cc,
      cc: [c.inbox],
      text: message.extractedText + "\nForwarded brief: launch is Friday.",
    };
  },
  async draft(m) {
    return {
      choice: {
        kind: "create",
        title: "Proof launch poster",
        description: m.extractedText,
      },
    };
  },
  async execute(a, op) {
    console.log(
      "Simulated",
      a.kind,
      op.slice(0, 10),
      "text" in a ? a.text : a.kind === "linear" ? a.title : a.body,
    );
    return a.kind === "linear" ? "DES-42" : "<" + op + "@agents.example.com>";
  },
};
console.log(message.from, message.extractedText);
await Promise.all([
  q.receive(signed(), verifier),
  q.receive(signed(), verifier),
]);
for (const stage of ["linear", "all"]) {
  await q.step(ports);
  const [j] = q.list();
  if (
    j.state !== "review" ||
    !j.operation ||
    !j.payload ||
    q.list().length !== 1
  )
    throw Error("Expected one review");
  console.log("Operator reviews", j.payload);
  if (
    action.parse(JSON.parse(j.payload)).kind !== stage ||
    !q.approve(j.job, j.operation)
  )
    throw Error("Approval failed");
  await q.step(ports);
}
q.digest(new Date().toISOString().slice(0, 10));
await q.step(ports);
console.log(
  "Final states",
  q.list().map((j) => [j.thread, j.state, j.ticket]),
);
if (q.list().length !== 2 || q.list().some((j) => j.state !== "done"))
  throw Error("Incomplete demo");
