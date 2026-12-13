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
    internal: z.array(address).default([]),
    linearTeam: z.uuid(),
    budget: z.int().positive(),
  })
  .refine(
    (c) =>
      !c.team.includes(c.inbox) &&
      !c.internal.includes(c.inbox) &&
      c.internal.every((r) =>
        c.team.some((a) => a.split("@")[1] === r.split("@")[1]),
      ),
    "Internal recipients must use a team domain and cannot be the employee",
  );
export type Config = z.infer<typeof config>;

export const source = z
  .object({
    inboxId: address,
    threadId: z.string().min(1),
    messageId: z.string().min(1),
    from: mailbox,
    to: z.array(mailbox),
    cc: z.array(mailbox).default([]),
    replyTo: z.array(mailbox).default([]),
    subject: z.string().default("(no subject)"),
    html: z.string().optional(),
    text: z.string().optional(),
    extractedText: z.string().optional(),
    headers: z.record(z.string(), z.string()),
    labels: z.array(z.string()),
    authenticationResults: z.object({
      dmarc: z.literal("pass"),
      dmarcDomain: z.string(),
      dkim: z.literal("pass"),
      dkimDomain: z.hostname().optional(),
      spf: z.literal("pass").optional(),
      spfDomain: z.hostname().optional(),
      arcSealer: z.never().optional(),
    }),
    attachments: z
      .array(
        z.object({
          attachmentId: z.string().min(1),
          filename: z.string().optional(),
          size: z.number().optional(),
          contentType: z.string().optional(),
        }),
      )
      .max(2)
      .default([]),
  })
  .transform((m, ctx) => {
    const text = (m.extractedText ?? m.text ?? "").trim();
    if (!text || text.length > 12000) {
      ctx.addIssue({ code: "custom", message: "Missing or oversized brief" });
      return z.NEVER;
    }
    return { ...m, extractedText: text };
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
  // AgentMail omits the signer on multi-domain signatures. Only a verified
  // envelope under the From domain can supply alignment in that case.
  const alignedSpf =
    auth.spf === "pass" &&
    auth.spfDomain !== undefined &&
    (auth.spfDomain === domain || auth.spfDomain.endsWith("." + domain));
  return (
    c.inbox === m.inboxId &&
    (m.to.includes(c.inbox) || m.cc.includes(c.inbox)) &&
    c.team.includes(m.from) &&
    auth.dmarcDomain === domain &&
    (auth.dkimDomain === undefined ? alignedSpf : auth.dkimDomain === domain) &&
    (auth.spfDomain === undefined || alignedSpf) &&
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
  kind: z.enum(["send", "reply", "all", "forward"]),
  to: z.array(address).min(1),
  cc: z.array(address),
  bcc: z.array(address),
  subject: z.string().regex(/^[^\r\n]{1,200}$/),
  text: z.string().min(1),
});
const comment = z.object({
  kind: z.literal("comment"),
  ticket: z.string().regex(/^[A-Z0-9_]+-\d+$/),
  body: z.string().min(1).max(4000),
});
export const decision = z.object({
  choice: z.discriminatedUnion("kind", [
    issue.extend({ kind: z.literal("create") }),
    comment,
    z.object({ kind: z.literal("reply"), text: z.string().min(1) }),
    mail.extend({ kind: z.enum(["send", "forward"]) }),
    z.object({ kind: z.literal("human") }),
    z.object({
      kind: z.literal("lookup"),
      service: z.string().min(1),
      query: z.string().min(1).max(1000),
    }),
  ]),
});
export const action = z.discriminatedUnion("kind", [
  issue.extend({ kind: z.literal("linear"), id: z.uuid(), teamId: z.uuid() }),
  comment.extend({ id: z.uuid(), teamId: z.uuid() }),
  mail,
]);
export type Action = z.infer<typeof action>;
export type Ports = {
  read: (id: string) => Promise<unknown>;
  draft: (m: Source, history: string[]) => Promise<unknown>;
  recent?: (excludeThread?: string) => Promise<string[]>;
  lookup?: (service: string, query: string) => Promise<string>;
  execute: (
    a: Action,
    operation: string,
    parent: string | null,
  ) => Promise<string>;
};
