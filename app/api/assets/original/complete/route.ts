import { NextRequest, NextResponse } from 'next/server'
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListPartsCommand,
  type Part,
} from '@aws-sdk/client-s3'
import type { PoolClient } from 'pg'
import { canAccessAsset, projectMembership, requireAuth } from '@/lib/api-auth'
import { migrationDb } from '@/lib/migrationDb'
import { b2, B2_BUCKET } from '@/lib/b2'
import { MIN_PART_SIZE } from '@/lib/raw-upload-token'
import { UUID_RE } from '@/lib/comment-attachments'
import { FILE_SAVED_PREFIX } from '@/lib/original-upload-client'
import {
  authorizeOriginalUpload, ingestOriginal, retryIngest, toRowUploadId,
  type OriginalTokenPayload, type RetryResult,
} from '@/lib/asset-original'

const UNFINISHED = "The upload didn't finish properly. Please try again."

async function listAllParts(key: string, uploadId: string): Promise<Part[]> {
  const parts: Part[] = []
  let marker: string | undefined
  do {
    const page = await b2.send(new ListPartsCommand({ Bucket: B2_BUCKET, Key: key, UploadId: uploadId, PartNumberMarker: marker }))
    parts.push(...(page.Parts ?? []))
    marker = page.IsTruncated ? page.NextPartNumberMarker : undefined
  } while (marker)
  return parts.sort((a, b) => (a.PartNumber ?? 0) - (b.PartNumber ?? 0))
}

const RETRY_FAILURES: Record<Exclude<RetryResult, 'ingested'>, { status: number; error: string }> = {
  failed: { status: 502, error: 'Processing could not start. Please try again in a few minutes.' },
  not_failed: { status: 409, error: "This video doesn't need a retry." },
  cooling_down: { status: 429, error: 'Please wait a few minutes before trying again.' },
  limit_reached: { status: 429, error: "This video can't be retried again. Please upload it again." },
}

// Retry from the stored original, long after the upload token is gone: the
// signed-in caller must be an admin or an editor of this video, and still a
// member of its project.
async function retryProcessing(assetId: unknown, userId: string): Promise<NextResponse> {
  const notFound = NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (typeof assetId !== 'string' || !UUID_RE.test(assetId)) return notFound
  try {
    // The id is read back so it is spelled as the database spells it: Mux's
    // passthrough is matched against it as plain text.
    const result = await migrationDb.query(
      `SELECT id, project_id FROM assets WHERE id = $1 AND deleted_at IS NULL`,
      [assetId]
    )
    const asset = result.rows[0]
    if (!asset) return notFound

    const membership = await projectMembership(asset.project_id, userId)
    if (membership === 'missing') return notFound
    if (membership === 'not_member' || !(await canAccessAsset(userId, assetId))) {
      return NextResponse.json({ error: 'Not authorized to retry this video' }, { status: 403 })
    }

    const outcome = await retryIngest(asset.id)
    if (outcome === 'ingested') return NextResponse.json({ success: true })
    const { status, error } = RETRY_FAILURES[outcome]
    return NextResponse.json({ error }, { status })
  } catch (err) {
    console.error('asset original retry failed', (err as Error).name)
    return NextResponse.json({ error: 'Could not retry processing. Please try again.' }, { status: 502 })
  }
}

// With { uploadToken }: finishes the original's B2 upload, then has Mux ingest
// it. Safe to call any number of times: every step is skipped once its result
// is recorded, and only the caller that claims the row may create its Mux
// asset. With { assetId }: retries a failed ingest, without any upload.
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if ('error' in auth) return auth.error

  const body = await req.json().catch(() => null)
  if (body?.assetId !== undefined) return retryProcessing(body.assetId, auth.user.id)

  const gate = await authorizeOriginalUpload(body?.uploadToken, auth.user.id)
  if ('error' in gate) return gate.error
  const { payload } = gate

  const failure = await storeUnderLock(payload)
  if (failure) return failure

  // Mux ingests the original server-to-server. The B2 object stays put if this
  // fails.
  try {
    const result = await ingestOriginal(payload.assetId, payload.key)
    if (result === 'ingested') return NextResponse.json({ success: true })
    if (result === 'busy') {
      return NextResponse.json({ error: `${FILE_SAVED_PREFIX}, but processing has not started yet. Please check back in a few minutes.` }, { status: 409 })
    }
    // Not a status the upload client retries: retrying is now the review
    // screen's limited Retry button.
    return NextResponse.json({ error: `${FILE_SAVED_PREFIX}, but processing failed. No need to upload it again: open the video in a few minutes and press Retry processing.` }, { status: 422 })
  } catch (err) {
    console.error('asset original complete failed', (err as Error).name)
    return NextResponse.json({ error: 'Could not finish the upload. Please try again.' }, { status: 502 })
  }
}

