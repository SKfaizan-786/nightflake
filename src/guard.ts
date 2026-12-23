import ts from "typescript";
import type { GuardOptions } from "./model.js";

export interface DiffFile {
  path: string;
  status: string;
  before: string;
  after: string;
  mode: string;
}

export const isTest = (path: string) =>
  /(?:^|\/)[^/]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(path) ||
  /(?:^|\/)(?:__tests__|tests?)\/[^/]+(?:\/[^/]+)*\.[cm]?[jt]sx?$/i.test(path);
const isCode = (path: string) => /\.[cm]?[jt]sx?$/i.test(path);
const gates =
  /(?:^\.github\/|(?:^|\/)(?:\.git(?:attributes|modules|ignore)$|sonar-project\.properties$|package(?:-lock)?\.json$|(?:vite|vitest)(?:\.[\w-]+)*\.config\.[cm]?[jt]sx?$))/i;
const suppressed = new Set(["skip", "only", "todo"]);
const timeout = new Set(["testTimeout", "hookTimeout", "teardownTimeout"]);
const wait = new Set(["sleep", "setTimeout", "Atomics.wait"]);
const controls = /--(?:testTimeout|hookTimeout|teardownTimeout)\b/i;

function identifier(node: ts.Node | undefined): string {
  return node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node))
    ? node.text
    : "";
}

function markers(path: string, text: string): Map<string, number> {
  const found = new Map<string, number>();
  const add = (key: string) => found.set(key, (found.get(key) ?? 0) + 1);
  if (isCode(path)) {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)
      ) {
        const name = identifier(
          ts.isPropertyAccessExpression(node)
            ? node.name
            : node.argumentExpression,
        );
        if (suppressed.has(name)) add(`test suppression .${name}`);
        if (name === "wait" && node.expression.getText(file) === "Atomics")
          add("wait primitive Atomics.wait");
      }
      if (ts.isIdentifier(node) && wait.has(node.text))
        add(`wait primitive ${node.text}`);
      if (
        ts.isElementAccessExpression(node) &&
        wait.has(identifier(node.argumentExpression))
      ) {
        add(`wait primitive ${identifier(node.argumentExpression)}`);
      }
      if (ts.isStringLiteralLike(node) && controls.test(node.text))
        add(`global test timeout: ${node.text}`);
      if (ts.isPropertyAssignment(node) && timeout.has(identifier(node.name))) {
        add(
          `global test timeout: ${identifier(node.name)} = ${node.initializer.getText(file)}`,
        );
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        const lhs = node.left.getText(file);
        if (
          [...timeout].some(
            (name) =>
              lhs.endsWith(`.${name}`) ||
              lhs.match(new RegExp(`\\[['"]${name}['"]\\]$`)),
          )
        ) {
          add(`global test timeout: ${lhs} = ${node.right.getText(file)}`);
        }
      }
      if (
        isTest(path) &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        /^(?:xit|xtest|xdescribe|fit|fdescribe)$/.test(node.expression.text)
      )
        add(`test suppression ${node.expression.text}`);
      ts.forEachChild(node, visit);
    };
    visit(file);
  } else if (controls.test(text)) {
    for (const line of text.split("\n").filter((line) => controls.test(line)))
      add(`global test timeout: ${line.trim()}`);
  }
  return found;
}

export function guardDiff(files: DiffFile[], options: GuardOptions): string[] {
  if (!files.length) return ["Tirion did not produce a patch"];
  const protectedPaths = options.protectedPaths.map((path) => {
    let cleaned = path.replaceAll("\\", "/").toLowerCase();
    while (cleaned.endsWith("/")) cleaned = cleaned.slice(0, -1);
    return cleaned;
  });
  return files.flatMap(({ path, status, mode, before, after }) => {
    const normalized = path.toLowerCase();
    const reasons: string[] = [];
    if (
      gates.test(path) ||
      protectedPaths.some(
        (root) => normalized === root || normalized.startsWith(`${root}/`),
      )
    ) {
      reasons.push(
        `${path}: protected path; production/pipeline changes need a human`,
      );
    } else if (options.testOnly && !isTest(path)) {
      reasons.push(`${path}: outside test-only edit policy`);
    }
    if (/[DT]/.test(status) || !/^100(?:644|755)$/.test(mode)) {
      reasons.push(
        `${path}: deleting or replacing files and non-regular entries is not allowed`,
      );
    }
    const original = markers(path, before);
    for (const [key, count] of markers(path, after)) {
      if (count > (original.get(key) ?? 0))
        reasons.push(`${path}: added or changed ${key}`);
    }
    return reasons;
  });
}
