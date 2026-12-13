# An AI employee with its own inbox

Email Sam a brief. Sam drafts one Linear issue, waits for your approval, creates it and replies with the real issue identifier. Copy a vendor and the reply waits for separate review. A weekday email lists recent completions and requests that still need attention.

## Try it offline

Use Bun 1.4.0 and a terminal. From a fresh checkout of [maniculehq/agentmail-ai-employee-agent](https://github.com/maniculehq/agentmail-ai-employee-agent), run

```sh
bun install --frozen-lockfile
bun run demo
```

Jo asks Sam to proof a poster by Friday. Two independently signed deliveries represent one message. Watch the simulated operator approve the Linear draft and then approve a reply to Jo and the printer. Expect one simulated issue (DES-42), one reply-all, one digest and two `done` rows. The demo uses real Svix verification, policy and in-memory SQLite with local stand-ins for the network. It needs no accounts or keys.

## Connect a live inbox

1. Use a **dedicated** AgentMail inbox. Configure your receiving allowlist and register a webhook scoped to this inbox for `message.received`, `message.bounced` and `message.complained`. Route HTTPS POST requests at `/webhooks/agentmail` through a reverse proxy to `127.0.0.1:3000`, preserving the body and Svix headers. Save the signing secret privately. See [AgentMail webhooks](https://docs.agentmail.to/webhooks).
2. Run `cp .env.example .env` and restrict it to the service account. Set `EMPLOYEE_INBOX`, `AGENTMAIL_API_KEY` and `AGENTMAIL_WEBHOOK_SECRET`. Set `TEAM` to exact authorized mailboxes separated by commas without spaces. Include only individual addresses in domains where the mail administrator enforces From ownership. Set `OPERATOR_EMAIL` for digests. Addresses outside TEAM require approval, even colleagues.
3. Use a narrowly scoped Linear personal API key as `LINEAR_API_TOKEN` and a team UUID as `LINEAR_TEAM_ID`. Set `AI_GATEWAY_API_KEY` and `MODEL` to a Vercel AI Gateway key and a provider/model ID supporting structured output. Obtain permission to process the brief and attachments with that model **before** enabling the service.
4. Run `bun run start` from a private, persistent directory containing these files. This **enables real writes and sends**. Run one supervised process and use a second terminal in the same directory for review. Keep host time synchronized.

### Submit and review

Email Sam from a listed mailbox with subject **Linear** for a direct reply or **Linear all** to include the visible thread recipients. Use the exact subject. For example, write “File a task to proof the launch poster by Friday. Check the date against the attached brief.” Other subjects hand the thread to a person. Each accepted message is one task. Sam uses the current extracted text and up to two attachments (first 10,000 extracted characters each). Missing extraction retries then hands off. The model has no tools and can propose only a title and description. Check any claims and links before approval.

```sh
bun live.ts list
bun live.ts approve JOB OPERATION
bun live.ts stop JOB
```

Replace JOB and OPERATION with full values from a `review` row. Inspect the original message in AgentMail and the entire payload, including team ID or recipients. Approval authorizes exactly one operation. After approving issue creation, list again to see the ticket and any external mail review. Use **stop instead of approve** to take over the whole thread permanently. A stop cannot recall work already committed for dispatch. Start a new thread for a corrected request. Only trusted operators should have shell or database access. There is no web approval endpoint.

### Boundaries

- Svix authenticates the delivery. The worker fetches the message through the AgentMail SDK and checks the inbox, thread, message ID, allowlisted From and exact-domain DKIM and DMARC passes from provider metadata. Domain authentication depends on your provider enforcing mailbox identity. Missing verdicts, ARC forwarding, unsupported address formats, conflicting Reply-To, Auto-Submitted and suspicious labels fail closed. Avoid aliases, distribution lists, forwarding rules and case-sensitive mailboxes. The service cannot see downstream expansion.
- Replies use all Reply-To addresses when present, otherwise From. Reply-all adds original To and CC, excluding Sam and duplicates. Hidden recipients stay hidden. The SDK gets explicit To, CC and BCC arrays with automatic reply-all disabled. Every outgoing envelope, including a digest, passes the same gate. Local drafts bind the source snapshot, action, content and addresses to a SHA-256 operation ID. A changed snapshot or action cancels approval. The check assumes immutable source messages and provider delivery to explicit addresses.
- Each thread has three reply reservations, including uncertain sends. Signed bounces and complaints stop the reported thread and permanently suppress the affected addresses across threads. Inspect `human` rows manually. Review the suppression and stopped tables locally for feedback on completed sends.
- At or after 09:00 UTC on weekdays the process checks once for up to 50 outstanding requests and completions since the previous day's 09:00 UTC. Empty digests are skipped. Each inbox/operator/date/slot has one immutable snapshot. Distinct slots use full structured keys, even with identical subjects or text. Days entirely offline are skipped.

## Recovery contract

The server verifies raw bytes, validates the event and commits before returning 204. Bad signatures return 401, malformed signed events 400 and other inboxes 403. Storage failures return 503. Monitor delivery failures and arrange redelivery if the provider exhausts retries. The durable key is inbox plus message ID, independent of webhook attempt. Duplicate IDs intentionally represent one message.

After restart, queued work and approvals resume. Reads and model calls may repeat, with up to five failed preparation attempts (1, 2, 4, 8 second delays) before human handoff. SQLite commits the dispatch marker, exact payload, operation ID and any reply reservation **before** a write. Linear receives a persisted issue UUID. AgentMail receives an Idempotency-Key with SDK retries disabled.

An `uncertain` row means dispatch is in flight or the outcome is unknown, including a crash just before calling the provider or just after acceptance. The worker never retries it automatically. Stop the worker and check Linear by issue UUID or AgentMail sent records against the parent and exact envelope. Only for verified acceptance run

```sh
bun live.ts confirm JOB OPERATION RECEIPT
```

Use the real issue identifier (for example DES-42) or quoted outbound message ID. Confirming a ticket queues its reply. Confirming mail finishes the job. If acceptance is unknown, keep the row for investigation. If definitely absent, stop the thread and complete the work manually. Never delete the row to force a retry. This trades automatic completion for protection against duplicate effects.

This implementation uses Bun's SQLite WAL on one host. Protect the unencrypted database and backups like email. Use SQLite-aware backups, retain the deduplication history and reconcile writes before resuming a stale restore. No distributed locking across copies, automatic failover, conversational memory or guaranteed exactly-once remote writes. The AI SDK runs directly in Bun so the queue owns the entire lifecycle without Eve's Node 24 runtime.

## Development

`policy.ts` defines the trust boundary. `queue.ts` owns durable transitions. `live.ts` wires the official SDKs and operator CLI. GitHub Actions runs the frozen install, `bun run typecheck`, demo and `bun test` on pushes and pull requests. The tests use temporary SQLite files and signed synthetic events.
