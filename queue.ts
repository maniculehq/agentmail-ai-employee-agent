import { Database } from "bun:sqlite";
import { Webhook } from "svix";
import { z } from "zod";
import {
  address,
  key,
  source,
  authorize,
  resolve,
  issue,
  decision,
  action,
  mail,
  type Config,
  type Ports,
  type Action,
} from "./policy";

const id = z.string().min(1);
const envelope = z.object({ inbox_id: address, message_id: id, thread_id: id });
const event = z.discriminatedUnion("event_type", [
  z.object({ event_type: z.literal("message.received"), message: envelope }),
  z.object({
    event_type: z.literal("message.bounced"),
    bounce: envelope.extend({
      recipients: z.array(z.object({ address: address })).min(1),
    }),
  }),
  z.object({
    event_type: z.literal("message.complained"),
    complaint: envelope.extend({ recipients: z.array(address).min(1) }),
  }),
]);
const row = z.object({
  job: id,
  thread: id,
  parent: id.nullable(),
  state: id,
  context: id.nullable(),
  payload: id.nullable(),
  approval: id.nullable(),
  operation: id.nullable(),
  attempts: z.number(),
  receipt: id.nullable(),
  linearOperation: id.nullable(),
  ticket: id.nullable(),
  linearKind: id.nullable(),
  reason: id.nullable(),
});
type Job = z.infer<typeof row>;
const ticket = z.string().regex(/^[A-Za-z0-9_]+-\d+$/);

