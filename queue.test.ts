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
  m.cc = [];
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
  m.cc = [];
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

test("a teammate can request a reviewed comment with a separate reviewed reply", async () => {
  m.subject = "Re: Poster";
  ports.draft = async () => ({
    choice: { kind: "comment", ticket: "DES-42", body: "Proof ready" },
  });
  ports.execute = async (a) => {
    executed.push(a);
    return a.kind === "comment" ? "DES-42" : "<sent>";
  };
  await prepare();
  expect(executed).toHaveLength(0);
  approve();
  await q.step(ports);
  expect(executed[0]).toMatchObject({
    kind: "comment",
    ticket: "DES-42",
    body: "Proof ready",
  });
  await q.step(ports);
  expect(q.list()[0].state).toBe("review");
  approve();
  await q.step(ports);
  expect(executed[1]).toMatchObject({
    kind: "all",
    text: "Commented on DES-42.",
  });
});

for (const kind of ["list", "projects"]) {
  test("review a Linear " + kind + " response before sharing it", async () => {
    m.subject = "Launch";
    ports.draft = async () => ({
      choice: { kind: "lookup", service: "linear", query: kind },
    });
    ports.lookup = async (_, mode) => "Results for " + mode;
    await prepare();
    expect(executed).toHaveLength(0);
    approve();
    await q.step(ports);
    expect(executed[0]).toMatchObject({
      text: "Results for " + kind,
      cc: m.cc,
    });
  });
}

test("human subject stops later work on the same thread before drafting", async () => {
  m.subject = "Human";
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(q.list()[0].reason).toContain("human requested");
  m.subject = "Linear";
  m.messageId = "follow-up";
  await q.receive(
    signed({
      event_type: "message.received",
      message: { ...envelope, message_id: m.messageId },
    }),
    verifier,
  );
  await q.step(ports);
  expect(q.list()[1].reason).toBe("thread already stopped");
  expect(executed).toHaveLength(0);
});

for (const kind of ["forward", "send"]) {
  test(kind + " approval cannot survive a BCC edit", async () => {
    m.subject = "Launch";
    ports.draft = async () => ({
      choice: {
        kind,
        to: [c.operator],
        cc: [],
        bcc: ["finance@vendor.example"],
        subject: "Launch",
        text: "Proof attached",
      },
    });
    await prepare();
    approve();
    q.db.run("UPDATE jobs SET payload=replace(payload,'finance@','legal@')");
    await q.step(ports);
    expect(q.list()[0].reason).toBe("action changed");
    expect(executed).toHaveLength(0);
  });
}

test("reviewed reading of a previous task survives restart on the same thread", async () => {
  await external();
  approve();
  await q.step(ports);
  restart();
  m.subject = "Re: Linear all";
  m.messageId = "follow-up";
  let previous: string[] = [];
  ports.draft = async (_, history) => {
    previous = history;
    return { choice: { kind: "reply", text: "Which proof?" } };
  };
  await q.receive(
    signed({
      event_type: "message.received",
      message: { ...envelope, message_id: m.messageId },
    }),
    verifier,
  );
  await q.step(ports);
  expect(previous).toHaveLength(1);
  expect(previous[0]).toContain("DES-42");
  expect(previous[0]).toContain(message.extractedText);
  expect(q.list()[1].state).toBe("review");
});

test("a retry retains the original envelope, content and bounded operation key", async () => {
  await external();
  const [review] = q.list();
  expect(review.operation).toMatch(/^[0-9a-f]{64}$/);
  approve();
  await q.step({
    ...ports,
    async read() {
      throw Error("temporary");
    },
  });
  restart();
  expect(q.list()[0].attempts).toBe(1);
  q.db.run("UPDATE jobs SET due=0");
  await q.step(ports);
  expect(q.list()[0].state).toBe("done");
  expect(q.list()[0].operation).toBe(review.operation);
  expect(JSON.stringify(executed[1])).toBe(review.payload ?? "");
});

test("different days gives distinct scheduled operations", async () => {
  q.digest("2026-12-15", "daily", ["First"]);
  q.digest("2026-12-16", "daily", ["Second"]);
  await q.step(ports);
  await q.step(ports);
  expect(executed).toHaveLength(2);
  expect(q.list()[0].operation).not.toBe(q.list()[1].operation);
});

