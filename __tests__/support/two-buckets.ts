import {
  CopyObjectCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from "@aws-sdk/client-s3"

/*
 * The public and the private bucket in memory, behind the real storage client,
 * so a suite runs `lib/tigris.ts` as it is. `on` hears every call before it is
 * answered: throw there for a call that fails, wait there for one that hangs,
 * or change the buckets under it.
 */
process.env.TIGRIS_ENDPOINT ||= "https://storage.test"
process.env.TIGRIS_ACCESS_KEY ||= "test"
process.env.TIGRIS_SECRET_KEY ||= "test"

export const PUBLIC = process.env.TIGRIS_BUCKET || "blendn-media"
export const PRIVATE = process.env.TIGRIS_PRIVATE_BUCKET || `${PUBLIC}-private`
/** Fewer than any account's files here, so every listing has a second page. */
const PAGE = 2

export interface StoredFile {
  bytes: string
  type: string
  cache?: string
}
export interface StorageCall {
  op: "Head" | "Copy" | "Delete" | "List"
  bucket: string
  key: string
}

export interface TwoBuckets {
  /** Every call since the last `reset`, in order. */
  calls: StorageCall[]
  on: (call: StorageCall) => void | Promise<void>
  get(bucket: string, key: string): StoredFile | undefined
  put(bucket: string, key: string, file: StoredFile): void
  remove(bucket: string, key: string): void
  keys(bucket: string, prefix?: string): string[]
  reset(): void
}

/** A refusal as the client throws it; 404 unless said otherwise. */
export const refusal = (name: string, httpStatusCode = 404) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode } })

export function twoBuckets(): TwoBuckets {
  const buckets = new Map<string, Map<string, StoredFile>>()
  const at = (bucket = "") => {
    const found = buckets.get(bucket)
    if (!found) throw refusal("NoSuchBucket")
    return found
  }
  const store: TwoBuckets = {
    calls: [],
    on: () => undefined,
    get: (bucket: string, key: string) => at(bucket).get(key),
    put: (bucket: string, key: string, file: StoredFile) => void at(bucket).set(key, file),
    remove: (bucket: string, key: string) => void at(bucket).delete(key),
    keys: (bucket: string, prefix = "") => [...at(bucket).keys()].filter((k) => k.startsWith(prefix)).sort(),
    reset() {
      buckets.clear()
      buckets.set(PUBLIC, new Map()).set(PRIVATE, new Map())
      store.calls = []
      store.on = () => undefined
    },
  }
  store.reset()

  const hear = async (op: StorageCall["op"], bucket = "", key = "") => {
    const call = { op, bucket, key }
    store.calls.push(call)
    await store.on(call)
  }
  const answer = async (command: unknown) => {
    if (command instanceof HeadObjectCommand) {
      const { Bucket, Key = "" } = command.input
      await hear("Head", Bucket, Key)
      const file = at(Bucket).get(Key)
      if (!file) throw refusal("NotFound")
      return { ContentLength: Buffer.byteLength(file.bytes), ContentType: file.type, CacheControl: file.cache }
    }
    if (command instanceof CopyObjectCommand) {
      const { Bucket, Key = "", CopySource = "", MetadataDirective, ContentType = "binary/octet-stream", CacheControl } = command.input
      await hear("Copy", Bucket, Key)
      const slash = CopySource.indexOf("/")
      const file = at(CopySource.slice(0, slash)).get(decodeURIComponent(CopySource.slice(slash + 1)))
      if (!file) throw refusal("NoSuchKey")
      // As S3: a copy keeps the type and the cache header unless it is told to replace them.
      at(Bucket).set(Key, MetadataDirective === "REPLACE" ? { bytes: file.bytes, type: ContentType, cache: CacheControl } : { ...file })
      return {}
    }
    if (command instanceof DeleteObjectCommand) {
      const { Bucket, Key = "" } = command.input
      await hear("Delete", Bucket, Key)
      at(Bucket).delete(Key)
      return {}
    }
    if (command instanceof DeleteObjectsCommand) {
      const { Bucket, Delete } = command.input
      for (const { Key = "" } of Delete?.Objects ?? []) {
        await hear("Delete", Bucket, Key)
        at(Bucket).delete(Key)
      }
      return {}
    }
    if (command instanceof ListObjectsV2Command) {
      const { Bucket, Prefix = "", ContinuationToken = "" } = command.input
      await hear("List", Bucket, Prefix)
      at(Bucket)
      const rest = store.keys(Bucket ?? "", Prefix).filter((k) => k > ContinuationToken)
      const page = rest.slice(0, PAGE)
      return {
        Contents: page.map((Key) => ({ Key, LastModified: new Date() })),
        IsTruncated: rest.length > PAGE,
        NextContinuationToken: page.at(-1),
      }
    }
    throw new Error("two-buckets.ts does not answer this storage command")
  }
  jest.spyOn(S3Client.prototype, "send").mockImplementation(answer as never)
  return store
}
