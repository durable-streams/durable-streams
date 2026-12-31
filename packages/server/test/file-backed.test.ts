/**
 * Implementation-specific tests for file-backed storage.
 * General correctness tests are in the conformance suite.
 */

import fs from "node:fs"
import * as path from "node:path"
import { tmpdir } from "node:os"
import { syncBuiltinESMExports } from "node:module"
import { afterEach, beforeEach, describe, expect, test } from "vitest"
import {
  DurableStreamTestServer,
  FileBackedStreamStore,
  decodeStreamPath,
  encodeStreamPath,
} from "@durable-streams/server"
import { decode, encode } from "./support/test-helpers"

// ============================================================================
// Test fixture for file-backed server
// ============================================================================

let dataDir: string
let server: DurableStreamTestServer

beforeEach(async () => {
  // Create temp directory for each test
  dataDir = fs.mkdtempSync(path.join(tmpdir(), `durable-stream-test-`))
  server = new DurableStreamTestServer({ dataDir, port: 0 })
  await server.start()
})

afterEach(async () => {
  await server.stop()
  // Clean up temp directory
  fs.rmSync(dataDir, { recursive: true, force: true })
})

// ============================================================================
// Path Encoding Tests (Implementation Detail)
// ============================================================================

describe(`Path Encoding`, () => {
  test(`should not misdetect hash suffix with base64url underscore`, () => {
    // Create a path that when base64url encoded ends with underscore + 16 chars
    // But those 16 chars are NOT a hex hash
    // Base64url uses [A-Za-z0-9_-], so we can construct a tricky case

    // This path will encode to something ending with _XXXXXXXXXXXXXXXX
    // where X are base64url chars (not necessarily hex)
    const trickyPath = `/stream/` + `a`.repeat(120) + `_test_value_data`

    const encoded = encodeStreamPath(trickyPath)
    const decoded = decodeStreamPath(encoded)

    expect(decoded).toBe(trickyPath)
  })

  test(`should use hash for very long paths`, () => {
    // Create a very long path that will get hashed
    const longPath = `/stream/` + `x`.repeat(250)

    const encoded = encodeStreamPath(longPath)

    // Should contain ~ separator for hash (not underscore)
    expect(encoded).toContain(`~`)

    // Should be truncated to reasonable length
    expect(encoded.length).toBeLessThan(200)

    // Note: Cannot decode hashed paths back to original since we've lost information
    // The hash is just to create a unique filesystem-safe identifier
  })
})

// ============================================================================
// Server Close Tests (Server Implementation Detail)
// ============================================================================

describe(`Server Close`, () => {
  test(`should handle store.close() errors gracefully`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    const testServer = new DurableStreamTestServer({ dataDir, port: 0 })
    await testServer.start()

    // Mock store.close() to reject (test runs with dataDir → FileBackedStreamStore)
    const fileStore = testServer.store as FileBackedStreamStore
    const originalClose = fileStore.close
    fileStore.close = () =>
      Promise.reject(new Error(`Close failed intentionally`))

    // Should reject with the error (not hang)
    try {
      await testServer.stop()
      throw new Error(`Expected stop() to throw`)
    } catch (err: unknown) {
      expect(err).toBeInstanceOf(Error)
      expect((err as Error).message).toBe(`Close failed intentionally`)
    }

    // Restore and cleanup - server might be partially stopped
    fileStore.close = originalClose
    try {
      await testServer.stop()
    } catch {
      // Ignore errors during cleanup
    }
  })
})

// ============================================================================
// Recovery and Crash Consistency Tests (File-Backed Specific)
// ============================================================================

