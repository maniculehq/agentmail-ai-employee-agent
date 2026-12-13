# An AI employee with its own inbox

Email Sam a request, CC Sam on a conversation or forward a brief with a question above it. Sam can look up projects, draft a Linear issue, prepare a comment, answer the thread or compose mail. A separate operator review protects writes to Linear and delivery outside your trusted addresses.

## Try it offline

Use Bun 1.4.0 and a terminal. From a fresh checkout of [maniculehq/agentmail-ai-employee-agent](https://github.com/maniculehq/agentmail-ai-employee-agent), run

```sh
bun install --frozen-lockfile
bun run demo
```

Jo forwards a launch brief to a printer and CCs Sam to file a task by Friday. Two independently signed deliveries represent one message. Watch the simulated operator approve the Linear draft and then approve a reply to Jo and the printer. Expect one simulated issue (DES-42), one reply-all, one digest and two `done` rows. The demo uses real Svix verification, policy and in-memory SQLite with local stand-ins for the network. It needs no accounts or keys.

## Connect a live inbox

1. Use a **dedicated** AgentMail inbox. Configure your receiving allowlist and register a webhook scoped to this inbox for `message.received`, `message.bounced` and `message.complained`. Route HTTPS POST requests at `/webhooks/agentmail` through a reverse proxy to `127.0.0.1:3000`, preserving the body and Svix headers. Save the signing secret privately. See [AgentMail webhooks](https://docs.agentmail.to/webhooks).
2. Run `cp .env.example .env` and restrict it to the service account. Set `EMPLOYEE_INBOX`, `AGENTMAIL_API_KEY` and `AGENTMAIL_WEBHOOK_SECRET`. Set `TEAM` to exact authorized mailboxes separated by commas without spaces. Include only individual addresses in domains where the mail administrator enforces From ownership. Set `OPERATOR_EMAIL` for digests. Optional `INTERNAL_RECIPIENTS` lists exact receive-only addresses on team domains. They can receive internal mail automatically and cannot issue instructions. All other addresses require review, even on the same domain. Never trust a whole public email provider.
3. Use a narrowly scoped Linear personal API key as `LINEAR_API_TOKEN` and a team UUID as `LINEAR_TEAM_ID`. Set `AI_GATEWAY_API_KEY` and `MODEL` to a Vercel AI Gateway key and a provider/model ID supporting structured output. Obtain permission to send the brief, quoted material, prior conversation and attachments to the configured model **before** enabling the service.
4. Run `bun run start` from a private, persistent directory containing these files. This **enables real writes and sends**. Run one supervised process and use a second terminal in the same directory for review. Keep host time synchronized.

### Submit and review

From a TEAM address, put Sam in To or CC. Use an ordinary subject. Try these requests in separate threads.

- “What projects are in our Linear team?”
- “File an issue to check this poster against the attached brief by Friday.” Include a PDF with the dates.
- “Add a comment to DES-42 saying the proof is ready.” Substitute a ticket in the configured team.
- “Forward this message to the printer at printer@vendor.example.” Use a controlled test address.

Include your own instruction in the new text. The planner receives extracted text, up to 20,000 characters of quoted material and the first 20,000 extracted characters per attachment (two files maximum). A missing extraction retries and then hands off. Earlier requests and replies are stored in SQLite by thread. Up to ten completed exchanges are passed back in chronological order, limited to 2,000 characters per request and answer. The model is instructed to treat documents and past conversation as evidence. Check all draft content for misleading instructions and sensitive information.

One message proposes one action. An ordinary reply uses all visible recipients. The exact subjects **Linear** and **Linear all** select the issue-only shortcut. Both preserve visible thread recipients. Use **Human**, **Stop** or **Take over** as the subject to stop the thread. For immediate operator control use the CLI.

```sh
bun live.ts list
bun live.ts approve JOB OPERATION
bun live.ts stop JOB
```

Replace JOB and OPERATION with full values from a `review` row. Inspect the original message in AgentMail and the entire payload, including team ID or recipients. Approval authorizes exactly one operation. After approving an issue or comment, list again for the ticket and any reply review. New emails and forwards get a separate confirmation in the original thread after acceptance. A confirmation may have its own review. Unchanged internal replies and internal sends can go out automatically. Any forward, outside destination, redirected Reply-To or change in thread audience requires review. A source or draft edit invalidates the original approval. Start a fresh request to correct it. Use **stop instead of approve** to take over the whole thread permanently. A stop cannot recall work already committed for dispatch. Start a new thread for a corrected request. Only trusted operators should have shell or database access. There is no web approval endpoint.

### Test the weekday digest

At or after 09:00 UTC on weekdays the worker reports recent completions, items in progress and requests waiting for approval or intervention. It also reads up to 50 thread subjects from the last 24 hours. It skips empty reports. A fully offline day is skipped. Each inbox, operator, date and schedule slot has one snapshot.

To test without waiting, first complete an example task. From the authenticated operator address (also in TEAM), send Sam alone the exact body **Send me my morning digest.** Use no CC, attachments or alternate Reply-To. The full schedule prompt from the guide works too. This bypasses the clock only. No model chooses digest access or delivery. A duplicate delivery cannot create another report. The digest goes in a new email to the configured operator. A manual request in a stopped or exhausted thread cannot send.

### Connect a read service

The worker discovers trusted `services/*.ts` files at startup. A file named `services/releases.ts` adds the service named `releases`. For a local example, save the following and restart the worker.

```ts
export default {
  description: 'Look up a release date. Use the project name as the query.',
  async read(query: string) {
    return query === 'Poster' ? 'Poster ships on Friday.' : 'No matching release.';
  },
};
```

This sample returns fixed data. Replace it with a least-privilege read client. Every authorized teammate can request its results. Validate the query and keep private data out of responses. Modules run with the worker’s privileges and must be trusted. The planner selects a name from the catalog and supplies a query. Results follow the same recipient policy as replies. Writes require explicit action schemas and durable review handling.

The standalone app uses the official Linear SDK in `services/linear.ts` for ten recent issues, ten projects, creating issues and commenting. The guide demonstrates an Eve MCP connection. This project runs directly under Bun. The demo and tests use offline model and provider fixtures. The earlier live AgentMail check used simulated Linear and inference.

### Boundaries

- Svix authenticates the delivery. The worker fetches the message through the AgentMail SDK and checks the inbox, thread, message ID, allowlisted From and passing DKIM and DMARC from provider metadata. DMARC must match the From domain. A named DKIM signer must match it too. When multiple signatures leave the signer unnamed, passing SPF on that domain or a subdomain is required. Conflicting evidence fails closed. Domain authentication depends on your provider enforcing mailbox identity. Missing verdicts, ARC forwarding, unsupported address formats, conflicting Reply-To, Auto-Submitted and suspicious labels fail closed. Avoid aliases, distribution lists, forwarding rules and case-sensitive mailboxes. The service cannot see downstream expansion.
- Replies use all Reply-To addresses when present, otherwise From. Reply-all adds original To and CC, excluding Sam and duplicates. Hidden recipients stay hidden. The SDK gets explicit To, CC and BCC arrays with automatic reply-all disabled. Every outgoing envelope, including a digest, passes the same gate. Local drafts bind the source snapshot, action, content and addresses to a SHA-256 operation ID. A changed snapshot or action cancels approval. The check assumes immutable source messages and provider delivery to explicit addresses.
- Each thread has three mail reservations, including new sends, confirmations, manual reports and uncertain dispatches. Signed bounces and complaints stop the reported thread and permanently suppress the affected addresses across threads. Inspect `human` rows manually. Review the suppression and stopped tables locally for feedback on completed sends.

## Recovery contract

The server verifies raw bytes, validates the event and commits before returning 204. Bad signatures return 401, malformed signed events 400 and other inboxes 403. Storage failures return 503. Monitor delivery failures and arrange redelivery if the provider exhausts retries. The durable key is inbox plus message ID, independent of webhook attempt. Duplicate IDs intentionally represent one message.

After restart, queued work and approvals resume. Reads and model calls may repeat, with up to five failed preparation attempts (1, 2, 4, 8 second delays) before human handoff. SQLite commits the dispatch marker, exact payload, operation ID and any reply reservation **before** a write. Linear receives a persisted issue UUID. AgentMail receives an Idempotency-Key with SDK retries disabled.

An `uncertain` row means dispatch is in flight or the outcome is unknown, including a crash just before calling the provider or just after acceptance. The worker never retries it automatically. Stop the worker and check Linear by issue UUID or AgentMail sent records against the parent and exact envelope. Only for verified acceptance run

```sh
bun live.ts confirm JOB OPERATION RECEIPT
```

Use the real issue identifier (for example DES-42) or quoted outbound message ID. Confirming a ticket queues its reply. Confirming a new message or forward queues its thread confirmation. Confirming a reply or digest finishes its job. If acceptance is unknown, keep the row for investigation. If definitely absent, stop the thread and complete the work manually. Never delete the row to force a retry. This trades automatic completion for protection against duplicate effects.

This implementation uses Bun's SQLite WAL on one host. Protect the unencrypted database and backups like email. Use SQLite-aware backups, retain the deduplication history and reconcile writes before resuming a stale restore. No distributed locking across copies, automatic failover or guaranteed exactly-once remote writes. The AI SDK runs directly in Bun so the queue owns the entire lifecycle without Eve's Node 24 runtime.

## Development

`policy.ts` defines the trust boundary. `queue.ts` owns durable transitions. `live.ts` wires the official SDKs and operator CLI. GitHub Actions runs the frozen install, `bun run typecheck`, demo and `bun test` on pushes and pull requests. The tests use temporary SQLite files and signed synthetic events.
