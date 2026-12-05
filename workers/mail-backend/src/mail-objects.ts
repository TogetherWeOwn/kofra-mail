import { MAX_PARSED_PART_BYTES, MAX_RAW_BYTES, readExact } from './bytes.ts';
import { workspaceMailBucket } from './directory.ts';
import { kofra, type KofraConfig } from './kofra.ts';
import { ObjectInvalidError, ObjectMissingError } from './object-errors.ts';
import { parseObjectKey } from './object-key.ts';
import { type StaffInboxEnvironment } from './staff-inbox.ts';

type Environment = KofraConfig & StaffInboxEnvironment & { MAIL_STATE?: R2Bucket };

export function mailObjects(env: Environment, workspaceId: string): ReturnType<typeof kofra> {
  if (env.MAIL_STAFF_WORKSPACE_ID !== workspaceId) return kofra(env, workspaceId);
  if (!env.MAIL_STATE) throw new Error('Staff mail object store unavailable');
  const bucket = env.MAIL_STATE;
  const prefix = `mail-objects/${workspaceMailBucket(workspaceId)}/`;

  function generation(key: string) {
    const parsed = parseObjectKey(key);
    if (!parsed) throw new Error('Invalid mail generation key');
    return parsed;
  }

  async function putStream(key: string, bytes: ReadableStream<Uint8Array>, size: number, digest: string) {
    const parsed = generation(key);
    if (parsed.kind !== 'att' || parsed.digest !== digest || !Number.isSafeInteger(size) || size < 0 || size > MAX_PARSED_PART_BYTES) {
      throw new Error('Invalid staff mail attachment');
    }
    const stream = new FixedLengthStream(size);
    const controller = new AbortController();
    try {
      await Promise.all([
        bucket.put(prefix + key, stream.readable, { sha256: digest }),
        bytes.pipeTo(stream.writable, { signal: controller.signal }),
      ]);
    } finally { controller.abort(); }
  }

  return {
    async put(key, bytes) {
      await bucket.put(prefix + key, bytes, { sha256: generation(key).digest });
    },
    putStream,
    async putUpload() { throw new Error('Staff mailbox draft uploads are disabled'); },
    async get(key) {
      const { kind } = generation(key);
      const object = await bucket.get(prefix + key);
      if (!object) throw new ObjectMissingError('Staff mail object does not exist');
      const limit = kind === 'att' ? MAX_PARSED_PART_BYTES : MAX_RAW_BYTES;
      if (!Number.isSafeInteger(object.size) || object.size <= 0 || object.size > limit) {
        void object.body.cancel().catch(() => {});
        throw new ObjectInvalidError('Invalid staff mail object size');
      }
      return readExact(object.body, object.size, limit);
    },
    async deleteGeneration(key) {
      generation(key);
      await bucket.delete(prefix + key);
    },
  };
}
