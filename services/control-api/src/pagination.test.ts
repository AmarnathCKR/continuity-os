import assert from "node:assert/strict";
import { test } from "node:test";
import { type CursorScope, CursorSigner, toPage } from "./pagination.ts";

const signer = new CursorSigner("a".repeat(32));
const scope: CursorScope = {
  operation: "listProjects",
  owner: "org-1",
  sort: "-id",
  filters: { status: "active", system: undefined },
};
const INVALID = { code: "INVALID_CURSOR" };

test("a cursor returns its position for the same request", () => {
  const cursor = signer.encode(scope, "item-9");
  assert.equal(signer.decode(scope, cursor), "item-9");
  const reordered = { ...scope, filters: { status: "active" } };
  assert.equal(signer.decode(reordered, cursor), "item-9");
});

test("a cursor is rejected for any other request", () => {
  const cursor = signer.encode(scope, "item-9");
  for (const changed of [
    { operation: "listSystems" },
    { owner: "org-2" },
    { sort: "name" },
    { filters: { status: "archived" } },
    { filters: {} },
  ]) {
    assert.throws(
      () => signer.decode({ ...scope, ...changed }, cursor),
      INVALID,
    );
  }
});

test("a changed, unsigned or foreign cursor is rejected", () => {
  const cursor = signer.encode(scope, "item-9");
  const [payload = "", signature = ""] = cursor.split(".");
  const forged = Buffer.from(
    Buffer.from(payload, "base64url").toString().replace("item-9", "item-1"),
  ).toString("base64url");
  for (const value of [
    "",
    ".",
    "abc",
    payload,
    `${payload}.`,
    `${forged}.${signature}`,
    `${cursor}.x`,
    new CursorSigner("b".repeat(32)).encode(scope, "item-9"),
  ]) {
    assert.throws(() => signer.decode(scope, value), INVALID, value);
  }
});

test("a page has a next cursor only when more rows exist", () => {
  const rows = [{ id: "3" }, { id: "2" }, { id: "1" }];
  const encode = (id: string) => `after ${id}`;
  assert.deepEqual(toPage(rows, 2, encode), {
    items: rows.slice(0, 2),
    nextCursor: "after 2",
  });
  assert.equal(toPage(rows, 3, encode).nextCursor, null);
  assert.deepEqual(toPage([], 3, encode), { items: [], nextCursor: null });
});
