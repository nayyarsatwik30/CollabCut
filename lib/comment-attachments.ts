import { createHmac, timingSafeEqual } from 'crypto'
import { DeleteObjectCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3'
import { migrationDb } from '@/lib/migrationDb'
import { b2, B2_BUCKET } from '@/lib/b2'

// Reference files attached to review-screen comments ("use this clip
// instead"). They are stored as raw_files rows (so they count toward the
// same storage quota) and linked to a comment through comment_attachments
// (scripts/migrations/comment-raw-upload.sql). Logged-in members only.

export {
  ATTACHMENT_ACCEPT, MAX_ATTACHMENTS_PER_COMMENT, MAX_COMMENT_ATTACHMENT_BYTES, attachmentContentType, isInlineSafe,
} from '@/lib/comment-attachment-rules'

export const MAX_PENDING_PER_USER = 10
export const UPLOAD_TOKEN_TTL_MS = 60 * 60 * 1000
export const PENDING_MAX_AGE_HOURS = 24

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isMissingTable(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '42P01'
}

export const MIGRATION_MESSAGE = "Attachments aren't available right now."

export interface CommentAttachment {
  id: string
  file_name: string
  file_size_bytes: number | null
  content_type: string | null
  comment_id?: string | null
}

// ─── Signed upload token (initiate -> complete) ──────────────────────────────

export interface AttachmentTokenPayload {
  userId: string
  assetId: string
  projectId: string
  key: string
  safeName: string
  contentType: string
  declaredSize: number
  expiresAt: number
}

function sign(body: string): string {
  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) throw new Error('NEXTAUTH_SECRET is not configured')
  return createHmac('sha256', secret).update(`comment-attachment:${body}`).digest('base64url')
}

