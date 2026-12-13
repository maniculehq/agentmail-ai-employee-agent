import { Webhook } from "svix";
import { config } from "./policy";
export const c = config.parse({
  inbox: "sam@agents.example.com",
  team: ["jo@example.com"],
  operator: "jo@example.com",
  linearTeam: "4263794a-e339-4eef-a024-5981a6269b47",
  budget: 3,
});
export const message = {
  inboxId: c.inbox,
  threadId: "launch",
  messageId: "<brief@example.com>",
  from: "Jo <jo@example.com>",
  to: [c.inbox],
  cc: ["printer@vendor.example"],
  replyTo: ["jo@example.com"],
  subject: "Linear all",
  extractedText: "Please file a task to proof the launch poster by Friday.",
  labels: ["inbox"],
  headers: {},
  authenticationResults: {
    dmarc: "pass",
    dmarcDomain: "example.com",
    dkim: "pass",
    dkimDomain: "example.com",
  },
};
export const verifier = new Webhook(
  crypto.getRandomValues(new Uint8Array(32)),
  { format: "raw" },
);
export const envelope = {
  inbox_id: c.inbox,
  thread_id: message.threadId,
  message_id: message.messageId,
};
export function signed(
  event: unknown = { event_type: "message.received", message: envelope },
) {
  const body = JSON.stringify(event);
  const now = new Date(),
    id = crypto.randomUUID();
  return new Request("https://example.com/webhooks/agentmail", {
    method: "POST",
    body,
    headers: {
      "svix-id": id,
      "svix-timestamp": String(Math.floor(now.getTime() / 1000)),
      "svix-signature": verifier.sign(id, now, body),
    },
  });
}
