import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { test } from "node:test"
import {
  cdxContentDigest,
  lookupPartitionCdxSha1,
} from "../lib/wayback.ts"

const CDX = [
  " CDX N b a m s k r M S V g",
  "com,example)/ 20180101001551 http://example.com/ text/html 200 EUWBMLOTOYVXE5LDGY35QF2LQQWTIT3Z - - 970 123 item/file.warc.gz",
  "com,example)/ 20180101001551 https://example.com/other text/html 200 AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA - - 1 2 item/file.warc.gz",
].join("\n")

test("aggregate CDX digest is the k field for that capture", () => {
  const digest = cdxContentDigest(CDX, {
    timestamp: "20180101001551",
    url: "http://example.com/",
  })
  assert.equal(digest, "EUWBMLOTOYVXE5LDGY35QF2LQQWTIT3Z")
})

test("partition lookup returns the SHA-1 stored after SHA-256(item)", () => {
  const item = "example-item"
  const key = createHash("sha256").update(item).digest()
  const sha1 = Buffer.alloc(20, 7)
  const record = Buffer.concat([key, sha1])
  const otherKey = Buffer.alloc(32, 0xff)
  const other = Buffer.concat([otherKey, Buffer.alloc(20, 1)])
  const list = Buffer.compare(otherKey, key) < 0
    ? Buffer.concat([other, record])
    : Buffer.concat([record, other])
  assert.ok(lookupPartitionCdxSha1(list, item).equals(sha1))
})
