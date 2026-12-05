import assert from "node:assert/strict"
import path from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { verifyWaybackCapture } from "../lib/wayback.ts"

const here = path.dirname(fileURLToPath(import.meta.url))
const cacheDir = path.join(here, "cache")

/**
 * Captures whose aggregate `.cdx.gz` is public and whose item is in the
 * published wayback_cdx_map. Capture index 0 is the newest row.
 */
const SAMPLES = [
  {
    name: "URLTeam Gleam-It fuel-line product photo",
    url: "https://gleamitproducts.com.au/wp-content/uploads/2025/03/gleamit-fuel-line-20l-150x150.jpg",
    index: 0,
    item: "archiveteam_urls_20250901205613_4c748c6d",
    timestamp: "20250901205451",
    digest: "LP4IE23RSSJYGZSOHBVMDUC4XVZC6U26",
    cdxSha1: "5041119c3eabedf7d41f8de7dc336e536a6945a2",
  },
  {
    name: "URLTeam 11thframe.com HTML article",
    url: "https://www.11thframe.com/news/article/12680/PBA-Tour-titles-as-of-Aug-31-2025-the-complete-historical-list?filter=all",
    index: 0,
    item: "archiveteam_urls_20250901205613_4c748c6d",
    timestamp: "20250901205521",
    digest: "JDC4REXM2OXF5YY6FQGRM22REGZ6SE76",
    cdxSha1: "5041119c3eabedf7d41f8de7dc336e536a6945a2",
  },
  {
    name: "URLTeam 22on1.com JavaScript",
    url: "https://www.22on1.com/wp-content/plugins/Ultimate_VC_Addons/assets/min-js/ultimate_bg.min.js",
    index: 0,
    item: "archiveteam_urls_20250901000038_b0bdc8ac",
    timestamp: "20250831234958",
    digest: "3XXVUNNS7KA542GG6QUJKJ5X2V5NXNJ7",
    cdxSha1: "540e28d4fca3e3dc04e2e5dce26b0fcd197b35df",
  },
  {
    name: "ArchiveBot French Wikipedia Antonov An-225",
    url: "https://fr.m.wikipedia.org/wiki/Antonov_An-225",
    index: 15,
    item: "archiveteam_archivebot_go_20200408000002",
    timestamp: "20200407175254",
    digest: "M7FEBGTLTFGAALHV2AKSTKZUHKKIP4YW",
    cdxSha1: "e2806f8b3f6a03646a93861e95279600b79e2ab4",
  },
]

for (const sample of SAMPLES) {
  test(
    `${sample.name} verifies through the public aggregate CDX`,
    { timeout: 600_000 },
    async () => {
      const verified = await verifyWaybackCapture({
        url: sample.url,
        cacheDir,
        index: sample.index ?? 0,
      })
      assert.equal(verified.item, sample.item)
      assert.equal(verified.capture.timestamp, sample.timestamp)
      assert.equal(verified.capture.url, sample.url)
      assert.equal(verified.contentDigest, sample.digest)
      assert.equal(verified.cdxSha1.toString("hex"), sample.cdxSha1)
      assert.ok(verified.attestation.height > 0)
      assert.match(verified.attestation.hash, /^[0-9a-f]{64}$/)
      assert.ok(verified.attestation.time > 0)
    },
  )
}
