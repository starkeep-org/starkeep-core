/**
 * Every use of the request's path in the handler's route chain, read from the
 * source with the TypeScript compiler. `every-route.test.ts` compares the uses
 * with its cases, so a new route without a case fails there by name.
 */
import ts from "typescript";
import * as protocol from "@starkeep/protocol-primitives";

/** One use of `subPath` or `rawPath` in the handler. */
export interface PathUse {
  /** The use as the source writes it, on one line: what a case names. */
  text: string;
  line: number;
  /** The method the same condition asks for, or null when it asks for none. */
  method: string | null;
  /** Whether a path meets the condition, for a literal or a pattern. */
  matches: ((path: string) => boolean) | null;
}

const PATH_NAMES = new Set(["subPath", "rawPath"]);

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** The string a literal or a constant of the protocol package holds. */
function stringOf(node: ts.Expression): string | null {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isIdentifier(node)) {
    const value = (protocol as Record<string, unknown>)[node.text];
    if (typeof value === "string") return value;
  }
  return null;
}

/** The method that `&&` joins to a condition, as in `method === "GET" && …`. */
function methodBeside(node: ts.Node): string | null {
  for (let at = node; ts.isExpression(at.parent as ts.Node); at = at.parent) {
    const parent = at.parent;
    if (
      !ts.isBinaryExpression(parent) ||
      parent.operatorToken.kind !== ts.SyntaxKind.AmpersandAmpersandToken
    ) {
      continue;
    }
    const found = /^method === "([A-Z]+)"$/.exec(
      oneLine((parent.left === at ? parent.right : parent.left).getText()),
    );
    if (found) return found[1]!;
  }
  return null;
}

/** The expression around one path name that says what the use is for. */
function useOf(name: ts.Identifier): Pick<PathUse, "text" | "matches"> & { node: ts.Node } {
  const parent = name.parent;
  if (
    ts.isBinaryExpression(parent) &&
    parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
  ) {
    const wanted = stringOf(parent.left === name ? parent.right : parent.left);
    return {
      node: parent,
      text: oneLine(parent.getText()),
      matches: wanted === null ? null : (path) => path === wanted,
    };
  }
  if (ts.isPropertyAccessExpression(parent) && ts.isCallExpression(parent.parent)) {
    const call = parent.parent;
    const argument = call.arguments[0];
    let matches: PathUse["matches"] = null;
    if (parent.name.text === "match" && argument && ts.isRegularExpressionLiteral(argument)) {
      const [, pattern, flags] = /^\/(.*)\/([a-z]*)$/s.exec(argument.text)!;
      const regex = new RegExp(pattern!, flags);
      matches = (path) => regex.test(path);
    }
    if (parent.name.text === "startsWith" && argument) {
      const prefix = stringOf(argument);
      if (prefix !== null) matches = (path) => path.startsWith(prefix);
    }
    return { node: call, text: oneLine(call.getText()), matches };
  }
  if (ts.isCallExpression(parent)) {
    // Named by the function and its plain arguments: a callback argument
    // would make the name as long as the callback.
    const args = parent.arguments.map((a) => (ts.isIdentifier(a) ? a.text : "…"));
    return {
      node: parent,
      text: `${oneLine(parent.expression.getText())}(${args.join(", ")})`,
      matches: null,
    };
  }
  if (ts.isShorthandPropertyAssignment(parent) || ts.isPropertyAssignment(parent)) {
    let at: ts.Node = parent;
    while (at.parent && !ts.isCallExpression(at)) at = at.parent;
    const callee = ts.isCallExpression(at) ? oneLine(at.expression.getText()) : "an object";
    return { node: parent, text: `${callee}({ ${name.text} })`, matches: null };
  }
  if (ts.isTemplateSpan(parent)) {
    return { node: parent, text: `text with ${name.text}`, matches: null };
  }
  return { node: parent, text: oneLine(parent.getText()), matches: null };
}

/** Every use of the path in `handleEvent`, in the source's order. */
export function pathUses(source: string): PathUse[] {
  const file = ts.createSourceFile("api-handler.ts", source, ts.ScriptTarget.ES2022, true);
  const handleEvent = file.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === "handleEvent",
  );
  if (!handleEvent) throw new Error("api-handler.ts holds no function handleEvent");
  const uses: PathUse[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && PATH_NAMES.has(node.text) && isUse(node)) {
      const { node: use, text, matches } = useOf(node);
      uses.push({
        text,
        matches,
        method: methodBeside(use),
        line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(handleEvent);
  return uses;
}

/** Not the declaration of the variable, and not the property `event.rawPath`. */
function isUse(name: ts.Identifier): boolean {
  const parent = name.parent;
  if (ts.isBindingElement(parent)) return false;
  if (ts.isVariableDeclaration(parent) && parent.name === name) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === name) return false;
  return !(ts.isPropertyAccessExpression(parent) && parent.name === name);
}
