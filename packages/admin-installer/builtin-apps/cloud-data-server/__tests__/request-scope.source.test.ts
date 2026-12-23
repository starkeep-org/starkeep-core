/**
 * The two gaps that the compiler leaves around the admission: a cast to its
 * types, and a door that skips the question about common data. This suite reads
 * the source for both.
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

/** A cast to a type that only the decision makes. */
const isCast = (node: ts.Node, source: ts.SourceFile): boolean =>
  (ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)) &&
  /\b(?:LibraryId|RequestScope|BrokerSubject|Admission|Decision)\b/.test(node.type.getText(source));

describe("the source around the admission", () => {
  it("casts nothing to a scope or a library outside request-scope.ts", () => {
    expect([...new Set(filesWith(isCast))]).toEqual(["request-scope.ts"]);
    // The search sees a cast in both spellings and through `unknown`.
    const made =
      "const a = id as LibraryId; const b = <RequestScope>x; c(y as unknown as LibraryId);";
    expect(matchesIn("made.ts", made, isCast)).toHaveLength(3);
  });

  it("leaves common data unasked at four doors only", () => {
    const unchecked = filesWith(
      (node, source) =>
        ts.isPropertyAssignment(node) &&
        node.name.getText(source) === "commonData" &&
        /unchecked/.test(node.initializer.getText(source)),
    );
    expect(unchecked).toEqual([
      "api-handler.ts", // A public link: no token names the owner's groups.
      "oauth-authorize.ts", // The approval: the callback asked before it.
      "oauth-token.ts", // The code: the first request with the token asks.
      "sign-in-routes.ts", // The sign-in: each request with the session asks.
    ]);
  });

  it("asks for an account's apps in the decision only", () => {
    const asks = filesWith(
      (node, source) =>
        ts.isCallExpression(node) && node.expression.getText(source) === "mayUseApp",
    );
    expect(asks).toEqual(["request-scope.ts"]);
  });
});
