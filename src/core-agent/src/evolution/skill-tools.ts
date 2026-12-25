import { defineTool, type AgentTool } from "../tools/base.js";
import { parameterError } from '../../../../bin/tool-parameter-errors.cjs';
import { createLogger } from "../shared/logger.js";
import type { SkillStore } from "./skill-store.js";

const log = createLogger("skill-manage");

/**
 * Create the skill_manage tool that the LLM uses to create, read,
 * patch, list, and delete learned skills.
 *
 * `onCreated` fires after a successful `create` action with the new skill
 * id — Orkas uses this to append the new skill to the current agent's
 * `skill_list` so the runtime allowlist filter can see it on the next turn.
 * The callback is fire-and-forget; exceptions are logged but don't fail
 * the tool call.
 *
 * Modeled after Hermes-Agent's skill_manager_tool.py.
 */
export function createSkillManageTool(
  store: SkillStore,
  onCreated?: (id: string) => void | Promise<void>,
): AgentTool {
  type SkillManageAction = "create" | "read" | "patch" | "list" | "delete";
  const actionFields: Readonly<Record<SkillManageAction, ReadonlySet<string>>> = {
    list: new Set(["action"]),
    read: new Set(["action", "id"]),
    delete: new Set(["action", "id"]),
    create: new Set(["action", "id", "name", "description", "body", "tags"]),
    patch: new Set(["action", "id", "old_string", "new_string", "replace_all"]),
  };
  const access = store.commander?.access;
  const actions: SkillManageAction[] = access === "read" ? ["list", "read"]
    : access === "maintain" ? ["create", "read", "patch", "list"] : ["create", "read", "patch", "list", "delete"];
  return defineTool({
    name: "skill_manage",
    description: access === "read" ? "List or read Commander's private learned skills. Use read_files for regular host Skills."
      : access === "maintain" ? "List, read, create or patch Commander's private reusable procedures."
      : "List, read, create, patch, or delete this agent's learned reusable skills. Regular host Skills are loaded with read_files instead.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [...actions],
          description: access === "read" ? "list: no fields; read: id."
            : access ? "list: no fields; read: id; create: id/name/description/body; patch: id/old_string/new_string."
            : "list: no fields; read/delete: id; create: id/name/description/body; patch: id/old_string/new_string. Omit other-action fields.",
        },
        id: {
          type: "string",
          description: access ? "Skill identifier. Required except for list." : "Skill identifier (lowercase, hyphens/underscores). Required for create/read/patch/delete.",
          pattern: "^[a-z0-9][a-z0-9_-]*$",
          maxLength: 64,
        },
        ...(access === "read" ? {} : {
          name: {
            type: "string",
            description: "Human-readable skill name (max 60 ASCII chars or 30 CJK/Japanese chars). Required for create.",
          },
          description: {
            type: "string",
            description: "One-line skill description (max 1024 chars). Required for create.",
          },
          body: {
            type: "string",
            description: "Markdown body with procedures/instructions. Required for create.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional tags for categorization. Used with create.",
          },
          old_string: {
            type: "string",
            description: "Text to find in the skill body. Required for patch.",
          },
          new_string: {
            type: "string",
            description: "Replacement text. Required for patch.",
          },
          replace_all: {
            type: "boolean",
            description: "Replace all occurrences (default: false). Used with patch.",
          },
        }),
      },
      required: ["action"],
      additionalProperties: false,
    },
    async execute(input) {
      const action = input.action as SkillManageAction;

      if (!actions.includes(action)) {
        return parameterError(`Unknown action: ${String(action)}`, ['action'], 'invalid_value');
      }
      const unexpected = Object.keys(input)
        .filter((key) => !actionFields[action].has(key))
        .sort();
      if (unexpected.length) {
        return parameterError(`Error: skill_manage(${action}) does not accept: ${unexpected.join(", ")}`, unexpected, 'unsupported_field');
      }

      try {
        switch (action) {
          case "list": {
            const skills = await store.list();
            const scope = `Private learned skills: ${skills.length}`;
            if (skills.length === 0) {
              return { content: access ? scope : scope + "\nCreate one after completing a complex task." };
            }
            const lines = skills.map(
              (s) =>
                `- **${s.name}** (${s.id}): ${s.description} [patches: ${s.patchCount}, tags: ${(s.tags ?? []).join(", ") || "none"}]`,
            );
            return { content: `${scope}\n\n${lines.join("\n")}` };
          }

          case "read": {
            const id = input.id as string;
            if (!id) return parameterError("Error: 'id' is required for read action.", ['id'], 'required');
            const skill = await store.read(id);
            if (!skill) return { content: `Skill not found: ${id}`, isError: true };
            if (!access) await store.touch(id).catch(() => {});
            return {
              content: [
                `# ${skill.frontmatter.name}`,
                `> ${skill.frontmatter.description}`,
                `> Updated: ${skill.frontmatter.updatedAt} | Patches: ${skill.frontmatter.patchCount}`,
                "",
                skill.body,
              ].join("\n"),
              // Learned skills use skill_manage instead of read_files, but the
              // returned body has the same load-bearing, read-whole semantics.
              verbatimDocument: true,
            };
          }

          case "create": {
            const id = input.id as string;
            const name = input.name as string;
            const description = input.description as string;
            const body = input.body as string;
            const tags = input.tags as string[] | undefined;

            if (!id || !name || !description || !body) {
              return parameterError("Error: 'id', 'name', 'description', and 'body' are required for create action.",
                ['id', 'name', 'description', 'body'].filter(field => !input[field]), 'required');
            }

            const skill = await store.create({ id, name, description, body, tags });
            if (onCreated) {
              try { await onCreated(skill.id); }
              catch (err) { log.warn(`onCreated callback threw for skill "${skill.id}": ${(err as Error).message}`); }
            }
            return {
              content: access ? "Skill created: " + skill.id : `Skill created: ${skill.id} ("${skill.frontmatter.name}")\nPath: ${skill.path}`,
            };
          }

          case "patch": {
            const id = input.id as string;
            const oldStr = input.old_string as string;
            const newStr = input.new_string as string;
            const replaceAll = (input.replace_all as boolean) ?? false;

            if (!id || !oldStr || !newStr) {
              return parameterError("Error: 'id', 'old_string', and 'new_string' are required for patch action.",
                ['id', 'old_string', 'new_string'].filter(field => !input[field]), 'required');
            }

            const skill = await store.patch(id, oldStr, newStr, replaceAll);
            return {
              content: `Skill patched: ${skill.id} (patch #${skill.frontmatter.patchCount})`,
            };
          }

          case "delete": {
            const id = input.id as string;
            if (!id) return parameterError("Error: 'id' is required for delete action.", ['id'], 'required');
            const deleted = await store.delete(id);
            return {
              content: deleted ? `Skill deleted: ${id}` : `Skill not found: ${id}`,
              isError: !deleted,
            };
          }

          default:
            return parameterError(`Unknown action: ${action}`, ['action'], 'invalid_value');
        }
      } catch (err) {
        return { content: `Error: ${(err as Error).message}`, isError: true };
      }
    },
  });
}
