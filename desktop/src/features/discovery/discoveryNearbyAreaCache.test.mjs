import assert from "node:assert/strict";
import test from "node:test";

import {
  cacheNearbyAreas,
  cachedNearbyAreas,
  MAX_CACHED_NEARBY_AREA_SELECTIONS,
  resetDiscoveryNearbyAreaCache,
} from "./discoveryNearbyAreaCache.ts";

test("reset clears derived nearby ordering for a community switch", () => {
  const selection = { label: "Kempton Park, Gauteng, South Africa" };
  const areas = [{ label: "Aston Manor, Gauteng, South Africa" }];
  cacheNearbyAreas(selection, areas);
  assert.equal(cachedNearbyAreas(selection), areas);

  resetDiscoveryNearbyAreaCache();

  assert.equal(cachedNearbyAreas(selection), null);
});

test("equal places share one cached ordering", () => {
  resetDiscoveryNearbyAreaCache();
  const selection = {
    label: "Sandton, Gauteng, South Africa",
    latitude: -26.1046,
    longitude: 28.0545,
    countryCode: "ZA",
    region: "Gauteng",
    kind: "suburb",
    boundingBox: null,
  };
  const areas = [{ label: "Rosebank, Gauteng, South Africa" }];
  cacheNearbyAreas(selection, areas);

  assert.equal(cachedNearbyAreas({ ...selection }), areas);
  assert.equal(
    cachedNearbyAreas({
      ...selection,
      label: "Randburg, Gauteng, South Africa",
    }),
    null,
  );
  resetDiscoveryNearbyAreaCache();
});

test("the cache holds more places than a busy owner searches", () => {
  assert.ok(MAX_CACHED_NEARBY_AREA_SELECTIONS >= 32);
});

test("the derived ordering cache stays bounded", () => {
  resetDiscoveryNearbyAreaCache();
  const selections = Array.from(
    { length: MAX_CACHED_NEARBY_AREA_SELECTIONS + 1 },
    (_, index) => ({
      label: `Place ${index}`,
      latitude: 0,
      longitude: 0,
      countryCode: "ZA",
      region: "Gauteng",
      kind: "suburb",
      boundingBox: null,
    }),
  );
  for (const selection of selections) cacheNearbyAreas(selection, []);

  assert.equal(cachedNearbyAreas(selections[0]), null);
  assert.deepEqual(cachedNearbyAreas(selections.at(-1)), []);
  resetDiscoveryNearbyAreaCache();
});