describe(`Recovery and Crash Consistency`, () => {
  test(`should reconcile LMDB offset to file on recovery`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    // Create initial server and append data
    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/test`, { contentType: `text/plain` })
    await server1.store.append(`/test`, encode(`msg1`))

    // Wait for fsync
    await new Promise((resolve) => setTimeout(resolve, 1100))

    // Manually corrupt LMDB to have a higher offset (simulating crash)
    const key = `stream:/test`
    const meta = (server1.store as any).db.get(key)
    meta.currentOffset = `0000000000000000_0000000000001000` // Way ahead of actual file
    ;(server1.store as any).db.put(key, meta)

    await server1.stop()

    // Restart - should reconcile to file's true offset
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    const reconciledMeta = (server2.store as any).db.get(key)
    expect(reconciledMeta.currentOffset).toBe(
      `0000000000000000_0000000000000009`
    )

    // Should be able to append more
    await server2.store.append(`/test`, encode(`msg2`))
    const { messages } = server2.store.read(`/test`)
    expect(messages).toHaveLength(2)

    await server2.stop()
  })

  test(`should handle truncated message in file`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    // Create server and append multiple messages
    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/test`, { contentType: `text/plain` })
    await server1.store.append(`/test`, encode(`complete1`))
    await server1.store.append(`/test`, encode(`complete2`))

    // Wait for fsync to disk
    await new Promise((resolve) => setTimeout(resolve, 1100))

    // Get stream metadata before stopping server
    const streamMeta = (server1.store as any).db.get(`stream:/test`)

    await server1.stop()

    // Manually truncate file mid-message (simulating crash during write)
    const segmentPath = path.join(
      dataDir,
      `streams`,
      `${streamMeta.directoryName}.log`
    )
    const content = fs.readFileSync(segmentPath)
    // Truncate last 3 bytes (partial message)
    fs.writeFileSync(segmentPath, content.subarray(0, content.length - 3))

    // Restart - should recover to last complete message
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    const { messages } = server2.store.read(`/test`)
    // Should only have 1 complete message (complete1)
    // complete2 was truncated so should be discarded
    expect(messages).toHaveLength(1)
    expect(decode(messages[0]!.data)).toBe(`complete1`)

    await server2.stop()
  })

  test(`should remove stream from LMDB when file is missing`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    // Create server and stream
    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/test`, { contentType: `text/plain` })
    await server1.store.append(`/test`, encode(`data`))

    // Wait for fsync
    await new Promise((resolve) => setTimeout(resolve, 1100))

    const streamMeta = (server1.store as any).db.get(`stream:/test`)
    const segmentPath = path.join(
      dataDir,
      `streams`,
      `${streamMeta.directoryName}.log`
    )

    await server1.stop()

    // Delete the stream file (but leave LMDB entry)
    fs.rmSync(segmentPath)

    // Restart - should detect missing file and remove from LMDB
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    expect(server2.store.has(`/test`)).toBe(false)

    await server2.stop()
  })

  test(`should not accept frame with missing trailing newline`, async () => {
    // Verify that scanFileForTrueOffset rejects a frame where only the
    // trailing newline byte was lost (e.g. crash mid-write).
    await server.stop()

    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/test`, { contentType: `text/plain` })
    await server1.store.append(`/test`, encode(`msg1`))

    await new Promise((resolve) => setTimeout(resolve, 1100))

    const streamMeta = (server1.store as any).db.get(`stream:/test`)
    await server1.stop()

    // Truncate just the trailing newline of the only frame
    const segmentPath = path.join(
      dataDir,
      `streams`,
      `${streamMeta.directoryName}.log`
    )
    const content = fs.readFileSync(segmentPath)
    // Frame: [4-byte len][4 bytes "msg1"][\n] = 9 bytes. Remove last byte.
    fs.writeFileSync(segmentPath, content.subarray(0, content.length - 1))

    // Restart — recovery should treat the truncated frame as incomplete
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    const reconciledMeta = (server2.store as any).db.get(`stream:/test`)
    // The only frame is incomplete, so offset should be 0 (no complete frames)
    expect(reconciledMeta.currentOffset).toBe(
      `0000000000000000_0000000000000000`
    )

    // read() should return no messages
    const { messages } = server2.store.read(`/test`)
    expect(messages).toHaveLength(0)

    await server2.stop()
  })

  test(`should handle empty file gracefully`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/test`, { contentType: `text/plain` })
    // Don't append anything - file is empty

    await new Promise((resolve) => setTimeout(resolve, 100))
    await server1.stop()

    // Restart - should handle empty file
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    expect(server2.store.has(`/test`)).toBe(true)
    const { messages } = server2.store.read(`/test`)
    expect(messages).toHaveLength(0)

    await server2.stop()
  })

  test(`should persist data across restart`, async () => {
    // Stop global server to avoid LMDB conflicts
    await server.stop()

    const server1 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server1.start()

    server1.store.create(`/persist`, { contentType: `text/plain` })
    await server1.store.append(`/persist`, encode(`persisted message`))

    // Wait for fsync
    await new Promise((resolve) => setTimeout(resolve, 1100))
    await server1.stop()

    // Restart and verify data persisted
    const server2 = new DurableStreamTestServer({ dataDir, port: 0 })
    await server2.start()

    expect(server2.store.has(`/persist`)).toBe(true)
    const { messages } = server2.store.read(`/persist`)
    expect(messages).toHaveLength(1)
    expect(decode(messages[0]!.data)).toBe(`persisted message`)

    await server2.stop()
  })

  test(`should not commit a sub-offset fork when prefix fsync fails`, async () => {
    server.store.create(`/source`, { contentType: `text/plain` })
    await server.store.append(`/source`, encode(`hello`))

    const originalFsyncSync = fs.fsyncSync
    fs.fsyncSync = () => {
      throw new Error(`fsync failed intentionally`)
    }
    syncBuiltinESMExports()

    try {
      await expect(
        server.store.create(`/fork`, {
          contentType: `text/plain`,
          forkedFrom: `/source`,
          forkOffset: `0000000000000000_0000000000000000`,
          forkSubOffset: 3,
        })
      ).rejects.toThrow(`fsync failed intentionally`)
    } finally {
      fs.fsyncSync = originalFsyncSync
      syncBuiltinESMExports()
    }

    expect(server.store.has(`/fork`)).toBe(false)

    const sourceMeta = (server.store as any).db.get(`stream:/source`)
    expect(sourceMeta.refCount ?? 0).toBe(0)
  })
})

// ============================================================================
// Concurrent Append Tests
// ============================================================================

describe(`Fork graph consistency`, () => {
  test(`concurrent equivalent fork creates retain exactly one parent reference`, async () => {
    await server.store.create(`/parent`, { contentType: `text/plain` })
    const store = server.store as any
    const originalOpen = store.fileHandlePool.openWriteStream.bind(
      store.fileHandlePool
    )
    let arrivals = 0
    let release!: () => void
    const barrier = new Promise<void>((resolve) => (release = resolve))
    store.fileHandlePool.openWriteStream = async (file: string) => {
      const result = await originalOpen(file)
      if (++arrivals === 2) release()
      await Promise.race([
        barrier,
        new Promise((resolve) => setTimeout(resolve, 100)),
      ])
      return result
    }
    await Promise.all([
      store.create(`/child`, {
        contentType: `text/plain`,
        forkedFrom: `/parent`,
      }),
      server.store.create(`/child`, {
        contentType: `text/plain`,
        forkedFrom: `/parent`,
      }),
    ])
    expect((server.store as any).db.get(`stream:/parent`).refCount).toBe(1)
    expect(server.store.has(`/child`)).toBe(true)
  })

  test(`fork file-open failure rolls back child, file, and parent edge`, async () => {
    await server.store.create(`/parent`, { contentType: `text/plain` })
    const store = server.store as any
    const original = store.fileHandlePool.openWriteStream.bind(
      store.fileHandlePool
    )
    store.fileHandlePool.openWriteStream = () =>
      Promise.reject(new Error(`injected open failure`))
    await expect(
      store.create(`/child`, {
        contentType: `text/plain`,
        forkedFrom: `/parent`,
      })
    ).rejects.toThrow(`injected open failure`)
    store.fileHandlePool.openWriteStream = original
    expect(store.has(`/child`)).toBe(false)
    expect(store.db.get(`stream:/parent`).refCount ?? 0).toBe(0)
    expect(fs.readdirSync(path.join(dataDir, `streams`))).toHaveLength(1)
  })

  test(`initial append failure leaves no metadata or file and retry succeeds`, async () => {
    const store = server.store as any
    const original = store.append.bind(store)
    store.append = () =>
      Promise.reject(new Error(`injected initial append failure`))
    await expect(
      store.create(`/initial`, {
        contentType: `text/plain`,
        initialData: encode(`first`),
      })
    ).rejects.toThrow(`injected initial append failure`)
    store.append = original
    expect(store.has(`/initial`)).toBe(false)
    expect(fs.readdirSync(path.join(dataDir, `streams`))).toHaveLength(0)
    await expect(
      store.create(`/initial`, {
        contentType: `text/plain`,
        initialData: encode(`first`),
      })
    ).resolves.toBeDefined()
  })

  test(`restart repairs delete crash after child removal before parent decrement`, async () => {
    await server.store.create(`/parent`, { contentType: `text/plain` })
    await server.store.create(`/child`, {
      contentType: `text/plain`,
      forkedFrom: `/parent`,
    })
    const store = server.store as any
    store.db.removeSync(`stream:/child`)
    await server.stop()
    server = new DurableStreamTestServer({ dataDir, port: 0 })
    await server.start()
    expect((server.store as any).db.get(`stream:/parent`).refCount ?? 0).toBe(0)
  })

  test(`startup derives parent refcounts from surviving fork edges`, async () => {
    await server.store.create(`/parent`, { contentType: `text/plain` })
    await server.store.create(`/child`, {
      contentType: `text/plain`,
      forkedFrom: `/parent`,
    })
    const parent = (server.store as any).db.get(`stream:/parent`)
    ;(server.store as any).db.putSync(`stream:/parent`, {
      ...parent,
      refCount: 99,
    })
    await server.stop()
    server = new DurableStreamTestServer({ dataDir, port: 0 })
    await server.start()
    expect((server.store as any).db.get(`stream:/parent`).refCount).toBe(1)
  })

  test(`a read cannot splice data from a deleted stream generation`, async () => {
    await server.store.create(`/same`, { contentType: `text/plain` })
    await server.store.append(`/same`, encode(`old`))
    const oldOffset = server.store.get(`/same`)!.currentOffset
    server.store.delete(`/same`)
    await server.store.create(`/same`, { contentType: `text/plain` })
    await server.store.append(`/same`, encode(`new`))
    const result = server.store.read(`/same`, oldOffset)
    expect(
      result.messages.map((message) => decode(message.data))
    ).not.toContain(`old`)
  })
})

describe(`Failed write cleanup`, () => {
  test.each([`initial-create`, `delete`, `evicted-delete`, `close`] as const)(
    `cleans up an actual errored write stream during %s`,
    async (cleanup) => {
      const dir = path.join(dataDir, `failed-write`)
      const store = new FileBackedStreamStore({
        dataDir: dir,
        maxFileHandles: 1,
      })
      const streamsDir = path.join(dir, `streams`)
      const originalCreateWriteStream = fs.createWriteStream
      const error = Object.assign(new Error(`Injected write error`), {
        code: `EIO`,
      })
      let failedStream: fs.WriteStream | undefined
      let closed = false
      if (cleanup === `evicted-delete`) {
        await store.create(`/failed`, { contentType: `text/plain` })
        await store.create(`/other`, { contentType: `text/plain` })
      }
      // Use a real WriteStream and real open/close; fail the underlying
      // write callback so Node drives its ordinary error/destroy lifecycle.
      fs.createWriteStream = (filePath, options) => {
        failedStream = originalCreateWriteStream(filePath, {
          ...(typeof options === `string` ? { encoding: options } : options),
          fs: {
            open: fs.open,
            close: fs.close,
            write: (
              _fd: number,
              buffer: Buffer,
              _offset: number,
              _length: number,
              _position: number | null,
              callback: (
                err: NodeJS.ErrnoException | null,
                bytesWritten: number,
                buffer: Buffer
              ) => void
            ) => queueMicrotask(() => callback(error, 0, buffer)),
          },
        })
        return failedStream
      }
      syncBuiltinESMExports()

      try {
        try {
          if (cleanup === `initial-create`) {
            await expect(
              store.create(`/failed`, {
                contentType: `text/plain`,
                initialData: encode(`first`),
              })
            ).rejects.toBe(error)
          } else {
            if (cleanup !== `evicted-delete`) {
              await store.create(`/failed`, { contentType: `text/plain` })
            }
            const offset = store.getCurrentOffset(`/failed`)
            await expect(store.append(`/failed`, encode(`first`))).rejects.toBe(
              error
            )
            expect(store.getCurrentOffset(`/failed`)).toBe(offset)
          }
        } finally {
          fs.createWriteStream = originalCreateWriteStream
          syncBuiltinESMExports()
        }

        if (cleanup === `initial-create`) {
          expect(store.has(`/failed`)).toBe(false)
          expect(fs.readdirSync(streamsDir)).toHaveLength(0)
          expect(failedStream?.closed).toBe(true)
          await store.create(`/failed`, {
            contentType: `text/plain`,
            initialData: encode(`retry`),
          })
          expect(decode(store.read(`/failed`).messages[0]!.data)).toBe(`retry`)
        } else if (cleanup === `delete` || cleanup === `evicted-delete`) {
          store.delete(`/failed`)
          expect(store.has(`/failed`)).toBe(false)
          await expect
            .poll(() => fs.readdirSync(streamsDir))
            .toHaveLength(cleanup === `evicted-delete` ? 1 : 0)
          expect(failedStream?.closed).toBe(true)
        }

        await store.close()
        closed = true
        expect(failedStream?.closed).toBe(true)
        if (cleanup === `close`) {
          const reopened = new FileBackedStreamStore({ dataDir: dir })
          try {
            expect(reopened.has(`/failed`)).toBe(true)
            expect(reopened.read(`/failed`).messages).toHaveLength(0)
          } finally {
            await reopened.close()
          }
        }
      } finally {
        if (!closed) await store.close().catch(() => {})
      }
    }
  )
})

describe(`Concurrent appends`, () => {
  test(`persists concurrent HTTP appends to more streams than the file handle pool holds`, async () => {
    const paths = Array.from({ length: 150 }, (_, i) => `/pool/${i}`)
    const headers = { "content-type": `application/json` }
    for (const streamPath of paths) {
      const created = await fetch(server.url + streamPath, {
        method: `PUT`,
        headers,
      })
      expect(created.ok).toBe(true)
      await created.body?.cancel()
    }

    const responses = await Promise.all(
      paths.map((streamPath, i) =>
        fetch(server.url + streamPath, {
          method: `POST`,
          headers,
          body: JSON.stringify([{ n: i }]),
        })
      )
    )
    expect(responses.map((response) => response.status)).toEqual(
      paths.map(() => 204)
    )
    const offsets = responses.map((response) =>
      response.headers.get(`stream-next-offset`)
    )
    expect(offsets.every((offset) => offset !== null)).toBe(true)
    const check = async () => {
      for (const [i, streamPath] of paths.entries()) {
        const response = await fetch(server.url + streamPath + `?offset=-1`)
        expect(response.status).toBe(200)
        expect(await response.json()).toEqual([{ n: i }])
        expect(response.headers.get(`stream-next-offset`)).toBe(offsets[i])
      }
    }
    await check()

    // Read from the real persisted log and metadata after reopening.
    await server.stop()
    server = new DurableStreamTestServer({ dataDir, port: 0 })
    await server.start()
    await check()
  }, 30_000)

  test(`commits every concurrent append even with a single cached handle`, async () => {
    const store = new FileBackedStreamStore({
      dataDir: path.join(dataDir, `single-handle`),
      maxFileHandles: 1,
    })
    const paths = [`/first`, `/second`, `/third`, `/fourth`]
    try {
      for (const streamPath of paths) {
        await store.create(streamPath, { contentType: `text/plain` })
      }
      // No mocked I/O. All four appends start together, so some descriptors
      // necessarily leave the one-entry cache before their write completes.
      const results = await Promise.allSettled(
        paths.map((streamPath) => store.append(streamPath, encode(streamPath)))
      )
      expect(results.map((result) => result.status)).toEqual(
        paths.map(() => `fulfilled`)
      )
      for (const streamPath of paths) {
        const { messages } = store.read(streamPath)
        expect(messages.map((message) => decode(message.data))).toEqual([
          streamPath,
        ])
        expect(store.getCurrentOffset(streamPath)).toBe(messages[0]!.offset)
      }
    } finally {
      await store.close()
    }
  })

  test.each([
    { failSync: false, deletePending: false },
    { failSync: true, deletePending: false },
    { failSync: true, deletePending: true },
  ])(
    `does not close an evicted descriptor while its append is still syncing (sync failure: $failSync, delete pending: $deletePending)`,
    async ({ failSync, deletePending }) => {
      const store = new FileBackedStreamStore({
        dataDir: path.join(dataDir, `small-pool`),
        maxFileHandles: 1,
      })
      await store.create(`/first`, { contentType: `text/plain` })
      await store.create(`/second`, { contentType: `text/plain` })
      const initialOffset = store.getCurrentOffset(`/first`)

      // Delay the first sync to force eviction during that operation.
      // The success control ultimately uses the real sync syscall; the
      // failure control verifies a rejected sync releases the descriptor.
      const originalFdatasync = fs.fdatasync
      const originalUnlink = fs.promises.unlink
      let firstFile: string | undefined
      let unlinkStarted = false
      let releaseSync: (() => void) | undefined
      let entered!: (fd: number) => void
      const syncing = new Promise<number>((resolve) => {
        entered = resolve
      })
      const delayedFdatasync = (fd: number, callback: fs.NoParamCallback) => {
        if (releaseSync) {
          originalFdatasync(fd, callback)
          return
        }
        let released = false
        releaseSync = () => {
          if (released) return
          released = true
          if (failSync) {
            callback(
              Object.assign(new Error(`Injected sync failure`), { code: `EIO` })
            )
          } else {
            originalFdatasync(fd, callback)
          }
        }
        entered(fd)
      }
      // Preserve the original function's promisify metadata/type as well as
      // the callback interface when replacing this built-in for the test.
      fs.fdatasync = Object.assign(delayedFdatasync, originalFdatasync)
      syncBuiltinESMExports()

      const first = store.append(`/first`, encode(`one`))
      // Observe early failure while another assertion is running.
      void first.catch(() => {})
      let fd!: number
      let before!: fs.Stats
      try {
        fd = await syncing
        before = fs.fstatSync(fd)
        const second = await store.append(`/second`, encode(`two`))
        expect(second).not.toBeNull()

        // The open descriptor must still name the same file, not an fd
        // recycled by another append.
        const after = fs.fstatSync(fd)
        expect([after.dev, after.ino]).toEqual([before.dev, before.ino])
        if (deletePending) {
          const streamsDir = path.join(dataDir, `small-pool`, `streams`)
          firstFile = fs
            .readdirSync(streamsDir)
            .map((name) => path.join(streamsDir, name))
            .find((file) => {
              const stat = fs.statSync(file)
              return stat.dev === before.dev && stat.ino === before.ino
            })
          expect(firstFile).toBeDefined()
          fs.promises.unlink = (file) => {
            if (file === firstFile) unlinkStarted = true
            return originalUnlink(file)
          }
          store.delete(`/first`)
          await new Promise<void>((resolve) => setImmediate(resolve))
          // Deleting a stream whose only handle is retired must still wait
          // for its sync to settle before unlinking that generation.
          expect(unlinkStarted).toBe(false)
          expect(fs.existsSync(firstFile!)).toBe(true)
        }
        releaseSync!()
        if (failSync) {
          await expect(first).rejects.toThrow(`Injected sync failure`)
          if (deletePending) {
            expect(store.has(`/first`)).toBe(false)
            await expect.poll(() => fs.existsSync(firstFile!)).toBe(false)
            expect(unlinkStarted).toBe(true)
          } else {
            expect(store.getCurrentOffset(`/first`)).toBe(initialOffset)
          }
        } else {
          expect(await first).not.toBeNull()
          expect(decode(store.read(`/first`).messages[0]!.data)).toBe(`one`)
        }
        expect(decode(store.read(`/second`).messages[0]!.data)).toBe(`two`)
      } finally {
        releaseSync?.()
        await Promise.allSettled([first])
        fs.fdatasync = originalFdatasync
        fs.promises.unlink = originalUnlink
        syncBuiltinESMExports()
        await store.close()
      }
      // The evicted descriptor is not leaked, whether the sync succeeded or
      // failed. Allow another file to have reused its numeric descriptor.
      let afterClose: fs.Stats | undefined
      try {
        afterClose = fs.fstatSync(fd)
      } catch (err) {
        expect((err as NodeJS.ErrnoException).code).toBe(`EBADF`)
      }
      if (afterClose) {
        expect([afterClose.dev, afterClose.ino]).not.toEqual([
          before.dev,
          before.ino,
        ])
      }
    }
  )

  test(`currentOffset stays in sync with file under concurrent appends to the same stream`, async () => {
    // Regression test: without per-stream serialization in append(), two
    // concurrent appends can both read the same starting currentOffset,
    // both compute their newOffset, both write a frame to the file, but
    // only one's LMDB update wins — leaving currentOffset lagging the
    // file's actual byte position. The next append/read then sees an
    // offset that the LMDB-tracked tail doesn't acknowledge, which on the
    // server side surfaces as INVALID_OFFSET ack rejections.
    server.store.create(`/concurrent`, { contentType: `text/plain` })

    const N = 50
    const payload = encode(`x`.repeat(64))
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        server.store.append(`/concurrent`, payload)
      )
    )

    // Every append must have produced a message with a unique offset.
    const offsets = results
      .map((result: unknown) => {
        if (!result || typeof result !== `object` || !(`offset` in result)) {
          return null
        }
        return typeof result.offset === `string` ? result.offset : null
      })
      .filter((offset: string | null): offset is string => offset !== null)
    expect(offsets).toHaveLength(N)
    expect(new Set(offsets).size).toBe(N)

    // The file must contain N messages — read() walks the file directly.
    const { messages } = server.store.read(`/concurrent`)
    expect(messages).toHaveLength(N)

    // The LMDB-tracked currentOffset must equal the offset of the last
    // frame in the file. Otherwise the server's stream-next-offset header
    // (and getTailOffset) would lag the actual stream contents and reject
    // valid acks.
    const meta = (server.store as any).db.get(`stream:/concurrent`)
    const lastMessageOffset = messages[messages.length - 1]!.offset
    expect(meta.currentOffset).toBe(lastMessageOffset)
  })
})
