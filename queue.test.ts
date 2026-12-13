import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { c, envelope, message, signed, verifier } from "./example";
import { action, type Action, type Ports } from "./policy";
import { Queue } from "./queue";

let dir: string, q: Queue, m: typeof message, executed: Action[], ports: Ports;
function restart() {
  q.db.close();
  q = new Queue(new Database(join(dir, "work.sqlite")), q.c);
}
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "employee-"));
  q = new Queue(new Database(join(dir, "work.sqlite")), structuredClone(c));
  m = structuredClone(message);
  executed = [];
  ports = {
    async read() {
      return m;
    },
    async draft() {
      return { title: "Proof poster", description: "Review by Friday" };
    },
    async execute(a) {
      executed.push(a);
      return a.kind === "linear" ? "DES-42" : "<sent>";
    },
  };
});
afterEach(() => {
  q.db.close();
  rmSync(dir, { recursive: true });
});

async function prepare() {
  expect((await q.receive(signed(), verifier)).status).toBe(204);
  await q.step(ports);
  expect(q.list()[0].state).toBe("review");
}
function approve() {
  const [j] = q.list();
  if (!j.operation) throw Error("No operation");
  expect(q.approve(j.job, j.operation)).toBe(1);
}
async function external() {
  await prepare();
  approve();
  await q.step(ports);
  expect(q.list()[0].ticket).toBe("DES-42");
  await q.step(ports);
  expect(q.list()[0].state).toBe("review");
  expect(executed.map((a) => a.kind)).toEqual(["linear"]);
}

test("concurrent Svix retries with different delivery IDs enqueue once", async () => {
  const responses = await Promise.all(
    Array.from({ length: 6 }, () => q.receive(signed(), verifier)),
  );
  expect(responses.map((r) => r.status)).toEqual(Array(6).fill(204));
  expect(q.list()).toHaveLength(1);
});

test("failure before enqueue rolls back and a redelivery can claim it", async () => {
  q.db.exec(
    "CREATE TEMP TRIGGER crash BEFORE INSERT ON jobs BEGIN SELECT RAISE(ABORT,'crash'); END",
  );
  await expect(q.receive(signed(), verifier)).rejects.toThrow("crash");
  expect(q.list()).toHaveLength(0);
  restart();
  await prepare();
});

test("after enqueue, restart and redelivery preserve the request", async () => {
  await q.receive(signed(), verifier);
  restart();
  expect(q.list()[0].state).toBe("queued");
  await prepare();
  expect(q.list()).toHaveLength(1);
});

test("a failed source read is retried without losing the job", async () => {
  await q.receive(signed(), verifier);
  await q.step({
    ...ports,
    async read() {
      throw Error("offline");
    },
  });
  expect(q.list()[0].attempts).toBe(1);
  q.db.run("UPDATE jobs SET due=0");
  await q.step(ports);
  expect(q.list()[0].state).toBe("review");
});

test("two workers race on the same approval, one creates the issue", async () => {
  await prepare();
  approve();
  await Promise.all([q.step(ports), q.step(ports)]);
  expect(executed.map((a) => a.kind)).toEqual(["linear"]);
});

test("lost Linear response keeps the original issue UUID for reconciliation", async () => {
  await prepare();
  approve();
  await q.step({
    ...ports,
    async execute(a) {
      executed.push(a);
      throw Error("timeout");
    },
  });
  restart();
  const [j] = q.list();
  expect(j.state).toBe("uncertain");
  expect(j.payload).toBe(JSON.stringify(executed[0]));
  expect(await q.step(ports)).toBe(false);
});

test("crash after send acceptance before completion never replays mail", async () => {
  await external();
  approve();
  q.db.exec(
    "CREATE TEMP TRIGGER crash BEFORE UPDATE ON jobs WHEN NEW.state='done' BEGIN SELECT RAISE(ABORT,'crash'); END",
  );
  await q.step(ports);
  expect(executed.map((a) => a.kind)).toEqual(["linear", "all"]);
  restart();
  const [j] = q.list();
  expect(j.state).toBe("uncertain");
  await q.receive(signed(), verifier);
  expect(await q.step(ports)).toBe(false);
  expect(executed).toHaveLength(2);
  q.finish(j, action.parse(JSON.parse(j.payload ?? "null")), "<verified>");
  expect(q.list()[0].receipt).toBe("<verified>");
});

test("reply-all resolves every Reply-To, To and CC without self or duplicates", async () => {
  m.replyTo = ["support@vendor.example", "Jo <jo@example.com>"];
  m.to.push("review@vendor.example");
  m.cc.push(m.to[1]);
  await external();
  approve();
  await q.step(ports);
  expect(executed[1]).toMatchObject({
    to: ["support@vendor.example", "jo@example.com"],
    cc: ["review@vendor.example", "printer@vendor.example"],
    bcc: [],
  });
});

test("single reply honors an external Reply-To and holds it", async () => {
  m.subject = "Linear";
  m.replyTo = ["billing@vendor.example"];
  await external();
  expect(JSON.parse(q.list()[0].payload ?? "null")).toMatchObject({
    kind: "reply",
    to: m.replyTo,
    cc: [],
  });
});

