import assert from "node:assert/strict";
import test from "node:test";

import {
  discoveryTagsField,
  KIND_PROSPECT_HEAD,
  latestByDTag,
  proposalConversionIds,
} from "./businessRecordContract.ts";
import {
  countPeopleRoles,
  countVerticals,
  searchCatalogue,
} from "./taxonomy.ts";

function event(id, created_at, dTag, content = "{}") {
  return {
    id,
    created_at,
    kind: KIND_PROSPECT_HEAD,
    tags: [["d", dTag]],
    content,
    pubkey: "a".repeat(64),
    sig: "b".repeat(128),
  };
}

test("latestByDTag uses the relay's lowest-id tie-break in either arrival order", () => {
  const earlier = event("a", 10, "record:one", '{"value":1}');
  const higherId = event("z", 11, "record:one", '{"value":"higher"}');
  const lowerId = event("b", 11, "record:one", '{"value":"lower"}');
  const invalid = event("c", 12, "record:one", "not-json");
  const parse = (item) => {
    try {
      return JSON.parse(item.content);
    } catch {
      return null;
    }
  };

  for (const tiedEvents of [
    [higherId, lowerId],
    [lowerId, higherId],
  ]) {
    const rows = latestByDTag([earlier, ...tiedEvents, invalid], parse);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].event.id, "b");
    assert.deepEqual(rows[0].record, { value: "lower" });
  }
});

test("proposal conversion ids stay fixed for retries of the same version", async () => {
  const first = await proposalConversionIds("proposal-a", "version-1");
  const retry = await proposalConversionIds("proposal-a", "version-1");
  const revision = await proposalConversionIds("proposal-a", "version-2");

  assert.deepEqual(retry, first);
  assert.notDeepEqual(revision, first);
  for (const id of Object.values(first)) {
    assert.match(
      id,
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
});

test("empty discovery tag extensions are omitted from older-relay writes", () => {
  assert.deepEqual(discoveryTagsField(undefined), {});
  assert.deepEqual(discoveryTagsField([]), {});
  const tags = [{ tag: "wedding guest", kind: "specialty", picked: true }];
  assert.deepEqual(discoveryTagsField(tags), { discoveryTags: tags });
});

test("frozen discovery taxonomy counts and filters match the handoff", () => {
  assert.equal(countVerticals(), 869);
  assert.equal(countPeopleRoles(), 96);
  assert.equal(
    searchCatalogue("businesses", "home decor", null).some(
      (row) => row.id === "home-furnishings-retailers",
    ),
    true,
  );
  assert.equal(
    searchCatalogue("people", "accountant", null).some((row) =>
      row.name.toLocaleLowerCase().includes("accountant"),
    ),
    true,
  );
});
