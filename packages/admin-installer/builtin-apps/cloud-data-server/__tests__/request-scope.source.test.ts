/**
 * The gaps that the compiler leaves around the admission: a cast to its types
 * or to a type that fits everywhere, a library made from a key, and a door that
 * skips the question about common data. This suite reads the source for each.
 */
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = new URL("../src/", import.meta.url);

/** The files under `src` with a node that `found` accepts, one entry per node. */
function filesWith(found: (node: ts.Node, source: ts.SourceFile) => boolean): string[] {
  const files: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true }) as string[]) {
    if (!file.endsWith(".ts")) continue;
    files.push(...matchesIn(file, readFileSync(new URL(file, SRC), "utf8"), found));
  }
  return files.sort();
}

function matchesIn(
  file: string,
  text: string,
  found: (node: ts.Node, source: ts.SourceFile) => boolean,
): string[] {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true);
  const files: string[] = [];
  const visit = (node: ts.Node): void => {
    if (found(node, source)) files.push(file);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return files;
}

/** A cast, or a type guard, to a type that only the decision makes or that fits in its place. */
const isCast = (node: ts.Node, source: ts.SourceFile): boolean =>
  (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) || ts.isTypePredicateNode(node)) &&
  /\b(?:LibraryId|RequestScope|OwnScope|ViewScope|SetScope|GroupScope|GroupsScope|BrokerSubject|Admission|Decision|any|never)\b/.test(
    node.type?.getText(source) ?? "",
  );

/** What a door says about common data, as the source writes it. */
function saysOfCommonData(node: ts.Node, source: ts.SourceFile): string | null {
  if (ts.isShorthandPropertyAssignment(node) && node.name.text === "commonData")
    return node.name.text;
  if (!ts.isPropertyAssignment(node)) return null;
  const name = ts.isStringLiteralLike(node.name) ? node.name.text : node.name.getText(source);
  return name === "commonData" ? node.initializer.getText(source) : null;
}

/** A value that comes from the groups of a verified token, or from the decision about them. */
const FROM_GROUPS =
  /^(?:holdsCommonData\((?:claims|tokens)\.groups\)|(?:check|scope)\.commonData)$/;

describe("the source around the admission", () => {
  it("casts nothing to a scope or a library outside request-scope.ts", () => {
    expect([...new Set(filesWith(isCast))]).toEqual(["request-scope.ts"]);
    // The search sees each spelling, and the casts that the compiler takes for any type.
    const made =
      "const a = id as LibraryId; const b = <RequestScope>x; c(y as unknown as LibraryId);" +
      "d(y as any); e(y as never); function f(x: string): x is LibraryId { return true; }";
    expect(matchesIn("made.ts", made, isCast)).toHaveLength(6);
  });

  it("edits no scope with Object.assign, whose result the compiler takes for a scope", () => {
    const isAssign = (node: ts.Node, source: ts.SourceFile): boolean =>
      ts.isCallExpression(node) && node.expression.getText(source) === "Object.assign";
    // The headers of one answer.
    expect(filesWith(isAssign)).toEqual(["api-handler.ts"]);
    const made = 'sign(key, Object.assign({}, scope, { appId: "drive" }), token);';
    expect(matchesIn("made.ts", made, isAssign)).toHaveLength(1);
  });

  it("takes a library from a stored key for the S3 event only", () => {
    const takes = filesWith(
      (node, source) =>
        ts.isCallExpression(node) && node.expression.getText(source) === "libraryOfStoredKey",
    );
    // The record of the stored bytes, and the notice about them.
    expect(takes).toEqual(["api-handler.ts", "notices.ts"]);
  });

  it("leaves common data unasked at three doors only", () => {
    const isUnasked = (node: ts.Node, source: ts.SourceFile): boolean => {
      const says = saysOfCommonData(node, source);
      return says !== null && !FROM_GROUPS.test(says);
    };
    // The decision writes its own answer into the scope.
    const unchecked = filesWith(isUnasked).filter((file) => file !== "request-scope.ts");
    expect(unchecked).toEqual([
      "api-handler.ts", // A public link: no token names the owner's groups.
      "connect-pages.ts", // An approval: the callback read the groups before it.
      "oauth-token.ts", // The code: the first request with the token reads them.
    ]);
    // A door that answers the question itself, or hides the word, counts too.
    const made =
      'a({ commonData: true }); b({ "commonData": skip }); c({ commonData });' +
      "d({ commonData: holdsCommonData(claims.groups) || admin });";
    expect(matchesIn("made.ts", made, isUnasked)).toHaveLength(4);
  });

  it("reads what a person may do in a group in the decision only", () => {
    const finds = filesWith(
      (node, source) =>
        ts.isCallExpression(node) && node.expression.getText(source) === "findPlace",
    );
    expect(finds).toEqual(["request-scope.ts"]);
    // The lists themselves stand in one file, so no other statement decides.
    const names = filesWith(
      (node, source) =>
        ts.isPropertyAccessExpression(node) && /^CLOUD_TABLES\.appGroup/.test(node.getText(source)),
    );
    // The removal of a deleted group's files reads which groups are deleted.
    expect([...new Set(names)]).toEqual(["app-groups.ts", "deleted-group-files.ts"]);
  });

  it("reaches the files of every group of an app in one file, and for its room only", () => {
    const opens = filesWith(
      (node, source) =>
        ts.isNewExpression(node) && node.expression.getText(source) === "DsqlFileRoom",
    );
    // The limit over the app's files, the cleanup of the leftovers, and the search
    // for files of deleted groups.
    expect(opens).toEqual(["app-shared-files.ts", "app-shared-files.ts", "deleted-group-files.ts"]);
    // The session for leftovers opens for one caller.
    const text = readFileSync(new URL("api-handler.ts", SRC), "utf8");
    const uses = matchesIn(
      "api-handler.ts",
      text,
      (node, source) =>
        ts.isCallExpression(node) &&
        node.expression.getText(source) === "getAppCreds" &&
        node.arguments.some((arg) => arg.getText(source) === "LEFTOVERS"),
    );
    expect(uses).toHaveLength(1);
  });

  it("asks for an account's apps and for a view in the decision only", () => {
    const asks = filesWith(
      (node, source) =>
        ts.isCallExpression(node) && node.expression.getText(source) === "mayUseApp",
    );
    // The person's apps, and those of the owner of a view.
    expect(asks).toEqual(["request-scope.ts", "request-scope.ts"]);
    const finds = filesWith(
      (node, source) =>
        ts.isCallExpression(node) && node.expression.getText(source) === "findLibraryView",
    );
    expect(finds).toEqual(["request-scope.ts"]);
  });
});