// Serialized per asset with a session-level advisory lock (needs a direct,
// non-pooled connection; every query under the lock uses this one client).
// A concurrent call never touches B2 - it answers 409 and the client retries.
// Returns an error response, or null once the original is recorded.
async function storeUnderLock(payload: OriginalTokenPayload): Promise<NextResponse | null> {
  const lockName = `asset-original:${payload.assetId}`
  const lockClient = await migrationDb.connect()
  let locked = false
  let unlockFailed = false
  try {
    const lockResult = await lockClient.query(`SELECT pg_try_advisory_lock(hashtext($1)) AS ok`, [lockName])
    locked = lockResult.rows[0]?.ok === true
    if (!locked) {
      return NextResponse.json({ error: 'This upload is already being finalized - try again in a moment.' }, { status: 409 })
    }
    const rowResult = await lockClient.query(
      `SELECT original_b2_key FROM assets WHERE id = $1 AND deleted_at IS NULL`,
      [payload.assetId]
    )
    const row = rowResult.rows[0]
    if (!row) return NextResponse.json({ error: 'This upload is no longer active.' }, { status: 409 })
    if (row.original_b2_key) return null
    return await storeOriginal(lockClient, payload)
  } catch (err) {
    console.error('asset original complete failed', (err as Error).name)
    return NextResponse.json({ error: 'Could not finish the upload. Please try again.' }, { status: 502 })
  } finally {
    if (locked) {
      try {
        await lockClient.query(`SELECT pg_advisory_unlock(hashtext($1))`, [lockName])
      } catch {
        unlockFailed = true
      }
    }
    // A connection whose unlock failed is destroyed so the lock can't leak.
    lockClient.release(unlockFailed ? true : undefined)
  }
}

// Completes the multipart upload, verifies the stored object is exactly the
// size the client declared, and records its key. Returns an error response, or
// null once the original is safely recorded.
async function storeOriginal(db: PoolClient, payload: OriginalTokenPayload): Promise<NextResponse | null> {
  let parts: Part[] | null = null
  try {
    parts = await listAllParts(payload.key, payload.uploadId)
  } catch (err) {
    if ((err as { name?: string }).name !== 'NoSuchUpload') throw err
    // The multipart upload is gone: an earlier call already completed it (the
    // reply or the DB write was lost) or it was aborted. The size check on
    // the object below tells which.
  }

  if (parts) {
    const contiguous = parts.length === payload.totalParts && parts.every((p, i) => p.PartNumber === i + 1 && !!p.ETag)
    if (!contiguous) return NextResponse.json({ error: UNFINISHED }, { status: 400 })

    const total = parts.reduce((sum, p) => sum + (p.Size ?? 0), 0)
    const smallPart = parts.slice(0, -1).some((p) => (p.Size ?? 0) < MIN_PART_SIZE)
    if (smallPart || total !== payload.declaredSize) {
      await b2.send(new AbortMultipartUploadCommand({ Bucket: B2_BUCKET, Key: payload.key, UploadId: payload.uploadId })).catch(() => {})
      return NextResponse.json({ error: UNFINISHED }, { status: 400 })
    }

    await b2.send(
      new CompleteMultipartUploadCommand({
        Bucket: B2_BUCKET,
        Key: payload.key,
        UploadId: payload.uploadId,
        MultipartUpload: { Parts: parts.map((p) => ({ PartNumber: p.PartNumber, ETag: p.ETag })) },
      }),
    )
  }

  let head
  try {
    head = await b2.send(new HeadObjectCommand({ Bucket: B2_BUCKET, Key: payload.key }))
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
    if ((err as { name?: string }).name === 'NotFound' || status === 404) {
      return NextResponse.json({ error: UNFINISHED }, { status: 400 })
    }
    throw err
  }
  if (head.ContentLength !== payload.declaredSize) {
    await b2.send(new DeleteObjectCommand({ Bucket: B2_BUCKET, Key: payload.key, VersionId: head.VersionId })).catch(() => {})
    return NextResponse.json({ error: UNFINISHED }, { status: 400 })
  }

  // original_b2_key is only ever set from NULL, and only while the row still
  // holds this upload id: an existing original can never be overwritten, and a
  // row that a cancel claimed meanwhile gets nothing.
  const updated = await db.query(
    `UPDATE assets
     SET original_b2_key = $1, original_file_name = $2, original_content_type = $3
     WHERE id = $4 AND mux_upload_id = $5 AND original_b2_key IS NULL AND deleted_at IS NULL
     RETURNING id`,
    [payload.key, payload.fileName, payload.contentType, payload.assetId, toRowUploadId(payload.uploadId)]
  )
  if (!updated.rows[0]) {
    await b2.send(new DeleteObjectCommand({ Bucket: B2_BUCKET, Key: payload.key, VersionId: head.VersionId })).catch(() => {})
    return NextResponse.json({ error: 'This upload is no longer active.' }, { status: 409 })
  }
  return null
}
