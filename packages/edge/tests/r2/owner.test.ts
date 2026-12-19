import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createMockR2Bucket } from "@santi020k/edge-testing";
import { buildScopedObjectKey, deleteOwnerObjects } from "../../src/r2/index.js";

describe("@santi020k/edge/r2 owner deletion", () => {
  it("deletes one owner's objects across namespaces in bounded batches", async () => {
    const bucket = createMockR2Bucket();
    const keys = (namespace: string, ownerId: string, count: number) =>
      Array.from({ length: count }, (_, index) =>
        buildScopedObjectKey({ extension: "png", id: `o${index}`, namespace, ownerId }),
      );
    for (const key of [...keys("avatars", "u1", 3), ...keys("uploads", "u1", 4), ...keys("uploads", "u10", 2)]) {
      await bucket.put(key, "x");
    }

    assert.deepEqual(
      await deleteOwnerObjects({ bucket, maxDeletes: 5, namespaces: ["avatars", "uploads"], ownerId: "u1" }),
      {
        deleted: 5,
        done: false,
      },
    );
    assert.deepEqual(
      await deleteOwnerObjects({ bucket, maxDeletes: 5, namespaces: ["avatars", "uploads"], ownerId: "u1" }),
      {
        deleted: 2,
        done: true,
      },
    );
    const remaining = await bucket.list();
    assert.deepEqual(
      remaining.objects.map((object) => object.key),
      ["uploads/u10/o0.png", "uploads/u10/o1.png"],
    );
    assert.deepEqual(await deleteOwnerObjects({ bucket, namespaces: ["uploads"], ownerId: "u1" }), {
      deleted: 0,
      done: true,
    });
  });

  it("refuses owner IDs and namespaces that could widen the prefix", async () => {
    const bucket = createMockR2Bucket();
    await bucket.put("uploads/u1/a.png", "x");
    for (const ownerId of ["", "u1/..", "*", "u1/"]) {
      await assert.rejects(deleteOwnerObjects({ bucket, namespaces: ["uploads"], ownerId }), /owner identifier/u);
    }
    await assert.rejects(deleteOwnerObjects({ bucket, namespaces: [], ownerId: "u1" }), /namespace/u);
    await assert.rejects(deleteOwnerObjects({ bucket, namespaces: ["up/loads"], ownerId: "u1" }), /namespace/u);
    await assert.rejects(
      deleteOwnerObjects({ bucket, maxDeletes: 0, namespaces: ["uploads"], ownerId: "u1" }),
      RangeError,
    );
    assert.equal((await bucket.list()).objects.length, 1);
  });
});