for (const field of ["cc", "to", "replyTo"] as const) {
  test("changing " + field + " revokes an approved reply", async () => {
    await external();
    approve();
    m[field].push("extra@vendor.example");
    await q.step(ports);
    expect(q.list()[0].reason).toBe("source changed");
    expect(executed).toHaveLength(1);
  });
}

test("changed issue description cannot reuse the approval", async () => {
  await prepare();
  approve();
  q.db.run("UPDATE jobs SET payload=replace(payload,'Friday','Monday')");
  await q.step(ports);
  expect(q.list()[0].reason).toBe("action changed");
  expect(executed).toHaveLength(0);
});

test("changed mail text cannot reuse the approval", async () => {
  await external();
  approve();
  q.db.run("UPDATE jobs SET payload=replace(payload,'DES-42','DES-43')");
  await q.step(ports);
  expect(q.list()[0].reason).toBe("action changed");
  expect(executed).toHaveLength(1);
});

test("operator handoff cancels an approved action and persists", async () => {
  await prepare();
  approve();
  q.stop(m.threadId, "owner took over");
  restart();
  expect(q.list()[0].state).toBe("human");
  expect(await q.step(ports)).toBe(false);
  expect(executed).toHaveLength(0);
});

test("reply budget persists across different messages in one thread", async () => {
  q.c.budget = 1;
  m.subject = "Linear";
  await prepare();
  approve();
  await q.step(ports);
  await q.step(ports);
  expect(q.list()[0].state).toBe("done");
  restart();
  m.messageId = "<second>";
  await q.receive(
    signed({
      event_type: "message.received",
      message: { ...envelope, message_id: m.messageId },
    }),
    verifier,
  );
  await q.step(ports);
  expect(q.list()[1].reason).toBe("reply limit");
  expect(executed.map((a) => a.kind)).toEqual(["linear", "reply"]);
});

for (const kind of ["bounce", "complaint"]) {
  const event = {
    event_type: kind === "bounce" ? "message.bounced" : "message.complained",
    [kind]: {
      ...envelope,
      thread_id: "other",
      recipients: kind === "bounce" ? [{ address: message.cc[0] }] : message.cc,
    },
  };
  test(
    kind + " suppresses a recipient even on a different approved thread",
    async () => {
      await external();
      approve();
      expect((await q.receive(signed(event), verifier)).status).toBe(204);
      restart();
      await q.step(ports);
      expect(q.list()[0].reason).toBe("stopped or suppressed");
      expect(executed).toHaveLength(1);
    },
  );
}
for (const type of [
  "message.received",
  "message.bounced",
  "message.complained",
]) {
  test("reject forged " + type, async () => {
    const req = signed({ event_type: type });
    req.headers.set("svix-signature", "v1,AAAA");
    expect((await q.receive(req, verifier)).status).toBe(401);
  });
}

for (const [name, change] of Object.entries({
  "forged From": () => {
    m.authenticationResults.dmarc = "fail";
  },
  "wrong signing domain": () => {
    m.authenticationResults.dkimDomain = "outside.example";
  },
  "unlisted teammate": () => {
    m.from = "unknown@example.com";
  },
  "automated email": () => {
    m.headers = { "aUto-submitted": "auto-generated" };
  },
})) {
  test(name + " never reaches the model", async () => {
    change();
    await q.receive(signed(), verifier);
    let drafts = 0;
    await q.step({
      ...ports,
      async draft() {
        drafts++;
        return null;
      },
    });
    expect(q.list()[0].state).toBe("human");
    expect(drafts).toBe(0);
  });
}

test("distinct digest slots survive punctuation and identical bodies", async () => {
  await prepare();
  q.digest("2026-12-14", "a+b");
  q.digest("2026-12-14", "a_b");
  q.digest("2026-12-14", "a+b");
  await q.step(ports);
  await q.step(ports);
  expect(executed.map((a) => a.kind)).toEqual(["send", "send"]);
  expect(q.list()[1].operation).not.toBe(q.list()[2].operation);
});

test("outside digest recipient requires a separate exact approval", async () => {
  q.c.operator = "manager@vendor.example";
  await prepare();
  q.digest("2026-12-14");
  await q.step(ports);
  const j = q.list()[1];
  expect(j.state).toBe("review");
  expect(q.approve(j.job, "wrong")).toBe(0);
  expect(executed).toHaveLength(0);
  expect(q.approve(j.job, j.operation ?? "")).toBe(1);
  await q.step(ports);
  expect(executed[0]).toMatchObject({ kind: "send", to: [q.c.operator] });
});

test("unresolved raw Reply-To stops the request", async () => {
  m.headers = { "Reply-To": "undisclosed@vendor.example" };
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(q.list()[0].state).toBe("human");
  expect(executed).toHaveLength(0);
});

test("a stop during the final source read wins before dispatch", async () => {
  await external();
  approve();
  await q.step({
    ...ports,
    async read() {
      q.stop(m.threadId, "phone call");
      return m;
    },
  });
  expect(q.list()[0].reason).toBe("phone call");
  expect(executed).toHaveLength(1);
});
