import { LinearClient } from "@linear/sdk";
import { z } from "zod";
import type { Action } from "../policy";
const linear = new LinearClient({
  apiKey: z.string().min(1).parse(Bun.env.LINEAR_API_TOKEN),
});
export default {
  description:
    'Use query "list" for the latest issues or "projects" for project names.',
  async read(mode: string) {
    if (!["list", "projects"].includes(mode))
      throw Error("Unknown Linear lookup");
    const team = await linear.team(z.uuid().parse(Bun.env.LINEAR_TEAM_ID));
    if (mode === "projects")
      return (
        (await team.projects({ first: 10 })).nodes
          .map((p) => p.name)
          .join("\n") || "No projects."
      );
    return (
      (await team.issues({ first: 10 })).nodes
        .map((i) => i.identifier + " " + i.title)
        .join("\n") || "No issues."
    );
  },
};
export async function writeLinear(
  a: Extract<Action, { kind: "comment" | "linear" }>,
) {
  if (a.kind === "comment") {
    const target = await linear.issue(a.ticket);
    if (target.teamId !== a.teamId || target.identifier !== a.ticket)
      throw Error("Unexpected Linear issue");
    const result = await linear.createComment({
      id: a.id,
      issueId: target.id,
      body: a.body,
    });
    if (!result.success || (await result.comment)?.id !== a.id)
      throw Error("Check comment");
    return target.identifier;
  } else {
    const result = await linear.createIssue({
      id: a.id,
      teamId: a.teamId,
      title: a.title,
      description: a.description,
    });
    const created = await result.issue;
    if (!result.success || created?.id !== a.id) throw Error("Check Linear");
    return created.identifier;
  }
}