export class Queue {
  constructor(
    readonly db: Database,
    readonly c: Config,
  ) {
    db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS jobs(job TEXT PRIMARY KEY, thread TEXT NOT NULL,parent TEXT,
 state TEXT NOT NULL,context TEXT,payload TEXT,approval TEXT,operation TEXT UNIQUE,
 attempts INTEGER DEFAULT 0,due INTEGER DEFAULT 0,receipt TEXT,linearOperation TEXT,ticket TEXT,reason TEXT,
 updated INTEGER DEFAULT(unixepoch()));
 CREATE TABLE IF NOT EXISTS dispatches(job TEXT PRIMARY KEY, operation TEXT, payload TEXT, receipt TEXT);
 CREATE TABLE IF NOT EXISTS briefs(job TEXT PRIMARY KEY, sender TEXT, subject TEXT, request TEXT, audience TEXT);
 CREATE TABLE IF NOT EXISTS stopped(thread TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS suppressed(address TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS replies(job TEXT PRIMARY KEY,thread TEXT);
 CREATE TABLE IF NOT EXISTS identity(inbox TEXT PRIMARY KEY);`);
    if (
      !db
        .query(
          "SELECT 1 FROM pragma_table_info('jobs') WHERE name='linearKind'",
        )
        .get()
    )
      db.exec("ALTER TABLE jobs ADD COLUMN linearKind TEXT");
    db.run(
      "INSERT INTO identity SELECT ? WHERE NOT EXISTS(SELECT 1 FROM identity)",
      [c.inbox],
    );
    if (!db.query("SELECT 1 FROM identity WHERE inbox=?").get(c.inbox))
      throw Error("One inbox per database");
  }

  async receive(req: Request, verifier: Webhook) {
    const raw = Buffer.from(await req.arrayBuffer());
    try {
      verifier.verify(raw, Object.fromEntries(req.headers));
    } catch {
      return new Response(null, { status: 401 });
    }
    let data: unknown;
    try {
      data = JSON.parse(raw.toString("utf8"));
    } catch {
      return new Response(null, { status: 400 });
    }
    const result = event.safeParse(data);
    if (!result.success) return new Response(null, { status: 400 });
    const e = result.data;
    const m =
      "message" in e ? e.message : "bounce" in e ? e.bounce : e.complaint;
    if (m.inbox_id !== this.c.inbox) return new Response(null, { status: 403 });
    this.db
      .transaction(() => {
        if ("message" in e) {
          this.db.run(
            "INSERT OR IGNORE INTO jobs(job,thread,parent,state) VALUES(?,?,?,'queued')",
            [
              key("message", m.inbox_id, m.message_id),
              m.thread_id,
              m.message_id,
            ],
          );
        } else {
          const addresses =
            "bounce" in e
              ? e.bounce.recipients.map((r) => r.address)
              : e.complaint.recipients;
          for (const a of addresses)
            this.db.run("INSERT OR IGNORE INTO suppressed VALUES(?)", [a]);
          this.stop(m.thread_id, e.event_type);
        }
      })
      .immediate();
    return new Response(null, { status: 204 });
  }

  stop(thread: string, reason: string) {
    this.db
      .transaction(() => {
        this.db.run("INSERT OR IGNORE INTO stopped VALUES(?)", [thread]);
        this.db.run(
          "UPDATE jobs SET state='human',reason=?,approval=NULL,updated=unixepoch() WHERE thread=? AND state IN ('queued','ready','review','approved')",
          [reason, thread],
        );
      })
      .immediate();
  }

  digest(day: string, slot = "morning", recent: string[] = [], manual?: Job) {
    const date = z.iso.date().parse(day);
    const job = key(
      "digest",
      this.c.inbox,
      this.c.operator,
      date,
      id.parse(slot),
    );
    const rows = z
      .array(
        z.object({
          subject: z.string().nullable(),
          state: id,
          ticket: id.nullable(),
          reason: id.nullable(),
        }),
      )
      .parse(
        this.db
          .query(
            `SELECT subject,state,ticket,reason FROM jobs LEFT JOIN briefs USING(job)
         WHERE parent IS NOT NULL AND job!=? AND state!='digest'
         AND (updated>=unixepoch(?,'-1 day') OR state!='done') ORDER BY updated DESC LIMIT 50`,
          )
          .all(manual?.job ?? "", date + " 09:00:00"),
      );
    if (!rows.length && !recent.length) return;
    const lines = rows.map((r) => {
      const status =
        r.state === "done"
          ? "Completed"
          : r.state === "review"
            ? "Waiting for approval"
            : r.state === "uncertain"
              ? "Verify with provider"
              : r.state === "human"
                ? "Needs a person"
                : "In progress";
      return (
        status +
        " • " +
        (r.subject ?? "Request").replace(/[\r\n]+/g, " ") +
        (r.ticket ? " (" + r.ticket + ")" : "") +
        (r.reason ? " — " + r.reason : "")
      );
    });
    const payload = mail.parse({
      kind: "send",
      to: [this.c.operator],
      cc: [],
      bcc: [],
      subject: "Sam • " + date,
      text: [...lines, ...recent].join("\n"),
    });
    this.db.run(
      "INSERT OR IGNORE INTO jobs(job,thread,state,payload,context) VALUES(?,?,'ready',?,?)",
      [
        job,
        manual?.thread ?? job,
        JSON.stringify(payload),
        key(this.c.operator),
      ],
    );
  }

  list() {
    return row
      .array()
      .parse(this.db.query("SELECT * FROM jobs ORDER BY rowid").all());
  }

  approve(job: string, operation: string) {
    return this.db.run(
      "UPDATE jobs SET state='approved',approval=? WHERE job=? AND state='review' AND operation=?",
      [operation, job, operation],
    ).changes;
  }

  // A receipt is an operator assertion of confirmed acceptance, never permission to resend.
  finish(j: Job, a: Action, receipt: string) {
    if (a.kind === "linear" || a.kind === "comment") {
      const number = ticket.parse(receipt);
      this.db.run(
        "UPDATE jobs SET ticket=?,linearKind=?,linearOperation=operation,state='queued',approval=NULL,operation=NULL,payload=NULL,attempts=0,due=0,updated=unixepoch() WHERE job=? AND operation=? AND state='uncertain'",
        [number, a.kind, j.job, j.operation],
      );
    } else if (j.parent && (a.kind === "send" || a.kind === "forward")) {
      this.db
        .transaction(() => {
          const stored = this.db.run(
            "INSERT OR IGNORE INTO dispatches SELECT job,operation,payload,? FROM jobs WHERE job=? AND operation=? AND state='uncertain'",
            [id.parse(receipt), j.job, j.operation],
          );
          if (stored.changes)
            this.db.run(
              "UPDATE jobs SET state='queued',approval=NULL,payload=NULL,operation=NULL,attempts=0,due=0,updated=unixepoch() WHERE job=?",
              [j.job],
            );
        })
        .immediate();
    } else {
      this.db.run(
        "UPDATE jobs SET receipt=?,state='done',updated=unixepoch() WHERE job=? AND operation=? AND state='uncertain'",
        [id.parse(receipt), j.job, j.operation],
      );
    }
  }

  async step(ports: Ports) {
    const next = this.db
      .query(
        "SELECT * FROM jobs WHERE state IN ('queued','ready','approved') AND due<=unixepoch() ORDER BY rowid LIMIT 1",
      )
      .get();
    if (!next) return false;
    const j = row.parse(next);
    if (this.db.query("SELECT 1 FROM stopped WHERE thread=?").get(j.thread)) {
      this.stop(j.thread, "thread already stopped");
      return true;
    }
    try {
      let a: Action;
      let context = j.context;
      let redirected = false;
      if (j.parent) {
        const result = source.safeParse(await ports.read(j.parent));
        if (
          !result.success ||
          !authorize(result.data, this.c) ||
          result.data.threadId !== j.thread ||
          result.data.messageId !== j.parent
        ) {
          this.stop(j.thread, "unauthorized or unsupported message");
          return true;
        }
        const m = result.data;

        context = key(m, this.c.linearTeam);
        if (j.context && j.context !== context) {
          this.stop(j.thread, "source changed");
          return true;
        }
        const prompt = m.extractedText.replace(/\s+/g, " ");
        if (
          /^(?:send me (?:my |the )?morning digest[.!]?|Use list_recent_threads to review the last 24 hours\. Email the operator a short digest with send_email: what you completed, what is in progress, and what is waiting on someone else\. Skip the digest if nothing happened\.)$/i.test(
            prompt,
          )
        ) {
          if (
            m.from !== this.c.operator ||
            m.to.length !== 1 ||
            m.to[0] !== this.c.inbox ||
            m.cc.length ||
            m.attachments.length ||
            m.replyTo.some((a) => a !== m.from)
          ) {
            this.stop(j.thread, "private operator request required");
            return true;
          }
          const recent = (await ports.recent?.(j.thread)) ?? [];
          const fresh = source.parse(await ports.read(j.parent));
          if (key(fresh, this.c.linearTeam) !== context) {
            this.stop(j.thread, "source changed");
            return true;
          }
          this.db
            .transaction(() => {
              if (
                this.db.run(
                  "UPDATE jobs SET state='digest' WHERE job=? AND state='queued'",
                  [j.job],
                ).changes
              )
                this.digest(
                  new Date().toISOString().slice(0, 10),
                  j.job,
                  recent,
                  j,
                );
            })
            .immediate();
          return true;
        }
        if (/^(human|stop|take over)$/i.test(m.subject.trim())) {
          this.stop(j.thread, "human requested");
          return true;
        }
        if (
          this.db
            .query("SELECT 1 FROM replies WHERE thread=? LIMIT 1 OFFSET ?")
            .get(j.thread, this.c.budget - 1)
        ) {
          this.stop(j.thread, "reply limit");
          return true;
        }
        const all = [...m.to, ...m.cc].some((a) => a !== this.c.inbox);
        const recipients = resolve(m, this.c.inbox, all);
        if (!recipients.to.length) {
          this.stop(j.thread, "no recipient");
          return true;
        }
        const audience = key(
          [...recipients.to].sort(),
          [...recipients.cc].sort(),
          [...m.replyTo].sort(),
        );
        this.db.run("INSERT OR IGNORE INTO briefs VALUES(?,?,?,?,?)", [
          j.job,
          m.from,
          m.subject,
          m.extractedText,
          audience,
        ]);
        redirected =
          m.replyTo.some((a) => a !== m.from) ||
          !!this.db
            .query(
              "SELECT 1 FROM jobs JOIN briefs USING(job) WHERE thread=? AND job!=? AND audience!=? LIMIT 1",
            )
            .get(j.thread, j.job, audience);
        const dispatch = this.db
          .query("SELECT payload FROM dispatches WHERE job=?")
          .get(j.job);
        if (j.payload) a = action.parse(JSON.parse(j.payload));
        else if (dispatch) {
          const sent = mail.parse(
            JSON.parse(z.object({ payload: id }).parse(dispatch).payload),
          );
          a = mail.parse({
            kind: "all",
            ...recipients,
            subject: "Re: " + m.subject,
            text:
              sent.kind === "forward"
                ? "I forwarded the message."
                : "I sent the email.",
          });
        } else if (j.ticket)
          a = mail.parse({
            kind: all ? "all" : "reply",
            ...recipients,
            subject: "Re: " + m.subject,
            text:
              (j.linearKind === "comment"
                ? "Commented on "
                : "Created Linear issue ") +
              j.ticket +
              ".",
          });
        else {
          const history = z
            .array(
              z.object({
                sender: address,
                subject: z.string(),
                request: id,
                ticket: id.nullable(),
                payload: id,
              }),
            )
            .parse(
              this.db
                .query(
                  "SELECT sender,subject,request,ticket,payload FROM jobs JOIN briefs USING(job) WHERE thread=? AND state='done' ORDER BY jobs.rowid DESC LIMIT 10",
                )
                .all(j.thread),
            )
            .reverse()
            .map(({ payload, ...r }) => {
              const outcome = mail.parse(JSON.parse(payload));
              return JSON.stringify({
                ...r,
                request: r.request.slice(0, 2000),
                answer: outcome.text.slice(0, 2000),
              });
            });
          const proposal = await ports.draft(m, history);
          const plan = ["Linear", "Linear all"].includes(m.subject)
            ? issue
                .extend({ kind: z.literal("create").default("create") })
                .parse(proposal)
            : decision.parse(proposal).choice;
          if (plan.kind === "human") {
            this.stop(j.thread, "human requested");
            return true;
          }
          if ("description" in plan)
            a = {
              ...plan,
              kind: "linear",
              id: crypto.randomUUID(),
              teamId: this.c.linearTeam,
            };
          else if (plan.kind === "comment")
            a = { ...plan, id: crypto.randomUUID(), teamId: this.c.linearTeam };
          else if ("to" in plan) a = mail.parse(plan);
          else {
            const text =
              plan.kind === "reply"
                ? plan.text
                : await ports.lookup?.(plan.service, plan.query);
            a = mail.parse({
              kind: "all",
              ...recipients,
              subject: "Re: " + m.subject,
              text,
            });
          }
        }
        // A slow model or tool must never make a stale envelope sendable.
        if (!j.payload && "to" in a) {
          const fresh = source.safeParse(await ports.read(j.parent));
          if (
            !fresh.success ||
            key(fresh.data, this.c.linearTeam) !== context
          ) {
            this.stop(j.thread, "source changed");
            return true;
          }
        }
      } else {
        if (j.context !== key(this.c.operator)) {
          this.stop(j.thread, "operator changed");
          return true;
        }
        a = mail.parse(JSON.parse(id.parse(j.payload)));
      }
      a = action.parse(a);
      const operation = key(j.job, context, a);
      const payload = JSON.stringify(a);
      const recipients =
        a.kind === "linear" || a.kind === "comment"
          ? []
          : [...a.to, ...a.cc, ...a.bcc];
      const needsReview =
        redirected ||
        a.kind === "forward" ||
        a.kind === "linear" ||
        a.kind === "comment" ||
        recipients.some(
          (r) => !this.c.team.includes(r) && !this.c.internal.includes(r),
        );
      const claimed = this.db
        .transaction(() => {
          if (
            !this.db
              .query(
                "SELECT 1 FROM jobs WHERE job=? AND state=? AND operation IS ? AND payload IS ?",
              )
              .get(j.job, j.state, j.operation, j.payload)
          )
            return false;
          if (
            this.db
              .query("SELECT 1 FROM stopped WHERE thread=?")
              .get(j.thread) ||
            recipients.some(
              (r) =>
                r === this.c.inbox ||
                this.db
                  .query("SELECT 1 FROM suppressed WHERE address=?")
                  .get(r),
            )
          ) {
            this.stop(j.thread, "stopped or suppressed");
            return false;
          }
          if (j.operation && j.operation !== operation) {
            this.stop(j.thread, "action changed");
            return false;
          }
          if (needsReview && j.approval !== operation) {
            this.db.run(
              "UPDATE jobs SET state='review',reason=NULL,context=?,operation=?,payload=?,approval=NULL WHERE job=?",
              [context, operation, payload, j.job],
            );
            return false;
          }
          if (
            (j.parent || j.job !== j.thread) &&
            a.kind !== "linear" &&
            a.kind !== "comment"
          ) {
            if (
              this.db
                .query("SELECT 1 FROM replies WHERE thread=? LIMIT 1 OFFSET ?")
                .get(j.thread, this.c.budget - 1)
            ) {
              this.stop(j.thread, "reply limit");
              return false;
            }
            this.db.run("INSERT INTO replies VALUES(?,?)", [
              operation,
              j.thread,
            ]);
          }
          this.db.run(
            "UPDATE jobs SET state='uncertain',reason=NULL,context=?,operation=?,payload=?,updated=unixepoch() WHERE job=?",
            [context, operation, payload, j.job],
          );
          return true;
        })
        .immediate();
      if (claimed) {
        const receipt = await ports.execute(a, operation, j.parent);
        this.finish({ ...j, operation }, a, receipt);
      }
    } catch {
      // Never retry an operation once its dispatch marker has committed.
      this.db.run(
        `UPDATE jobs SET attempts=attempts+1,due=unixepoch()+?,
 state=CASE WHEN attempts>=4 THEN 'human' ELSE state END,reason='preparation failed'
 WHERE job=? AND state=? AND operation IS ?`,
        [2 ** j.attempts, j.job, j.state, j.operation],
      );
    }
    return true;
  }
}
