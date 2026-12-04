import { NextRequest, NextResponse } from 'next/server'
import { migrationDb } from '@/lib/migrationDb'
import { video } from '@/lib/mux'
import { syncProjectStatus } from '@/lib/project-status'
import { requireAuth, canAccessAsset, verifyCancelToken } from '@/lib/api-auth'
import { deleteB2Objects } from '@/lib/comment-attachments'
import {
  abortOriginalUpload, fromRowUploadId, isB2RowUploadId, originalKey, toCancelledUploadId,
} from '@/lib/asset-original'

// Cancels an in-flight upload: aborts the B2 multipart upload (or, for an
// upload started before originals moved to B2, tells Mux to stop accepting the
// file) and undoes the asset row /api/assets/upload created. Only valid until
// the file has finished uploading and Mux has its asset - after that it is
// transcoding and can no longer be cancelled.
export async function POST(req: NextRequest, { params }: { params: { id: string } }) {
  const auth = await requireAuth(req)
  if ('error' in auth) return auth.error
  const { user } = auth

  // Whether this upload filled a placeholder comes only from the token the
  // upload route signed - never from anything else in the request. Checked
  // before any lookup or write, so a bad token changes nothing.
  const { upload_id, cancel_token } = await req.json().catch(() => ({}))
  if (typeof upload_id !== 'string' || !upload_id) {
    return NextResponse.json({ error: 'upload_id required' }, { status: 400 })
  }
  const fulfilledPlaceholder = verifyCancelToken(cancel_token, params.id, upload_id)
  if (fulfilledPlaceholder === null) {
    return NextResponse.json({ error: 'Invalid cancel token' }, { status: 400 })
  }

  const assetResult = await migrationDb.query(
    `SELECT mux_upload_id FROM assets WHERE id = $1 AND deleted_at IS NULL`,
    [params.id]
  )
  const asset = assetResult.rows[0]
  if (!asset) return NextResponse.json({ error: 'Not found' }, { status: 404 })

  if (!(await canAccessAsset(user.id, params.id))) {
    return NextResponse.json({ error: 'Not authorized to cancel this upload' }, { status: 403 })
  }

  // The upload must be the one this row is currently waiting on, or one an
  // earlier cancel claimed but didn't finish cleaning up.
  const cancelledId = toCancelledUploadId(upload_id)
  if (asset.mux_upload_id !== upload_id && asset.mux_upload_id !== cancelledId) {
    return NextResponse.json({ error: 'Upload does not match this asset' }, { status: 409 })
  }

  // Cancel and complete can never both win: this one statement claims the row
  // only while no finished file is recorded, and complete records the original
  // only while the row still holds the unclaimed upload id. Nothing is removed
  // from B2 or Mux unless the claim succeeded.
  const claimResult = await migrationDb.query(
    `UPDATE assets SET mux_upload_id = $1
     WHERE id = $2 AND mux_upload_id IN ($1, $3)
       AND original_b2_key IS NULL AND mux_asset_id IS NULL AND deleted_at IS NULL
     RETURNING project_id, original_file_name`,
    [cancelledId, params.id, upload_id]
  )
  const claimed = claimResult.rows[0]
  if (!claimed) {
    // Tells the browser whether the video was kept, so it can say the cancel
    // came too late. A claim can also be lost to another cancel finishing first.
    const saved = await migrationDb.query(
      `SELECT 1 FROM assets
       WHERE id = $1 AND mux_upload_id = $2 AND deleted_at IS NULL
         AND (original_b2_key IS NOT NULL OR mux_asset_id IS NOT NULL)`,
      [params.id, upload_id]
    )
    return NextResponse.json(
      { error: 'Upload already finished and is being processed', file_saved: saved.rows.length > 0 },
      { status: 409 }
    )
  }

  if (isB2RowUploadId(upload_id)) {
    // Abort the multipart upload so no parts are left behind in B2. Best
    // effort, like the Mux cancel below: an already aborted upload must not
    // leave the row behind.
    const key = originalKey(claimed.project_id, params.id, claimed.original_file_name ?? '')
    await abortOriginalUpload(key, fromRowUploadId(upload_id))
    // The multipart upload may have completed in B2 without the row recording
    // it (a lost reply); remove that object too so it isn't orphaned. A no-op
    // when nothing is there.
    await deleteB2Objects([key])
  } else {
    // Best effort: an upload Mux has already completed or cancelled rejects the
    // call, which must not leave the row behind.
    try {
      await video.uploads.cancel(upload_id)
    } catch (err) {
      console.warn('Mux upload cancel failed:', err instanceof Error ? err.message : err)
    }
  }

  if (fulfilledPlaceholder) {
    // Back to a pending placeholder - the row and its brief stay untouched.
    await migrationDb.query(
      `UPDATE assets SET status = 'processing', pipeline_status = 'idea', mux_upload_id = NULL, size_bytes = 0,
           original_file_name = NULL, original_content_type = NULL, mux_ingest_failed_at = NULL
       WHERE id = $1 AND mux_upload_id = $2`,
      [params.id, cancelledId]
    )
  } else {
    await migrationDb.query(
      `UPDATE assets SET deleted_at = $1 WHERE id = $2 AND mux_upload_id = $3 AND deleted_at IS NULL`,
      [new Date().toISOString(), params.id, cancelledId]
    )
  }
  await syncProjectStatus(claimed.project_id)

  return NextResponse.json({ success: true })
}
