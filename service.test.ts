import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Webhook } from "svix";
import { z } from "zod";
import { c, envelope, message } from "./example";

const row = z.object({
  job: z.string(),
  state: z.string(),
  operation: z.string().nullable(),
  payload: z.string().nullable(),
  ticket: z.string().nullable(),
  parent: z.string().nullable(),
});
const entry = z.object({
  path: z.string(),
  method: z.string(),
  key: z.string().nullable(),
  body: z.string(),
});
for (const id of [
  "linear",
  "forward",
  "new",
  "crash",
  "comment",
  "digest",
  "manual",
  "lookup",
]) {
  const digest = id === "digest" || id === "manual";
  test(
    "HTTP and operator CLI • " + id,
    async () => {
      const cwd = mkdtempSync(join(tmpdir(), "employee-service-"));
      const secret =
        "whsec_" +
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString(
          "base64",
        );
      const env = {
        PATH: process.env.PATH,
        SCENARIO: id,
        PORT: "0",
        EMPLOYEE_INBOX: c.inbox,
        TEAM: c.team.join(","),
        OPERATOR_EMAIL: c.operator,
        LINEAR_TEAM_ID: c.linearTeam,
        AGENTMAIL_WEBHOOK_SECRET: secret,
        AGENTMAIL_API_KEY: "offline",
        LINEAR_API_TOKEN: "offline",
        MODEL: "offline",
        AI_GATEWAY_API_KEY: "offline",
      };
      const args = [
        process.execPath,
        "--preload",
        join(import.meta.dir, "fixtures/providers.ts"),
        join(import.meta.dir, "live.ts"),
      ];
      const start = () =>
        Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "inherit" });
      let worker = start();
      const cli = (...options: string[]) => {
        const out = Bun.spawnSync([...args, ...options], { cwd, env });
        if (out.exitCode !== 0) throw Error(out.stderr.toString());
        return out.stdout.toString().trim();
      };
      const waitFor = async (state: string) => {
        for (let attempt = 0; attempt < 60; attempt++) {
          const db = new Database(join(cwd, "employee.sqlite"), {
            readonly: true,
          });
          const rows = db.query("SELECT * FROM jobs").all();
          db.close();
          const result = rows
            .map((line) => row.parse(line))
            .find((j) => j.parent === (digest ? null : id));
          if (result?.state === state) return result;
          if (result?.state === "human") throw Error(JSON.stringify(result));
          await Bun.sleep(100);
        }
        throw Error("Timed out waiting for " + state + " " + cli("list"));
      };
      const deliver = async () => {
        const reader = worker.stdout.getReader();
        const log = new TextDecoder().decode((await reader.read()).value);
        reader.releaseLock();
        const port = z
          .string()
          .regex(/^\d+$/)
          .parse(/port (\d+)/.exec(log)?.[1]);
        if (id === "digest") return;
        const body = JSON.stringify({
          event_type: "message.received",
          message: { ...envelope, message_id: id },
        });
        const signer = new Webhook(secret);
        const responses = await Promise.all(
          [1, 2].map(() => {
            const now = new Date(),
              uid = crypto.randomUUID();
            return fetch("http://127.0.0.1:" + port + "/webhooks/agentmail", {
              method: "POST",
              body,
              headers: {
                "svix-id": uid,
                "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
                "svix-signature": signer.sign(uid, now, body),
              },
            });
          }),
        );
        expect(responses.map((r) => r.status)).toEqual([204, 204]);
      };
      try {
        await deliver();
        let j = await waitFor(digest ? "done" : "review");
        expect(cli("list")).toContain(j.job);
        if (id === "linear" || id === "crash" || id === "comment") {
          expect(j.payload).toContain(
            id === "comment" ? "Proof ready" : "Proof launch poster",
          );
          cli("approve", j.job, j.operation ?? "");
          j = await waitFor("review");
          expect(j.ticket).toBe("DES-42");
        }
        expect(j.payload).toContain(
          digest
            ? "Daily proof"
            : id === "lookup" ||
                id === "linear" ||
                id === "crash" ||
                id === "comment"
              ? "printer@vendor.example"
              : "vendor@outside.example",
        );
        if (id === "crash")
          await Bun.write(join(cwd, "crash"), "simulate provider acceptance");
        if (!digest) cli("approve", j.job, j.operation ?? "");
        if (id === "crash") {
          expect(await worker.exited).toBe(77);
          worker = start();
          await deliver();
          const stuck = await waitFor("uncertain");
          expect(stuck.operation).toBe(j.operation);
          cli("confirm", stuck.job, stuck.operation ?? "", "<verified>");
        }
        const separate = id === "new" || id === "forward";
        if (separate) {
          const confirmation = await waitFor("review");
          if (!confirmation.operation || confirmation.operation === j.operation)
            throw Error("Missing distinct review");
          cli("approve", confirmation.job, confirmation.operation);
        }
        await waitFor("done");
        const calls = (await Bun.file(join(cwd, "wire.log")).text())
          .trim()
          .split("\n")
          .map((line) => entry.parse(JSON.parse(line)));
        const sent = calls.filter(
          (call) => call.method === "POST" && call.path.includes("/messages/"),
        );
        expect(sent).toHaveLength(separate ? 2 : 1);
        expect(sent.at(-1)?.path.endsWith("/reply")).toBe(!digest);
        expect(JSON.parse(sent.at(-1)?.body ?? "null")).toMatchObject({
          to: c.team,
          cc: digest ? [] : message.cc,
        });
        expect(
          sent[0].path.endsWith(
            id === "forward"
              ? "/forward"
              : id === "new" || digest
                ? "/send"
                : "/reply",
          ),
        ).toBe(true);
        expect(sent[0].key).toBe(j.operation);
        expect(
          calls.filter(
            (call) =>
              call.path === "/graphql" &&
              call.body.includes("mutation createIssue"),
          ),
        ).toHaveLength(id === "linear" || id === "crash" ? 1 : 0);
        expect(
          calls.filter(
            (call) =>
              call.path === "/graphql" &&
              call.body.includes("mutation createComment"),
          ),
        ).toHaveLength(id === "comment" ? 1 : 0);
        const outgoing = z
          .object({
            to: z.array(z.email()),
            cc: z.array(z.email()),
            bcc: z.array(z.email()),
            text: z.string(),
            reply_all: z.boolean().optional(),
          })
          .parse(JSON.parse(sent[0].body));
        expect(outgoing.bcc).toEqual(
          id === "new" ? ["vendor@outside.example"] : [],
        );
        const reply = sent[0].path.endsWith("/reply");
        expect(outgoing.cc).toEqual(reply ? message.cc : []);
        expect(outgoing.to).toEqual(
          id === "forward" ? ["vendor@outside.example"] : c.team,
        );
        expect(outgoing.reply_all).toBe(reply ? false : undefined);
        expect(outgoing.text).toContain(
          id === "lookup"
            ? "Launch"
            : digest
              ? "Daily proof"
              : id === "comment"
                ? "Commented on DES-42."
                : reply
                  ? "Created Linear issue DES-42."
                  : "Please check",
        );
      } finally {
        worker.kill();
        await worker.exited;
        rmSync(cwd, { recursive: true, force: true });
      }
    },
    25000,
  );
}
