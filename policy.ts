import { z } from "zod";
import { createHash } from "node:crypto";

export const key = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

export const address = z.email().toLowerCase();
const mailbox = z
  .string()
  .transform((value) => /^["\w .'-]+ <([^<>]+)>$/.exec(value)?.[1] ?? value)
  .pipe(address);

export const config = z
  .object({
    inbox: address,
    team: z.array(address).min(1),
    operator: address,
    linearTeam: z.uuid(),
    budget: z.int().positive(),
  })
  .refine((c) => !c.team.includes(c.inbox));
export type Config = z.infer<typeof config>;

export const source = z.object({
  inboxId: address,
  threadId: z.string().min(1),
  messageId: z.string().min(1),
  from: mailbox,
  to: z.array(mailbox),
  cc: z.array(mailbox).default([]),
  replyTo: z.array(mailbox).default([]),
  subject: z.string(),
  extractedText: z.string().trim().min(1).max(12000),
  headers: z.record(z.string(), z.string()),
  labels: z.array(z.string()),
  authenticationResults: z.object({
    dmarc: z.literal("pass"),
    dmarcDomain: z.string(),
    dkim: z.literal("pass"),
    dkimDomain: z.string(),
    arcSealer: z.never().optional(),
  }),
  attachments: z
    .array(z.object({ attachmentId: z.string().min(1) }))
    .max(2)
    .default([]),
});
export type Source = z.infer<typeof source>;

export function authorize(m: Source, c: Config) {
  // A raw Reply-To must agree with the structured addresses. Ambiguity goes to a person.
  const raw = Object.entries(m.headers).filter(
    ([name]) => name.toLowerCase() === "reply-to",
  );
  if (raw.length) {
    const parsed = z
      .array(mailbox)
      .safeParse(raw.flatMap(([, v]) => v.split(",").map((a) => a.trim())));
    if (
      !parsed.success ||
      JSON.stringify(parsed.data) !== JSON.stringify(m.replyTo)
    )
      return false;
  }
  const domain = m.from.split("@")[1];
  const auth = m.authenticationResults;
  return (
    c.inbox === m.inboxId &&
    c.team.includes(m.from) &&
    auth.dmarcDomain === domain &&
    auth.dkimDomain === domain &&
    !m.labels.some((l) =>
      ["spam", "unauthenticated", "blocked"].includes(l.toLowerCase()),
    ) &&
    !Object.keys(m.headers).some((h) => h.toLowerCase() === "auto-submitted")
  );
}

export function resolve(m: Source, inbox: string, all: boolean) {
  const to = [...new Set(m.replyTo.length ? m.replyTo : [m.from])].filter(
    (a) => a !== inbox,
  );
  const cc = all
    ? [...new Set([...m.to, ...m.cc])].filter(
        (a) => a !== inbox && !to.includes(a),
      )
    : [];
  return { to, cc, bcc: [] };
}

export const issue = z.object({
  title: z.string().trim().min(1).max(150),
  description: z.string().trim().min(1).max(4000),
});
export const mail = z.strictObject({
  kind: z.enum(["send", "reply", "all"]),
  to: z.array(address).min(1),
  cc: z.array(address),
  bcc: z.array(address),
  subject: z.string().regex(/^[^\r\n]{1,200}$/),
  text: z.string().min(1),
});
export const action = z.discriminatedUnion("kind", [
  issue.extend({ kind: z.literal("linear"), id: z.uuid(), teamId: z.uuid() }),
  mail,
]);
export type Action = z.infer<typeof action>;
export type Ports = {
  read: (id: string) => Promise<unknown>;
  draft: (m: Source) => Promise<unknown>;
  execute: (
    a: Action,
    operation: string,
    parent: string | null,
  ) => Promise<string>;
};
