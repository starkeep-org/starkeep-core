/**
 * Every use of the request's path in the handler's route chain, read from the
 * source with the TypeScript compiler. `every-route.test.ts` compares the uses
 * with its cases, so a new route without a case fails there by name.
 */
import ts from "typescript";
import * as protocol from "@starkeep/protocol-primitives";

/** One use of the request's path in the handler. */
export interface PathUse {
  /** The use as the source writes it, on one line: what a case names. */
  text: string;
  line: number;
  /**
   * The method the same condition asks for, or null when it asks for none. A
   * question of another form, such as `method !== "GET"`, stands as written.
   */
  method: string | null;
  /** Whether a path meets the condition, for a literal or a pattern. */
  matches: ((path: string) => boolean) | null;
}

const PATH_NAMES = new Set(["subPath", "rawPath"]);

/**
 * The objects that hold the path under other names, and the parts of them that
 * say nothing about it. Any other use, such as `event.rawPath` or a call that
 * gets the whole `event`, counts as a use of the path.
 */
const HOLDERS = new Set(["event", "parsed"]);
const NOT_THE_PATH =
  /^(?:event\.(?:headers|cookies|body|isBase64Encoded|queryStringParameters|rawQueryString|requestContext\.(?:domainName|http\.method\b.*))|parsed\.appId)$/;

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

/** The conditions that `&&` joins, each one alone. */
function conjuncts(node: ts.Expression): ts.Expression[] {
  if (ts.isParenthesizedExpression(node)) return conjuncts(node.expression);
  return ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
    ? [...conjuncts(node.left), ...conjuncts(node.right)]
    : [node];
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
    for (const beside of conjuncts(parent.left === at ? parent.right : parent.left)) {
      const text = oneLine(beside.getText());
      if (/\bmethod\b/.test(text)) return /^method === "([A-Z]+)"$/.exec(text)?.[1] ?? text;
    }
  }
  return null;
}

/** Whether a text with the path is part of an answer or of a line in the log. */
function isMessage(template: ts.TemplateExpression): boolean {
  let at: ts.Node = template;
  while (ts.isBinaryExpression(at.parent)) at = at.parent;
  const call = at.parent;
  return (
    ts.isCallExpression(call) && /^(?:clientErr|console\.\w+)$/.test(call.expression.getText())
  );
}

/** The expression around one name of the path that says what the use is for. */
function useOf(name: ts.Expression): Pick<PathUse, "text" | "matches"> & { node: ts.Node } {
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
    return { node: parent, text: `${callee}({ ${name.getText()} })`, matches: null };
  }
  if (ts.isTemplateSpan(parent)) {
    const text = isMessage(parent.parent)
      ? `message with ${name.getText()}`
      : oneLine(parent.parent.parent.getText());
    return { node: parent.parent, text, matches: null };
  }
  return { node: parent, text: oneLine(parent.getText()), matches: null };
}

/** Every use of the path in one function, `handleEvent` by default, in the source's order. */
export function pathUses(source: string, functionName = "handleEvent"): PathUse[] {
  const file = ts.createSourceFile("api-handler.ts", source, ts.ScriptTarget.ES2022, true);
  const handler = file.statements.find(
    (s): s is ts.FunctionDeclaration =>
      ts.isFunctionDeclaration(s) && s.name?.text === functionName,
  );
  if (!handler) throw new Error(`the source holds no function ${functionName}`);
  const uses: PathUse[] = [];
  const visit = (node: ts.Node): void => {
    const path = ts.isIdentifier(node) ? pathAt(node) : null;
    if (path) {
      const { node: use, text, matches } = useOf(path);
      uses.push({
        text,
        matches,
        method: methodBeside(use),
        line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1,
      });
    }
    ts.forEachChild(node, visit);
  };
  if (handler.body) visit(handler.body);
  return uses;
}

/** The two lines that give the path its names. */
const NAMING = new Set(["rawPath = event.rawPath", "{ subPath } = parsed"]);

/** The expression at `name` that holds the path, or null when the name is none. */
function pathAt(name: ts.Identifier): ts.Expression | null {
  const { parent } = name;
  if (ts.isBindingElement(parent)) return null;
  if (ts.isVariableDeclaration(parent) && parent.name === name) return null;
  if (ts.isPropertyAssignment(parent) && parent.name === name) return null;
  if (ts.isPropertyAccessExpression(parent) && parent.name === name) return null;
  if (PATH_NAMES.has(name.text)) return name;
  if (!HOLDERS.has(name.text)) return null;
  let at: ts.Expression = name;
  while (ts.isPropertyAccessExpression(at.parent) && at.parent.expression === at) {
    // A method of a string, as in `event.rawPath.startsWith(…)`, is no part of the path.
    if (ts.isCallExpression(at.parent.parent) && at.parent.parent.expression === at.parent) break;
    at = at.parent;
  }
  if (NOT_THE_PATH.test(at.getText())) return null;
  return NAMING.has(oneLine(at.parent.getText())) ? null : at;
}
