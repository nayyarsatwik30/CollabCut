import { NextRequest, NextResponse } from 'next/server'
import { migrationDb } from '@/lib/migrationDb'
import { mux } from '@/lib/mux'
import { markMuxAssetReady, reconcileOriginalMuxAsset } from '@/lib/asset-original'
import { UUID_RE } from '@/lib/comment-attachments'

// The fields of a video.asset.* event this route reads.
interface MuxAssetEventData {
  id: string
  upload_id?: string
  passthrough?: string
  duration?: number
  playback_ids?: { id: string }[]
}

const ASSET_EVENTS = ['video.asset.created', 'video.asset.ready', 'video.asset.errored']

export async function POST(req: NextRequest) {
  // Signature is computed over the exact raw bytes Mux sent - req.json()
  // would re-serialize and break verification, so read it as text first.
  const rawBody = await req.text()

  let event
  try {
    event = await mux.webhooks.unwrap(rawBody, req.headers)
  } catch (err) {
    return NextResponse.json({ error: 'Invalid webhook signature' }, { status: 401 })
  }

  const { type, data } = event as unknown as { type: string; data: MuxAssetEventData }
  if (!ASSET_EVENTS.includes(type)) return NextResponse.json({ received: true })

  // An asset created from a B2 original carries our asset id as passthrough.
  // This records it on the row (the event can beat our own write), or deletes
  // it if the row already has a different one. A failure answers 500 so Mux
  // delivers the event again.
  if (data.passthrough && UUID_RE.test(data.passthrough)) {
    try {
      if (!(await reconcileOriginalMuxAsset(data.passthrough, data.id))) {
        return NextResponse.json({ received: true })
      }
    } catch (err) {
      console.error('mux webhook reconcile failed', (err as Error).name)
      return NextResponse.json({ error: 'Could not process the event' }, { status: 500 })
    }
  }

  if (type === 'video.asset.ready') {
    await markMuxAssetReady({
      muxAssetId: data.id,
      uploadId: data.upload_id ?? null,
      playbackId: data.playback_ids?.[0]?.id ?? null,
      durationSec: data.duration ?? null,
    })
  }

  if (type === 'video.asset.errored') {
    await migrationDb.query(
      `UPDATE assets SET status = 'processing', mux_ingest_failed_at = now()
       WHERE mux_asset_id = $1 OR mux_upload_id = $2`,
      [data.id, data.upload_id ?? null]
    )
  }

  return NextResponse.json({ received: true })
}
