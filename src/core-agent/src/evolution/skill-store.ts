import fs from "node:fs/promises";
import path from "node:path";
import { createLogger } from "../shared/logger.js";
import type { Skill, SkillSummary, SkillFrontmatter, EvolutionConfig } from "./types.js";

const log = createLogger("skill-store");

const SKILL_FILENAME = "SKILL.md";
const NAME_MAX_LEN = 64;
const DESC_MAX_LEN = 1024;
const NAME_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * SkillStore manages learned skills on the filesystem.
 *
 * Each skill lives in its own directory as a SKILL.md file with
 * YAML frontmatter (name, description, timestamps, patchCount, tags)
 * and a markdown body containing procedures/instructions.
 *
 * Modeled after Hermes-Agent's skill_manager_tool.py.
 */
export class SkillStore {
  private readonly skillsDir: string;
  private readonly config: EvolutionConfig;

  constructor(skillsDir: string, config: EvolutionConfig, readonly commander?: {
    access: "read" | "maintain";
    active?: () => boolean;
    disabled?: () => ReadonlySet<string>;
    changed?: (id: string) => void;
  }) {
    this.skillsDir = path.resolve(skillsDir);
    this.config = config;
  }

  private async checkOwner(): Promise<void> {
    if (!this.commander) return;
    if (this.commander.active && !this.commander.active()) throw new Error("Skill owner unavailable");
    for (const dir of [path.dirname(this.skillsDir), this.skillsDir]) {
      try { await this.rejectSymlink(dir, "skill store"); }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err; }
    }
  }

  /** Ensure the skills directory exists. */
  async init(): Promise<void> {
    await fs.mkdir(this.skillsDir, { recursive: true });
  }

  private async directories() {
    const entries = await fs.readdir(this.skillsDir, { withFileTypes: true }).catch((err) => {
      if (err.code === "ENOENT") return [];
      throw err;
    });
    return entries.filter(entry => entry.isDirectory());
  }

  /** List all skills (summary only, no full body). */
  async list(): Promise<SkillSummary[]> {
    await this.checkOwner();
    if (!this.commander) await this.init();
    const entries = await this.directories();
    const disabled = this.commander?.disabled?.();
    const summaries: SkillSummary[] = [];

    for (const entry of entries) {
      if (disabled?.has(entry.name)) continue;
      try {
        const skill = await this.readFile(entry.name);
        if (skill) {
          summaries.push({
            id: skill.id,
            name: skill.frontmatter.name,
            description: skill.frontmatter.description,
            createdAt: skill.frontmatter.createdAt,
            updatedAt: skill.frontmatter.updatedAt,
            patchCount: skill.frontmatter.patchCount,
            tags: skill.frontmatter.tags,
            lastUsedAt: skill.frontmatter.lastUsedAt,
          });
        }
      } catch {
        log.warn(`Skipping invalid skill directory: ${entry.name}`);
      }
    }

    return summaries.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** Read a skill by its id (directory name). Returns null if not found. */
  async read(id: string): Promise<Skill | null> {
    await this.checkOwner();
    if (this.commander?.disabled?.().has(id)) throw new Error("Skill disabled");
    return this.readFile(id);
  }

  private async readFile(id: string): Promise<Skill | null> {
    const { skillDir, skillPath } = this.resolveSkillPaths(id);
    let raw: string;
    try {
      await this.rejectSymlink(skillDir, "skill directory");
      await this.rejectSymlink(skillPath, SKILL_FILENAME);
      raw = await fs.readFile(skillPath, "utf-8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }

    const { frontmatter, body } = parseFrontmatter(raw);
    return { id, frontmatter, body, path: skillPath };
  }

  /** Create a new skill. Returns the created skill or throws on validation error. */
  async create(opts: {
    id: string;
    name: string;
    description: string;
    body: string;
    tags?: string[];
  }): Promise<Skill> {
    if (this.commander?.access === "read") throw new Error("Read-only skill store");
    this.validateId(opts.id);
    this.validateName(opts.name);
    this.validateDescription(opts.description);

    const fullContent = opts.body.length;
    if (fullContent > this.config.maxSkillContentLength) {
      throw new Error(
        `Skill content too long: ${fullContent} chars (max ${this.config.maxSkillContentLength})`,
      );
    }

    // Check name collision
    const existing = await this.read(opts.id);
    if (existing) {
      throw new Error(`Skill already exists: ${opts.id}`);
    }

    if (this.commander) {
      // Disabled entries also occupy space. Never evict an existing procedure.
      if ((await this.directories()).length >= this.config.maxSkills) {
        throw new Error("Maximum skill limit reached. Existing skills retained.");
      }
    } else {
      const all = await this.list();
      if (all.length >= this.config.maxSkills) {
        const evicted = this.pickLruCandidate(all);
        if (!evicted) throw new Error(`Maximum skill limit reached (${this.config.maxSkills}) and no eviction candidate found`);
        log.info(`Evicting least-recently-used skill "${evicted.id}" to make room (${all.length}/${this.config.maxSkills})`);
        await this.delete(evicted.id);
      }
    }

    const now = new Date().toISOString();
    const frontmatter: SkillFrontmatter = {
      name: opts.name,
      description: opts.description,
      createdAt: now,
      updatedAt: now,
      patchCount: 0,
      tags: opts.tags,
    };

    const content = serializeFrontmatter(frontmatter) + opts.body;
    const { skillDir, skillPath } = this.resolveSkillPaths(opts.id);

    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(skillPath, content, this.commander ? { flag: "wx" } : "utf-8");

    if (this.commander) this.commander.changed?.(opts.id);
    else log.info(`Created skill: ${opts.id}`);
    return { id: opts.id, frontmatter, body: opts.body, path: skillPath };
  }

  /**
   * Patch an existing skill by replacing text in its body.
   * Uses simple string replacement (exact match).
   */
  async patch(
    id: string,
    oldString: string,
    newString: string,
    replaceAll = false,
  ): Promise<Skill> {
    if (this.commander?.access === "read") throw new Error("Read-only skill store");
    const skill = await this.read(id);
    if (!skill) {
      throw new Error(`Skill not found: ${id}`);
    }

    if (oldString === newString) {
      throw new Error("old_string and new_string are identical");
    }

    if (!skill.body.includes(oldString)) {
      throw new Error(
        `old_string not found in skill body. ` +
        `Skill body starts with: "${skill.body.slice(0, 100)}..."`,
      );
    }

    let newBody: string;
    if (replaceAll) {
      newBody = skill.body.split(oldString).join(newString);
    } else {
      const idx = skill.body.indexOf(oldString);
      newBody =
        skill.body.slice(0, idx) + newString + skill.body.slice(idx + oldString.length);
    }

    if (newBody.length > this.config.maxSkillContentLength) {
      throw new Error(
        `Patched content too long: ${newBody.length} chars (max ${this.config.maxSkillContentLength})`,
      );
    }

    const updatedFrontmatter: SkillFrontmatter = {
      ...skill.frontmatter,
      updatedAt: new Date().toISOString(),
      patchCount: skill.frontmatter.patchCount + 1,
    };

    const content = serializeFrontmatter(updatedFrontmatter) + newBody;
    await fs.writeFile(skill.path, content, "utf-8");

    if (this.commander) this.commander.changed?.(id);
    else log.info(`Patched skill: ${id} (patch #${updatedFrontmatter.patchCount})`);
    return { id, frontmatter: updatedFrontmatter, body: newBody, path: skill.path };
  }

  /** Delete a skill by id. Returns true if deleted, false if not found. */
  async delete(id: string): Promise<boolean> {
    if (this.commander) throw new Error("Deletion unavailable");
    const { skillDir } = this.resolveSkillPaths(id);
    try {
      await this.rejectSymlink(skillDir, "skill directory");
      await fs.rm(skillDir, { recursive: true });
      log.info(`Deleted skill: ${id}`);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw err;
    }
  }

  /** Update lastUsedAt timestamp for a skill (called on skill_manage read). */
  async touch(id: string): Promise<void> {
    if (this.commander) return;
    const skill = await this.read(id);
    if (!skill) return;

    const updatedFrontmatter: SkillFrontmatter = {
      ...skill.frontmatter,
      lastUsedAt: new Date().toISOString(),
    };

    const content = serializeFrontmatter(updatedFrontmatter) + skill.body;
    await fs.writeFile(skill.path, content, "utf-8");
  }

  /** Build a concise skills index string for system prompt injection.
   *  When `allowlist` is provided, only matching skill ids are included. */
  async buildIndex(allowlist?: string[], onAdvertised?: (id: string) => void): Promise<string> {
    const advertise = (id: string) => {
      try { onAdvertised?.(id); } catch { /* best-effort attribution */ }
    };
    let skills = await this.list();
    if (allowlist !== undefined) {
      const allow = new Set(allowlist);
      skills = skills.filter((s) => allow.has(s.id));
    }
    if (skills.length === 0) return "";

    if (this.commander) {
      const lines = ["## Available Learned Skills", "Use skill_manage to list your private methods or read one by id. Current permissions still apply."];
      let remaining = 4000;
      for (const s of skills) {
        const line = ("- " + s.name + " (" + s.id + "): " + s.description.slice(0, 160)).replace(/\s+/g, " ");
        if (line.length + 1 > remaining) { lines.push("More available via list."); break; }
        lines.push(line);
        advertise(s.id);
        remaining -= line.length + 1;
      }
      return lines.join("\n");
    }
    for (const skill of skills) advertise(skill.id);
    const lines = skills.map(
      (s) => `- **${s.name}** (${s.id}): ${s.description}`,
    );

    return [
      "## Available Learned Skills",
      "",
      ...lines,
      "",
      // Scope this instruction explicitly to the list above. Other skill
      // surfaces (e.g. the regular `## Available skills (skills)` block injected by
      // the host app) live in different stores and are loaded differently
      // (read_files on the logical/path reference the host gives you) — picking the
      // wrong path here returns "Skill not found" and leads the model to
      // fabricate reasons (we've seen "skill is in a 'pending' state" on a
      // perfectly populated regular skill).
      `Use skill_manage(action='read', id='<id>') ONLY for the Learned Skills listed in this section. Regular skills shown elsewhere (e.g. under "## Available skills (skills)") are NOT in this store — load them with read_files using the exact read ref or path in the host's prompt instead.`,
    ].join("\n");
  }

  /**
   * Pick the least-recently-used skill for eviction. Skills that have never
   * been read (no lastUsedAt) are evicted first, sorted by createdAt so the
   * oldest unused skill goes first. Among used skills, the one with the
   * oldest lastUsedAt is picked.
   */
  private pickLruCandidate(skills: SkillSummary[]): SkillSummary | null {
    if (skills.length === 0) return null;

    return skills.reduce((lru, s) => {
      const lruTime = lru.lastUsedAt || lru.createdAt;
      const sTime = s.lastUsedAt || s.createdAt;
      // Prefer evicting never-used skills over used ones
      if (!lru.lastUsedAt && s.lastUsedAt) return lru;
      if (lru.lastUsedAt && !s.lastUsedAt) return s;
      return sTime < lruTime ? s : lru;
    });
  }

  private validateId(id: string): void {
    if (!NAME_PATTERN.test(id)) {
      throw new Error(
        `Invalid skill id: "${id}". Must match ${NAME_PATTERN} (lowercase, hyphens, underscores)`,
      );
    }
    if (id.length > NAME_MAX_LEN) {
      throw new Error(`Skill id too long: ${id.length} chars (max ${NAME_MAX_LEN})`);
    }
  }

  /** Resolve only one validated child directory of this store. The lexical
   * containment check is defense-in-depth beside the one-segment id grammar;
   * rejecting symlinks in read/delete prevents an externally planted entry
   * from redirecting patch/touch writes outside the learned-Skill store. */
  private resolveSkillPaths(id: string): { skillDir: string; skillPath: string } {
    this.validateId(id);
    const skillDir = path.resolve(this.skillsDir, id);
    const rel = path.relative(this.skillsDir, skillDir);
    if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Invalid skill id: "${id}" resolves outside the skill store`);
    }
    return { skillDir, skillPath: path.join(skillDir, SKILL_FILENAME) };
  }

  private async rejectSymlink(target: string, label: string): Promise<void> {
    const st = await fs.lstat(target);
    if (st.isSymbolicLink()) {
      throw new Error(`Unsafe ${label}: symbolic links are not allowed in learned skills`);
    }
  }

  private validateName(name: string): void {
    if (!name || name.trim().length === 0) {
      throw new Error("Skill name cannot be empty");
    }
    if (name.length > NAME_MAX_LEN) {
      throw new Error(`Skill name too long: ${name.length} chars (max ${NAME_MAX_LEN})`);
    }
  }

  private validateDescription(desc: string): void {
    if (!desc || desc.trim().length === 0) {
      throw new Error("Skill description cannot be empty");
    }
    if (desc.length > DESC_MAX_LEN) {
      throw new Error(
        `Skill description too long: ${desc.length} chars (max ${DESC_MAX_LEN})`,
      );
    }
  }
}

// --- Frontmatter parsing/serialization ---

/** Parse YAML frontmatter from a SKILL.md file. */
export function parseFrontmatter(raw: string): {
  frontmatter: SkillFrontmatter;
  body: string;
} {
  const match = raw.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) {
    throw new Error("Invalid SKILL.md: missing YAML frontmatter");
  }

  const yamlBlock = match[1];
  const body = match[2];

  // Simple YAML parser for our known flat structure
  const fields: Record<string, string> = {};
  let currentKey = "";
  const tagsList: string[] = [];
  let inTags = false;

  for (const line of yamlBlock.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (trimmed.startsWith("- ") && inTags) {
      tagsList.push(trimmed.slice(2).trim().replace(/^["']|["']$/g, ""));
      continue;
    }

    inTags = false;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx === -1) continue;

    const key = trimmed.slice(0, colonIdx).trim();
    const val = trimmed.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");
    currentKey = key;

    if (key === "tags" && val === "") {
      inTags = true;
      continue;
    }

    fields[key] = val;
  }

  return {
    frontmatter: {
      name: fields.name ?? "",
      description: fields.description ?? "",
      createdAt: fields.createdAt ?? new Date().toISOString(),
      updatedAt: fields.updatedAt ?? new Date().toISOString(),
      patchCount: parseInt(fields.patchCount ?? "0", 10) || 0,
      tags: tagsList.length > 0 ? tagsList : (fields.tags ? [fields.tags] : undefined),
      lastUsedAt: fields.lastUsedAt || undefined,
    },
    body,
  };
}

/** Serialize frontmatter to YAML and prepend to body. */
export function serializeFrontmatter(fm: SkillFrontmatter): string {
  const lines = [
    "---",
    `name: "${fm.name}"`,
    `description: "${fm.description}"`,
    `createdAt: "${fm.createdAt}"`,
    `updatedAt: "${fm.updatedAt}"`,
    `patchCount: ${fm.patchCount}`,
  ];

  if (fm.tags && fm.tags.length > 0) {
    lines.push("tags:");
    for (const tag of fm.tags) {
      lines.push(`  - "${tag}"`);
    }
  }

  if (fm.lastUsedAt) {
    lines.push(`lastUsedAt: "${fm.lastUsedAt}"`);
  }

  lines.push("---", "");
  return lines.join("\n");
}