export function signAttachmentToken(payload: AttachmentTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${sign(body)}`
}

export function verifyAttachmentToken(token: unknown, userId: string, now = Date.now()): AttachmentTokenPayload | null {
  if (typeof token !== 'string' || token.length > 4096) return null
  const [body, signature, ...rest] = token.split('.')
  if (!body || !signature || rest.length > 0) return null
  const expected = Buffer.from(sign(body))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null
  try {
    const payload: AttachmentTokenPayload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    if (payload.userId !== userId || typeof payload.expiresAt !== 'number' || payload.expiresAt <= now) return null
    return payload
  } catch {
    return null
  }
}

// ─── Shared helpers ──────────────────────────────────────────────────────────

// The asset exists and neither it nor its project is in the trash.
export async function assetIsLive(assetId: string): Promise<{ projectId: string } | null> {
  const result = await migrationDb.query(
    `SELECT a.project_id FROM assets a JOIN projects p ON p.id = a.project_id
     WHERE a.id = $1 AND a.deleted_at IS NULL AND p.deleted_at IS NULL`,
    [assetId],
  )
  return result.rows[0] ? { projectId: result.rows[0].project_id } : null
}

// Deletes B2 objects best-effort - call only after the matching raw_files
// rows are gone from the database. Failures are logged, not fatal (same as
// /api/raw-upload/[id]).
export async function deleteB2Objects(keys: string[]): Promise<void> {
  await Promise.all(
    keys.map((key) =>
      b2.send(new DeleteObjectCommand({ Bucket: B2_BUCKET, Key: key })).catch((err) => {
        console.error('B2 delete failed', (err as Error).name)
      }),
    ),
  )
}

interface ObjectVersion {
  Key: string
  VersionId: string
  isDeleteMarker: boolean
}

// Every stored version and delete marker of every object whose key starts with
// `prefix`.
async function listB2Versions(prefix: string): Promise<ObjectVersion[]> {
  const versions: ObjectVersion[] = []
  let keyMarker: string | undefined
  let versionIdMarker: string | undefined
  do {
    const page = await b2.send(new ListObjectVersionsCommand({
      Bucket: B2_BUCKET, Prefix: prefix, KeyMarker: keyMarker, VersionIdMarker: versionIdMarker,
    }))
    const add = (entries: { Key?: string; VersionId?: string }[], isDeleteMarker: boolean) => {
      for (const { Key, VersionId } of entries) {
        if (Key && VersionId) versions.push({ Key, VersionId, isDeleteMarker })
      }
    }
    add(page.Versions ?? [], false)
    add(page.DeleteMarkers ?? [], true)
    keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined
    versionIdMarker = page.IsTruncated ? page.NextVersionIdMarker : undefined
  } while (keyMarker)
  return versions
}

// Permanently erases every version of each key, and of everything under
// `folder`. The bucket keeps versions, so a plain delete only hides a file -
// this is for permanent deletion only. Call it after the rows are gone; like
// deleteB2Objects it logs failures instead of throwing. A key that can't be
// fully erased is at least hidden if possible, and nothing retries it: the
// folder and the keys are logged so they can be removed by hand.
export async function eraseB2Objects(keys: string[], folder?: string): Promise<void> {
  // Keyed by version id, so a key that is also inside the folder is erased once.
  const doomed = new Map<string, ObjectVersion>()
  const unlisted: string[] = []
  let folderListed = true
  const collect = async (prefix: string, wanted: (key: string) => boolean): Promise<boolean> => {
    try {
      for (const version of await listB2Versions(prefix)) {
        if (wanted(version.Key)) doomed.set(version.VersionId, version)
      }
      return true
    } catch (err) {
      console.error('B2 version listing failed', (err as Error).name)
      return false
    }
  }

  for (const key of keys) {
    if (!(await collect(key, (found) => found === key))) {
      unlisted.push(key)
      await deleteB2Objects([key])
    }
  }
  if (folder) folderListed = await collect(folder, () => true)

  // Data first, delete markers last: removing the marker of a key that still has
  // data could make that file visible again.
  const unerased = new Set<string>()
  const ordered = Array.from(doomed.values()).sort((a, b) => Number(a.isDeleteMarker) - Number(b.isDeleteMarker))
  for (const { Key, VersionId, isDeleteMarker } of ordered) {
    if (isDeleteMarker && unerased.has(Key)) continue
    await b2.send(new DeleteObjectCommand({ Bucket: B2_BUCKET, Key, VersionId })).catch((err) => {
      console.error('B2 version delete failed', (err as Error).name)
      unerased.add(Key)
    })
  }
  await deleteB2Objects(Array.from(unerased))

  const left = Array.from(new Set([...unlisted, ...Array.from(unerased)]))
  if (left.length > 0 || !folderListed) {
    console.error('B2 erase incomplete, remove by hand', JSON.stringify({ folder, keys: left }))
  }
}

// Removes still-unposted attachments only (rows + B2 objects). Conditional on
// comment_id IS NULL, so a file that got linked to a comment in the meantime
// is left alone. The B2 key comes from the row actually deleted.
export async function purgePendingRawFiles(files: { id: string }[]): Promise<void> {
  if (files.length === 0) return
  const client = await migrationDb.connect()
  let keys: string[] = []
  try {
    await client.query('BEGIN')
    // Lock the still-pending link rows first. A concurrent comment post that
    // links one holds/needs the same row lock, so we either wait and then skip
    // the now-linked row (the condition is re-checked after the wait) or win
    // and the post sees it gone.
    const locked = await client.query(
      `SELECT raw_file_id FROM comment_attachments
       WHERE raw_file_id = ANY($1::uuid[]) AND comment_id IS NULL FOR UPDATE`,
      [files.map((f) => f.id)],
    )
    if (locked.rows.length > 0) {
      const deleted = await client.query(
        `DELETE FROM raw_files WHERE id = ANY($1::uuid[]) RETURNING b2_key`,
        [locked.rows.map((r) => r.raw_file_id)],
      )
      keys = deleted.rows.map((row) => row.b2_key)
    }
    await client.query('COMMIT')
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {})
    throw err
  } finally {
    client.release()
  }
  await deleteB2Objects(keys)
}

export function attachmentSelect(): string {
  return `SELECT ca.id, ca.comment_id, rf.file_name, rf.file_size_bytes, rf.content_type
          FROM comment_attachments ca JOIN raw_files rf ON rf.id = ca.raw_file_id`
}