test("plain text reaches the draft when extracted text is absent", async () => {
  ports.read = async () => ({
    ...m,
    extractedText: undefined,
    text: "Review proof",
  });
  ports.draft = async (brief) => ({
    title: "Proof",
    description: brief.extractedText,
  });
  await prepare();
  expect(q.list()[0].payload).toContain("Review proof");
});

const providerAuth = {
  spf: "pass",
  dkim: "pass",
  dmarc: "pass",
  spfDomain: "mail.agentmail.to",
  dmarcDomain: "agentmail.to",
};
for (const spfDomain of ["agentmail.to", "mail.agentmail.to"]) {
  test(
    "provider omits DKIM domain with passing SPF from " + spfDomain,
    async () => {
      q.c.team = ["jo@agentmail.to"];
      ports.read = async () => ({
        ...m,
        from: "Jo <jo@agentmail.to>",
        authenticationResults: { ...providerAuth, spfDomain },
      });
      await prepare();
      approve();
      await q.step(ports);
      expect(executed.map((a) => a.kind)).toEqual(["linear"]);
    },
  );
}
for (const [name, override] of Object.entries({
  "conflicting DKIM signer despite aligned SPF": {
    dkimDomain: "outside.example",
  },
  "DKIM failure": { dkim: "fail" },
  "DMARC failure": { dmarc: "fail" },
  "wrong DMARC identity": { dmarcDomain: "outside.example" },
  "missing DMARC identity": { dmarcDomain: undefined },
  "missing SPF verdict": { spf: undefined },
  "failed SPF": { spf: "fail" },
  "missing SPF identity": { spfDomain: undefined },
  "lookalike SPF identity": { spfDomain: "notagentmail.to" },
  "SPF suffix attack": { spfDomain: "agentmail.to.outside.example" },
  "conflicting SPF with named signer": {
    spfDomain: "outside.example",
    dkimDomain: "agentmail.to",
  },
  "ARC-sealed message": { arcSealer: "forwarder.example" },
  "forged headers only": { dkim: undefined, dmarc: undefined, spf: undefined },
})) {
  test("reject " + name + " before drafting", async () => {
    q.c.team = ["jo@agentmail.to"];
    ports.read = async () => ({
      ...m,
      from: "jo@agentmail.to",
      authenticationResults: { ...providerAuth, ...override },
      headers: {
        "Authentication-Results":
          "dkim=pass header.d=agentmail.to; spf=pass; dmarc=pass",
      },
    });
    let attempts = 0;
    ports.draft = async () => {
      attempts++;
      return { title: "Proof", description: "Friday" };
    };
    expect((await q.receive(signed(), verifier)).status).toBe(204);
    await q.step(ports);
    expect(q.list()[0].state).toBe("human");
    expect(attempts).toBe(0);
  });
}

test("CC request replies to explicit internal participants without granting instruction access", async () => {
  const design = "design@example.com";
  q.c.internal.push(design);
  m.subject = "Friday launch";
  m.to = [design];
  m.cc = [c.inbox, design];
  ports.draft = async () => ({
    choice: { kind: "reply", text: "Which version?" },
  });
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(executed).toMatchObject([
    { kind: "all", to: [c.operator], cc: [design], bcc: [] },
  ]);
  m.from = design;
  m.messageId = "not-a-requester";
  await q.receive(
    signed({
      event_type: "message.received",
      message: { ...envelope, message_id: m.messageId },
    }),
    verifier,
  );
  await q.step(ports);
  expect(q.list()[1].state).toBe("human");
  expect(executed).toHaveLength(1);
});

test("a changed internal audience on a follow-up needs review", async () => {
  m.subject = "Fwd: launch";
  m.cc = [];
  ports.draft = async () => ({ choice: { kind: "reply", text: "Friday" } });
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(q.list()[0].state).toBe("done");
  restart();
  m.messageId = "new-audience";
  m.cc = ["lee@example.com"];
  q.c.team.push(...m.cc);
  await q.receive(
    signed({
      event_type: "message.received",
      message: { ...envelope, message_id: m.messageId },
    }),
    verifier,
  );
  await q.step(ports);
  expect(q.list()[1].state).toBe("review");
  expect(executed).toHaveLength(1);
});

