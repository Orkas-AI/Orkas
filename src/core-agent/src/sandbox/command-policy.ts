/** Default deny patterns are command shapes, not words in arbitrary arguments.
 * This is a bounded admission check, not a shell interpreter or an OS sandbox.
 * Opaque execution retains conservative matching; host approval stays separate.
 */
import { tokenize, literalPosixTokens, posixFileOperandTokens } from "./shell-words.js";

export type CheckedFileOperand = (file: string, access: "read" | "write") => boolean;

interface CheckedFileContext {
  variables: Readonly<Record<string, string>>;
  allows: CheckedFileOperand;
}

const DEFAULT_BLOCKED_COMMANDS = [
  "rm -rf /",
  "rm -rf /*",
  "mkfs",
  "dd if=",
  ":(){ :|:& };:",
  "chmod -R 777 /",
  "> /dev/sda",
  "shutdown",
  "reboot",
  "halt",
  "init 0",
  "init 6",
];

const SHAPES = DEFAULT_BLOCKED_COMMANDS.map(pattern => ({ pattern, words: pattern.toLowerCase().split(" ") }));
const REDIRECTS = new Set([">", ">>", "2>", "<"]);
const SEPARATORS = new Set([";", "&&", "||", "&", "|", "|&"]);
const POSSIBLE_WORD_EXPANSION = /[\[\]*?~]/;
// These commands can reinterpret operands as commands or scripts. Do not infer
// literal-data safety from the outer command position in these forms.
const OPAQUE = /^(?:!|su|sudo|doas|ssh|busybox|env|command|builtin|exec|nohup|time|nice|ionice|stdbuf|setsid|xargs|find|eval|alias|trap|source|\.|sh|bash|dash|ksh|zsh|fish|csh|tcsh|cmd|powershell|pwsh|python[0-9.]*|py|node|ruby|perl|php|awk|gawk|if|then|else|elif|while|until|do|for|function)$/;

function name(word: string): string {
  return (word.split(/[\\/]/).pop() || word).toLowerCase().replace(/\.exe$/, "");
}

function matchStage(words: string[]): string | null {
  const executable = name(words[0] || "");
  for (const shape of SHAPES) {
    const [cmd, ...args] = shape.words;
    if (executable !== cmd && !(cmd === "mkfs" && executable.startsWith("mkfs."))) continue;
    if (args.every((arg, i) => {
      const actual = (words[i + 1] || "").toLowerCase();
      // Keep the existing prefix restrictions for path/assignment patterns.
      return i === args.length - 1 && (arg.startsWith("/") || arg.endsWith("="))
        ? actual.startsWith(arg) : actual === arg;
    })) return shape.pattern;
  }
  return null;
}

/** Only ordinary, non-mutating command stages can preserve the file binding
 * across the list. The existing policy owns every other command shape. */
function checkedPosixFileOperands(command: string, files: CheckedFileContext): boolean {
  const tokens = posixFileOperandTokens(command, files.variables);
  if (!tokens?.some(token => token.expandedFile)) return false;
  let words: typeof tokens = [];
  let hasRedirect = false;
  const checked = new Set<string>();
  const allowsFile = (token: (typeof tokens)[number], access: "read" | "write") => {
    if ((!token.expandedFile && POSSIBLE_WORD_EXPANSION.test(token.value)) || token.value.split("/").includes("..")) return false;
    const key = `${access}:${token.value}`;
    if (checked.has(key)) return true;
    if (!files.allows(token.value, access)) return false;
    checked.add(key);
    return true;
  };
  const checkStage = () => {
    const [program, ...args] = words;
    words = [];
    const redirect = hasRedirect;
    hasRedirect = false;
    if (!program) return !redirect;
    if (program.expandedFile) return false;
    if (program.value === "cat") {
      const endOfOptions = args[0]?.value === "--";
      const operands = endOfOptions ? args.slice(1) : args;
      return operands.every(token => token.value === "-" || ((endOfOptions || !token.value.startsWith("-")) && allowsFile(token, "read")));
    }
    if (args.some(token => token.expandedFile)) return false;
    if (program.value === "echo") return true;
    if (program.value === "printf") {
      const format = args[args[0]?.value === "--" ? 1 : 0]?.value;
      // Keep only literal text and plain string conversions in this proof.
      return format !== undefined && !format.startsWith("-") && !POSSIBLE_WORD_EXPANSION.test(format)
        && !format.replace(/%%|%s/g, "").includes("%");
    }
    return false;
  };
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.type === "word") words.push(token);
    else if (REDIRECTS.has(token.value)) {
      const target = tokens[++i];
      const access = token.value === "<" ? "read" : "write";
      if (target?.type !== "word" || !allowsFile(target, access)) return false;
      hasRedirect = true;
    } else if (!SEPARATORS.has(token.value) || !checkStage()) return false;
  }
  return checkStage();
}

export function blockedCommand(command: string, custom: readonly string[] = [], posixLiterals = false,
  files?: CheckedFileContext): string | null {
  const normalized = command.trim().toLowerCase();
  // User-configured patterns retain their existing substring semantics.
  const customMatch = custom.find(pattern => normalized.includes(pattern.toLowerCase()));
  if (customMatch !== undefined) return customMatch;

  const literalTokens = posixLiterals ? literalPosixTokens(command) : null;
  const tokens = literalTokens ?? tokenize(command);
  let opaque = posixLiterals ? literalTokens === null : /[$`{}#]/.test(command);
  let words: string[] = [];
  let redirect: string | null = null;
  let blocked: string | null = null;
  const flush = () => {
    let start = 0;
    while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start])) start++;
    if (start) words = words.slice(start);
    opaque ||= OPAQUE.test(name(words[0] || ""));
    blocked ||= matchStage(words);
    words = [];
  };
  for (const token of tokens) {
    if (token.type === "op") {
      if (SEPARATORS.has(token.value)) { flush(); redirect = null; }
      else if (REDIRECTS.has(token.value)) redirect = token.value;
      else opaque = true;
      continue;
    }
    if (redirect) {
      if (redirect !== "<" && token.value.startsWith("/dev/sda")) blocked ||= "> /dev/sda";
      redirect = null;
    } else words.push(token.value);
  }
  flush();
  if (blocked) return blocked;
  if (opaque) {
    const violation = DEFAULT_BLOCKED_COMMANDS.find(pattern => normalized.includes(pattern.toLowerCase())) ?? null;
    if (violation && posixLiterals && files && checkedPosixFileOperands(command, files)) return null;
    return violation;
  }
  return null;
}
