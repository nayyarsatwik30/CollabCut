import { createHmac, timingSafeEqual } from 'crypto'
import { NextResponse } from 'next/server'
import { AbortMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { NotFoundError, RateLimitError } from '@mux/mux-node'
import { b2, B2_BUCKET } from '@/lib/b2'
import { migrationDb } from '@/lib/migrationDb'
import { projectMembership } from '@/lib/api-auth'
import { video } from '@/lib/mux'
import { PART_SIZE, TOKEN_TTL_MS } from '@/lib/raw-upload-token'

// A video's exact uploaded file is stored in B2 so Download can return it.
// The browser uploads it there in multipart chunks (once), then the server
// hands Mux a presigned download URL so Mux ingests it server-to-server.
// Between init and complete the server keeps no state beyond the asset row:
// everything it needs to trust is inside a signed token bound to the asset
// and the uploader.

export const ORIGINAL_PART_SIZE = PART_SIZE
// B2/S3 allow at most 10,000 parts per multipart upload.
export const MAX_ORIGINAL_PARTS = 10_000
export const MAX_PART_URLS_PER_REQUEST = 5
// A slow uplink can need days. Each request for a part URL renews the token for
// TOKEN_TTL_MS, so only an upload idle that long expires - but never past this
// much after it started.
const MAX_UPLOAD_AGE_MS = 7 * 24 * 60 * 60 * 1000

// The row's mux_upload_id doubles as the "this asset has a file / is mid-upload"
// marker across the app (placeholder detection, polling, the cancel token).
// Originals have no Mux direct upload, so it holds the B2 multipart upload id
// behind this prefix, which also tells the cancel route which backend to abort.
const B2_UPLOAD_ID_PREFIX = 'b2:'
export const toRowUploadId = (b2UploadId: string) => `${B2_UPLOAD_ID_PREFIX}${b2UploadId}`
export const fromRowUploadId = (rowUploadId: string) => rowUploadId.slice(B2_UPLOAD_ID_PREFIX.length)
export const isB2RowUploadId = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith(B2_UPLOAD_ID_PREFIX)
// What a row holds from the moment a cancel claims it until its cleanup is
// done: complete no longer recognises the upload, and the row still counts as
// taken, so no new upload can start while B2 is being cleared.
const CANCELLED_PREFIX = 'cancelled:'
export const toCancelledUploadId = (rowUploadId: string) => `${CANCELLED_PREFIX}${rowUploadId}`

// The B2 multipart upload a row's marker stands for, whether or not a cancel
// has claimed the row. Null for a row with any other kind of upload, or none.
export function pendingB2UploadId(marker: string | null): string | null {
  const rowUploadId = marker?.startsWith(CANCELLED_PREFIX) ? marker.slice(CANCELLED_PREFIX.length) : marker
  return isB2RowUploadId(rowUploadId) ? fromRowUploadId(rowUploadId) : null
}

// Everything ever stored for one asset's original sits under this folder.
export function originalFolder(projectId: string, assetId: string): string {
  return `originals/${projectId}/${assetId}/`
}

export function originalKey(projectId: string, assetId: string, fileName: string): string {
  return `${originalFolder(projectId, assetId)}${fileName}`
}

// A client-supplied file name as it appears in an object key and in the
// download name: no path separators or control characters, capped in length
// with the extension kept (a plain slice would cut it off a long name).
export function sanitizeOriginalFileName(name: unknown): string {
  const cleaned = String(name ?? '')
    .replace(/[\u0000-\u001f\u007f"]/g, '')
    .replace(/[\\/]/g, '_')
    .trim()
  const extension = cleaned.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? ''
  const base = cleaned.slice(0, cleaned.length - extension.length).slice(0, 120 - extension.length)
  return `${base}${extension}`.trim() || 'video'
}

// File extension of a stored original name, without the dot ('' if none).
export function originalExtension(fileName: string | null | undefined): string {
  return fileName?.match(/\.([A-Za-z0-9]{1,10})$/)?.[1].toLowerCase() ?? ''
}

export function normalizeVideoContentType(value: unknown): string {
  return typeof value === 'string' && /^video\/[A-Za-z0-9.+-]{1,60}$/.test(value) ? value : 'application/octet-stream'
}

export interface OriginalTokenPayload {
  userId: string
  assetId: string
  key: string
  uploadId: string
  fileName: string
  contentType: string
  declaredSize: number
  totalParts: number
  startedAt: number
  expiresAt: number
}

function sign(body: string): string {
  const secret = process.env.NEXTAUTH_SECRET
  if (!secret) throw new Error('NEXTAUTH_SECRET is not configured')
  // Domain-separated so a raw-footage upload token (same secret) can never be
  // accepted here, or the other way round.
  return createHmac('sha256', secret).update(`asset-original:${body}`).digest('base64url')
}

// Also renews: signing a verified payload again moves its expiry forward.
export function signOriginalToken(payload: Omit<OriginalTokenPayload, 'expiresAt'>): string {
  const expiresAt = Math.min(Date.now() + TOKEN_TTL_MS, payload.startedAt + MAX_UPLOAD_AGE_MS)
  const body = Buffer.from(JSON.stringify({ ...payload, expiresAt })).toString('base64url')
  return `${body}.${sign(body)}`
}

function verifyOriginalToken(token: unknown, userId: string): OriginalTokenPayload | null {
  if (typeof token !== 'string' || token.length > 4096) return null
  const [body, signature, ...rest] = token.split('.')
  if (!body || !signature || rest.length > 0) return null

  const expected = Buffer.from(sign(body))
  const actual = Buffer.from(signature)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null

  let payload: OriginalTokenPayload
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (payload.userId !== userId) return null
  if (typeof payload.expiresAt !== 'number' || payload.expiresAt <= Date.now()) return null
  return payload
}

// Shared gate for the part and complete routes: a genuine token issued to this
// caller, for an asset that still exists, is still waiting on exactly this B2
// upload, and whose project the caller still belongs to. Runs before any B2 or
// Mux call.
export async function authorizeOriginalUpload(
  token: unknown,
  userId: string,
): Promise<{ payload: OriginalTokenPayload } | { error: NextResponse }> {
  const payload = verifyOriginalToken(token, userId)
  if (!payload) {
    return { error: NextResponse.json({ error: 'Upload session is invalid or has expired. Please start the upload again.' }, { status: 401 }) }
  }

  const result = await migrationDb.query(
    `SELECT project_id, mux_upload_id FROM assets WHERE id = $1 AND deleted_at IS NULL`,
    [payload.assetId]
  )
  const asset = result.rows[0]
  if (!asset || asset.mux_upload_id !== toRowUploadId(payload.uploadId)) {
    return { error: NextResponse.json({ error: 'This upload is no longer active.' }, { status: 409 }) }
  }

  const membership = await projectMembership(asset.project_id, userId)
  if (membership === 'missing') return { error: NextResponse.json({ error: 'Project not found' }, { status: 404 }) }
  if (membership === 'not_member') return { error: NextResponse.json({ error: 'Not authorized to upload to this project' }, { status: 403 }) }

  return { payload }
}

export interface StartedOriginalUpload {
  key: string
  b2UploadId: string
  rowUploadId: string
  fileName: string
  contentType: string
  uploadToken: string
  partSize: number
  totalParts: number
}

// Starts the B2 multipart upload for an asset's original and signs the token
// the browser uses for the part/complete routes. Throws if B2 is unreachable.
export async function startOriginalUpload(args: {
  userId: string
  projectId: string
  assetId: string
  name: unknown
  contentType: unknown
  sizeBytes: number
}): Promise<StartedOriginalUpload> {
  const fileName = sanitizeOriginalFileName(args.name)
  const contentType = normalizeVideoContentType(args.contentType)
  const key = originalKey(args.projectId, args.assetId, fileName)
  const created = await b2.send(new CreateMultipartUploadCommand({ Bucket: B2_BUCKET, Key: key, ContentType: contentType }))
  if (!created.UploadId) throw new Error('No upload id returned')

  const totalParts = Math.ceil(args.sizeBytes / ORIGINAL_PART_SIZE)
  const uploadToken = signOriginalToken({
    userId: args.userId,
    assetId: args.assetId,
    key,
    uploadId: created.UploadId,
    fileName,
    contentType,
    declaredSize: args.sizeBytes,
    totalParts,
    startedAt: Date.now(),
  })
  return {
    key,
    b2UploadId: created.UploadId,
    rowUploadId: toRowUploadId(created.UploadId),
    fileName,
    contentType,
    uploadToken,
    partSize: ORIGINAL_PART_SIZE,
    totalParts,
  }
}

// Best effort: an upload that is already completed or aborted has nothing left to remove.
export async function abortOriginalUpload(key: string, b2UploadId: string): Promise<void> {
  await b2.send(new AbortMultipartUploadCommand({ Bucket: B2_BUCKET, Key: key, UploadId: b2UploadId })).catch((err) => {
    console.error('asset original abort failed', (err as Error).name)
  })
}

// ─── Mux ingest ──────────────────────────────────────────────────────────────
// The Mux plan allows only a few assets, so a row must never end up with two:
// one atomic claim decides who may create it, Mux is searched before every
// create, a create is never blindly re-sent, and the webhook deletes any extra.

const MUX_INGEST_URL_TTL_SECONDS = 2 * 60 * 60
const MUX_CREATE_ATTEMPTS = 3
// How long one ingest run holds a row, and so the wait between retries. Longer
// than a run normally lasts, and long enough for a create whose reply was lost
// to show up in Mux.
const INGEST_LEASE_MINUTES = 5
// Retries a person can ask for, per asset.
const MAX_INGEST_RETRIES = 5

// A stored original that is not playable and won't become so on its own: Mux
// or an ingest run reported a failure, or a run died before Mux had the asset.
const INGEST_FAILED_SQL = `(mux_playback_id IS NULL AND (
  mux_ingest_failed_at IS NOT NULL
  OR (original_b2_key IS NOT NULL AND mux_asset_id IS NULL
      AND COALESCE(mux_ingest_claimed_at, created_at) < now() - interval '${INGEST_LEASE_MINUTES} minutes')
))`
const MUX_REQUEST = { timeout: 30_000, maxRetries: 1 }
// No automatic re-send: a second POST could create a second asset.
const MUX_CREATE_REQUEST = { timeout: 60_000, maxRetries: 0 }

type MuxAsset = Awaited<ReturnType<typeof video.assets.retrieve>>

async function deleteMuxAsset(muxAssetId: string): Promise<void> {
  try {
    await video.assets.delete(muxAssetId, MUX_REQUEST)
  } catch (err) {
    if (!(err instanceof NotFoundError)) throw err
  }
}

// Mux can't filter its asset list by passthrough, so every asset is read and
// matched here (the account only holds a few).
async function findMuxAssets(assetId: string): Promise<MuxAsset[]> {
  const found: MuxAsset[] = []
  for await (const muxAsset of video.assets.list({ limit: 100 }, MUX_REQUEST)) {
    if (muxAsset.passthrough === assetId) found.push(muxAsset)
  }
  return found
}

// Records the row's Mux asset unless it already has one, in a single statement.
// Recording one on an empty row also makes the failure marker match it: set if
// Mux reports it errored, otherwise lifted (an asset an earlier run lost track
// of turned up). A row that has an asset keeps its marker. Returns the id the
// row holds afterwards, or null if there is no such row.
async function keepMuxAsset(assetId: string, muxAssetId: string, errored: boolean): Promise<string | null> {
  const result = await migrationDb.query(
    `UPDATE assets
     SET mux_asset_id = COALESCE(mux_asset_id, $1),
         mux_ingest_failed_at = CASE
           WHEN mux_asset_id IS NOT NULL THEN mux_ingest_failed_at
           WHEN $3::boolean THEN now()
         END
     WHERE id = $2 AND original_b2_key IS NOT NULL
     RETURNING mux_asset_id`,
    [muxAssetId, assetId, errored]
  )
  return result.rows[0]?.mux_asset_id ?? null
}

// Stores what Mux reports for a ready asset. A row only leaves "processing"
// once a playback id exists - otherwise the review page would show a player
// with no stream. `uploadId` matches assets uploaded straight to Mux, before
// originals moved to B2.
export async function markMuxAssetReady(ready: {
  muxAssetId: string
  uploadId: string | null
  playbackId: string | null
  durationSec: number | null
}): Promise<void> {
  const { muxAssetId, uploadId, playbackId, durationSec } = ready
  const updated = await migrationDb.query(
    `UPDATE assets
     SET mux_asset_id = $1,
         duration_sec = $2
         ${playbackId ? ", mux_playback_id = $4, status = 'in_review', mux_ingest_failed_at = NULL" : ''}
     WHERE mux_asset_id = $1 OR mux_upload_id = $3
     RETURNING id, project_id`,
    playbackId ? [muxAssetId, durationSec, uploadId, playbackId] : [muxAssetId, durationSec, uploadId]
  )
  const asset = updated.rows[0]

  // First asset in this project to ever finish processing becomes the
  // permanent project-card cover, never overwritten again (see
  // lib/project-covers.ts). The IS NULL guard makes this a no-op once a
  // project already has a pin, safely even under concurrent webhooks.
  if (playbackId && asset) {
    await migrationDb.query(
      `UPDATE projects
       SET cover_asset_id = $1, cover_playback_id = $2
       WHERE id = $3 AND cover_asset_id IS NULL`,
      [asset.id, playbackId, asset.project_id]
    )
  }
}

// Returns the id the row holds afterwards, as keepMuxAsset does.
async function adoptMuxAsset(assetId: string, muxAsset: MuxAsset): Promise<string | null> {
  const held = await keepMuxAsset(assetId, muxAsset.id, muxAsset.status === 'errored')
  // Another asset already recorded, or the row was permanently deleted while
  // Mux was working: this one must not stay behind.
  if (held !== muxAsset.id) {
    await deleteMuxAsset(muxAsset.id)
    return held
  }
  // An asset found by searching may have become ready before it was recorded.
  const playbackId = muxAsset.playback_ids?.[0]?.id
  if (muxAsset.status === 'ready' && playbackId) {
    await markMuxAssetReady({ muxAssetId: muxAsset.id, uploadId: null, playbackId, durationSec: muxAsset.duration ?? null })
  }
  return held
}

// Gives Mux a presigned B2 URL to pull the original from. Settings are
// identical to the old direct-upload path; passthrough carries our asset id,
// which is how an asset is found again and how the webhook matches the row.
// The caller must hold the row's claim.
async function createMuxAssetOnce(assetId: string, key: string): Promise<void> {
  const url = await getSignedUrl(b2, new GetObjectCommand({ Bucket: B2_BUCKET, Key: key }), {
    expiresIn: MUX_INGEST_URL_TTL_SECONDS,
  })
  for (let attempt = 1; ; attempt++) {
    // Look first: an earlier create whose reply was lost may have succeeded.
    const existing = await findMuxAssets(assetId)
    const errored = existing.filter((muxAsset) => muxAsset.status === 'errored').map((muxAsset) => muxAsset.id)
    for (const id of errored) await deleteMuxAsset(id)
    // A late event may have recorded one of those. Only these ids are cleared,
    // so a failure recorded about any other asset since the search stays.
    await migrationDb.query(
      `UPDATE assets SET mux_asset_id = NULL, mux_ingest_failed_at = NULL
       WHERE id = $1 AND mux_asset_id = ANY($2) AND mux_playback_id IS NULL`,
      [assetId, errored]
    )
    const [usable, ...extras] = existing.filter((muxAsset) => muxAsset.status !== 'errored')
    if (usable) {
      // An event can have recorded one of the extras first: that one is spared.
      const held = await adoptMuxAsset(assetId, usable)
      for (const extra of extras) {
        if (extra.id !== held) await deleteMuxAsset(extra.id)
      }
      return
    }

    try {
      const created = await video.assets.create(
        {
          inputs: [{ url }],
          playback_policy: ['public'],
          mp4_support: 'capped-1080p',
          video_quality: 'plus',
          passthrough: assetId,
        },
        MUX_CREATE_REQUEST,
      )
      await adoptMuxAsset(assetId, created)
      return
    } catch (err) {
      // Only a rate limit proves nothing was created. After any other failure
      // the request may have reached Mux, so there is no second create in this
      // run - the next one starts after the lease and looks first.
      if (!(err instanceof RateLimitError) || attempt >= MUX_CREATE_ATTEMPTS) throw err
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt))
    }
  }
}

export type IngestResult = 'ingested' | 'busy' | 'failed'
export type RetryResult = 'ingested' | 'failed' | 'not_failed' | 'cooling_down' | 'limit_reached'

async function runClaimedIngest(assetId: string, key: string): Promise<'ingested' | 'failed'> {
  try {
    await createMuxAssetOnce(assetId, key)
    return 'ingested'
  } catch (err) {
    console.error('asset original mux ingest failed', (err as Error).name)
    // If this write fails too, the lapsed claim marks the row as failed.
    await migrationDb
      .query(`UPDATE assets SET mux_ingest_failed_at = now() WHERE id = $1 AND mux_asset_id IS NULL`, [assetId])
      .catch((dbErr) => console.error('asset original failure not recorded', (dbErr as Error).name))
    return 'failed'
  }
}

// The first ingest, right after the upload, at most one caller at a time. A row
// that has failed is left for retryIngest, which is limited.
export async function ingestOriginal(assetId: string, key: string): Promise<IngestResult> {
  const claim = await migrationDb.query(
    `UPDATE assets SET mux_ingest_claimed_at = now()
     WHERE id = $1 AND deleted_at IS NULL AND original_b2_key IS NOT NULL AND mux_asset_id IS NULL
       AND mux_ingest_failed_at IS NULL
       AND (mux_ingest_claimed_at IS NULL OR mux_ingest_claimed_at < now() - make_interval(mins => $2))
     RETURNING id`,
    [assetId, INGEST_LEASE_MINUTES]
  )
  if (claim.rows[0]) return runClaimedIngest(assetId, key)

  const result = await migrationDb.query(
    `SELECT mux_asset_id, mux_ingest_failed_at FROM assets WHERE id = $1`,
    [assetId]
  )
  const row = result.rows[0]
  if (row?.mux_ingest_failed_at) return 'failed'
  return row?.mux_asset_id ? 'ingested' : 'busy'
}

// Ingests a failed asset's stored original again, on a person's request. The
// caller must already be authorized for the asset. One statement checks the
// failure, the retry limit and the cooldown and takes the claim, so repeated
// clicks can't start more than one run. It also takes the failed Mux asset off
// the row, so its replacement can be recorded as soon as Mux reports it.
export async function retryIngest(assetId: string): Promise<RetryResult> {
  const claim = await migrationDb.query(
    `UPDATE assets
     SET mux_ingest_claimed_at = now(), mux_ingest_retries = mux_ingest_retries + 1,
         mux_asset_id = NULL, mux_ingest_failed_at = NULL
     WHERE id = $1 AND deleted_at IS NULL AND original_b2_key IS NOT NULL AND ${INGEST_FAILED_SQL}
       AND mux_ingest_retries < $2
       AND (mux_ingest_claimed_at IS NULL OR mux_ingest_claimed_at < now() - make_interval(mins => $3))
     RETURNING original_b2_key`,
    [assetId, MAX_INGEST_RETRIES, INGEST_LEASE_MINUTES]
  )
  if (claim.rows[0]) return runClaimedIngest(assetId, claim.rows[0].original_b2_key)

  const status = await ingestStatus(assetId)
  if (!status.processing_failed) return 'not_failed'
  return status.can_retry ? 'cooling_down' : 'limit_reached'
}

// What the review screen shows for a video that isn't playable yet.
export async function ingestStatus(assetId: string): Promise<{ processing_failed: boolean; can_retry: boolean }> {
  const result = await migrationDb.query(
    `SELECT ${INGEST_FAILED_SQL} AS processing_failed,
            (original_b2_key IS NOT NULL AND mux_ingest_retries < $2) AS can_retry
     FROM assets WHERE id = $1`,
    [assetId, MAX_INGEST_RETRIES]
  )
  return result.rows[0] ?? { processing_failed: false, can_retry: false }
}

// For webhook events about an asset created from an original. Returns false when
// the event must be ignored: its Mux asset is a duplicate (deleted here) or no
// longer exists. Throws if Mux or the database fails, so Mux redelivers.
export async function reconcileOriginalMuxAsset(assetId: string, muxAssetId: string): Promise<boolean> {
  const result = await migrationDb.query(
    `SELECT mux_asset_id FROM assets WHERE id = $1 AND original_b2_key IS NOT NULL`,
    [assetId]
  )
  const row = result.rows[0]
  // No such row: leave the Mux asset alone, it may belong to another database.
  if (!row || row.mux_asset_id === muxAssetId) return true

  let errored = false
  if (!row.mux_asset_id) {
    // A late event can describe an asset that has since been deleted;
    // recording that one would shut out the real asset.
    try {
      errored = (await video.assets.retrieve(muxAssetId, MUX_REQUEST)).status === 'errored'
    } catch (err) {
      if (err instanceof NotFoundError) return false
      throw err
    }
  }

  const kept = await keepMuxAsset(assetId, muxAssetId, errored)
  if (kept === null || kept === muxAssetId) return true
  await deleteMuxAsset(muxAssetId)
  return false
}