test("internal Reply-To redirects need review", async () => {
  m.subject = "Fwd: launch";
  m.cc = [];
  m.replyTo = ["lee@example.com"];
  q.c.team.push(...m.replyTo);
  ports.draft = async () => ({ choice: { kind: "reply", text: "Friday" } });
  await prepare();
  expect(executed).toHaveLength(0);
});

test("a change during model inference stops even an internal automatic reply", async () => {
  m.subject = "Friday";
  m.cc = [];
  ports.draft = async () => {
    m.cc = ["vendor@outside.example"];
    return { choice: { kind: "reply", text: "Friday" } };
  };
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(q.list()[0].reason).toBe("source changed");
  expect(executed).toHaveLength(0);
});

test("a forward to an internal recipient still needs review", async () => {
  m.subject = "Friday";
  m.cc = [];
  ports.draft = async () => ({
    choice: {
      kind: "forward",
      to: [c.operator],
      cc: [],
      bcc: [],
      subject: "proof",
      text: "Review",
    },
  });
  await prepare();
  expect(executed).toHaveLength(0);
});

test("new internal email completes with a distinct confirmation on the original thread", async () => {
  const design = "design@example.com";
  q.c.internal.push(design);
  m.subject = "Launch";
  m.cc = [];
  ports.draft = async () => ({
    choice: {
      kind: "send",
      to: [design],
      cc: [],
      bcc: [],
      subject: "Proof",
      text: "Review",
    },
  });
  await q.receive(signed(), verifier);
  await q.step(ports);
  restart();
  await q.step(ports);
  expect(executed).toMatchObject([
    { kind: "send", to: [design] },
    { kind: "all", to: [c.operator], text: "I sent the email." },
  ]);
});

test("private operator request produces a single digest outside the schedule", async () => {
  m.subject = "Test";
  m.extractedText = "Send me my morning digest.";
  m.cc = [];
  ports.recent = async () => ["Launch proof"];
  ports.draft = async () => {
    throw Error("Should not plan");
  };
  await q.receive(signed(), verifier);
  await q.step(ports);
  restart();
  await q.receive(signed(), verifier);
  await q.step(ports);
  expect(executed).toMatchObject([
    { kind: "send", to: [c.operator], cc: [], bcc: [], text: "Launch proof" },
  ]);
  expect(q.list().map((j) => j.state)).toEqual(["digest", "done"]);
});

for (const risk of [
  "CC",
  "Reply-To",
  "ordinary teammate",
  "untrusted sender",
]) {
  test("digest access denied for " + risk, async () => {
    m.subject = "Test";
    m.extractedText = "Send me my morning digest.";
    m.cc = [];
    if (risk === "CC") m.cc = ["other@example.com"];
    if (risk === "Reply-To") m.replyTo = ["other@example.com"];
    if (risk === "ordinary teammate") q.c.operator = "other@example.com";
    if (risk === "untrusted sender") m.authenticationResults.dkim = "fail";
    let reads = 0;
    ports.recent = async () => {
      reads++;
      return ["secret"];
    };
    await q.receive(signed(), verifier);
    await q.step(ports);
    expect(q.list()[0].state).toBe("human");
    expect(reads).toBe(0);
    expect(executed).toHaveLength(0);
  });
}
test("empty digest skips delivery", () => {
  q.digest("2026-12-15");
  expect(q.list()).toEqual([]);
});

test("issue-only requests cannot drop CC recipients", async () => {
  m.subject = "Linear";
  await external();
  expect(q.list()[0].payload).toContain(m.cc[0]);
});

test("the schedule prompt works for the authenticated operator without calling the model", async () => {
  m.cc = [];
  m.extractedText =
    "Use list_recent_threads to review the last 24 hours. Email the operator a\nshort digest with send_email: what you completed, what is in progress, and\nwhat is waiting on someone else. Skip the digest if nothing happened.";
  ports.recent = async () => ["Recent thread • Project status"];
  await q.receive(signed(), verifier);
  await q.step(ports);
  await q.step(ports);
  expect(executed).toMatchObject([
    { kind: "send", to: [c.operator], text: "Recent thread • Project status" },
  ]);
});
