// Loaded only into the offline child process. No request falls back to the network.
Date.prototype.getUTCDay = () => (Bun.env.SCENARIO === "digest" ? 1 : 0);
Date.prototype.getUTCHours = () => 9; // Isolate the worker from the independent weekday cron.
import { mock } from "bun:test";
import { z } from "zod";
import { c, message } from "../example";
import { appendFileSync } from "node:fs";
mock.module("ai", () => ({
  Output: { object: () => ({}) },
  generateText: async ({ prompt }: { prompt: string }) => {
    if (!prompt.includes("verified proof")) throw Error("Attachment missing");
    const parsed = z
      .object({
        subject: z.string(),
        catalog: z.array(z.object({ name: z.string() })),
        quotedMaterial: z.string().optional(),
      })
      .parse(JSON.parse(prompt));
    if (!parsed.catalog.some((p) => p.name === "linear"))
      throw Error("Service not discovered");
    if (
      Bun.env.SCENARIO === "linear" &&
      !parsed.quotedMaterial?.includes("Forwarded proof")
    )
      throw Error("Missing forwarded material");
    const output =
      parsed.subject === "Project overview"
        ? { choice: { kind: "lookup", service: "linear", query: "projects" } }
        : parsed.subject === "Fwd: Launch poster"
          ? {
              choice: {
                kind: "create",
                title: "Proof launch poster",
                description: "Verify Friday",
              },
            }
          : prompt.includes("Comment request")
            ? {
                choice: {
                  kind: "comment",
                  body: "Proof ready",
                  ticket: "DES-42",
                },
              }
            : prompt.includes("Forward brief")
              ? {
                  choice: {
                    kind: "forward",
                    to: ["vendor@outside.example"],
                    cc: [],
                    bcc: [],
                    subject: "Proof",
                    text: "Please check",
                  },
                }
              : prompt.includes("New email")
                ? {
                    choice: {
                      kind: "send",
                      to: [c.operator],
                      cc: [],
                      bcc: ["vendor@outside.example"],
                      subject: "Review",
                      text: "Please check",
                    },
                  }
                : {
                    title: "Proof launch poster",
                    description: "Verify Friday",
                  };
    return { output };
  },
}));
const wire = z.object({
  input: z.object({
    id: z.uuid(),
    teamId: z.literal(c.linearTeam),
    title: z.string(),
  }),
});
const transport: typeof fetch = Object.assign(
  async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname);
    const body = await req.text();
    appendFileSync(
      "wire.log",
      JSON.stringify({
        path,
        method: req.method,
        key: req.headers.get("Idempotency-Key"),
        body,
      }) + "\n",
    );
    if (url.hostname === "fixture.example")
      return new Response("verified proof");
    if (url.hostname === "api.linear.app") {
      const graph = z
        .object({ query: z.string(), variables: z.unknown() })
        .parse(JSON.parse(body));
      const issueId = "465b14c0-130d-44e5-b72d-00bbe9122b50";
      if (graph.query.includes("query team("))
        return Response.json({
          data: {
            team: {
              id: c.linearTeam,
              pinnedResources: [],
              resourceSections: [],
            },
          },
        });
      if (graph.query.includes("query team_projects("))
        return Response.json({
          data: {
            team: {
              projects: {
                nodes: [{ name: "Launch" }],
                pageInfo: { hasNextPage: false, hasPreviousPage: false },
              },
            },
          },
        });
      if (graph.query.includes("mutation createComment")) {
        const { input } = z
          .object({
            input: z.object({
              id: z.uuid(),
              issueId: z.literal(issueId),
              body: z.literal("Proof ready"),
            }),
          })
          .parse(graph.variables);
        return Response.json({
          data: { commentCreate: { success: true, comment: { id: input.id } } },
        });
      }
      if (graph.query.includes("query comment(")) {
        const { id } = z.object({ id: z.uuid() }).parse(graph.variables);
        return Response.json({ data: { comment: { id, reactions: [] } } });
      }
      const { variables } = z
        .object({
          variables: z.union([
            z.object({ id: z.union([z.uuid(), z.literal("DES-42")]) }),
            wire,
          ]),
        })
        .parse(JSON.parse(body));
      if ("id" in variables)
        return Response.json({
          data: {
            issue: {
              sharedAccess: { isShared: false, sharedWithUsers: [] },
              reactions: [],
              id: variables.id === "DES-42" ? issueId : variables.id,
              team: { id: c.linearTeam },
              identifier: "DES-42",
              teamId: c.linearTeam,
            },
          },
        });
      const { input } = variables;
      return Response.json({
        data: {
          issueCreate: {
            success: true,
            issue: { ...input, identifier: "DES-42" },
          },
        },
      });
    }
    if (url.hostname !== "api.agentmail.to") throw Error("Unexpected service");
    if (path.endsWith("/threads"))
      return Response.json({
        threads: [
          { thread_id: "unrelated", subject: "Daily proof", preview: "Ready" },
        ],
      });
    if (path.endsWith("/attachments/doc"))
      return Response.json({ text_url: "https://fixture.example/proof" });
    if (req.method === "GET") {
      const id = path.split("/").at(-1);
      return Response.json({
        inbox_id: c.inbox,
        thread_id: message.threadId,
        message_id: id,
        from: message.from,
        to: id === "linear" ? message.cc : message.to,
        cc: id === "manual" ? [] : id === "linear" ? message.to : message.cc,
        reply_to: message.replyTo,
        headers: {},
        labels: ["inbox"],
        subject:
          id === "lookup"
            ? "Project overview"
            : id === "linear"
              ? "Fwd: Launch poster"
              : id === "comment"
                ? "Comment request"
                : id === "forward"
                  ? "Forward brief"
                  : id === "new"
                    ? "New email"
                    : message.subject,
        extracted_text:
          id === "manual"
            ? "Send me my morning digest."
            : message.extractedText,
        text: message.extractedText + "\nForwarded proof: Friday",
        attachments: id === "manual" ? [] : [{ attachment_id: "doc" }],
        authentication_results: {
          dkim: "pass",
          dmarc: "pass",
          spf: "pass",
          spf_domain: "mail.example.com",
          dmarc_domain: "example.com",
        },
      });
    }
    if (await Bun.file("crash").exists()) process.exit(77);
    return Response.json({
      message_id: "<sent@agents.example.com>",
      thread_id: message.threadId,
    });
  },
  { preconnect: fetch.preconnect },
);
globalThis.fetch = transport;
