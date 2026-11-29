'use client'

import { useState, useEffect, useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { ChevronLeft, ChevronDown, Check, Pencil, Square, Circle, Minus, Trash2, Clock, X, FileText, ExternalLink, StickyNote, Link2 } from '@/components/ui/icons'
import { ApproveIcon, CommentIcon, ReviewLinkIcon, UploadIcon, VersionsIcon } from '@/components/ui/icons'
import { TopBar } from '@/components/layout/TopBar'
import { VideoPlayer, VideoPlayerHandle } from '@/components/review/VideoPlayer'
import { CommentPanel } from '@/components/review/CommentPanel'
import { ShareModal } from '@/components/review/ShareModal'
import {
  CANCEL_TOO_LATE_IN_PROJECT_MESSAGE, CANCEL_TOO_LATE_MESSAGE, UploadModal,
} from '@/components/project/UploadModal'
import { StatusBadge, Avatar } from '@/components/ui/Badge'
import { PriorityBadge } from '@/components/PriorityBadge'
import { PriorityMenu } from '@/components/PriorityMenu'
import { Toast, useToast } from '@/components/ui/Toast'
import { useSessionGuard } from '@/lib/useSessionGuard'
import { usePolling, sameData } from '@/lib/usePolling'
import { fetchAssetDownloadUrl } from '@/lib/download-client'
import type { CommentStatus, AnnotationTool } from '@/lib/types'
import { Orb } from '@/components/ui/Orb'
import { Button, ButtonIcon } from '@/components/ui/Button'
import { IconButton } from '@/components/ui/IconButton'

type SideTab = 'notes' | 'brief'

interface Asset {
  id: string
  name: string
  version: number
  status: string
  mux_playback_id: string | null
  mux_upload_id: string | null
  // Sent only while the video has a file but no stream yet.
  processing_failed?: boolean
  can_retry?: boolean
  project_id: string
  project_name?: string | null
  is_complete?: boolean
  cut_type: 'custom' | 'board'
  raw_file_url?: string | null
  notes?: string | null
  reference?: string | null
  deadline?: string | null
  priority: number
  project_brief?: {
    notes: string | null
    reference: string | null
    deadline: string | null
    drive_link: string | null
  }
}

interface VersionEntry {
  id: string
  version: number
  name: string
  status: string
  created_at: string
  size_bytes: number
  mux_playback_id?: string | null
  mux_upload_id?: string | null
}

interface Comment {
  id: string
  asset_id: string
  time_sec: number
  author_id: string | null
  author_name: string
  status: CommentStatus
  text: string
  resolved: boolean
  created_at: string
  replies: any[]
  attachments?: { id: string; file_name: string; file_size_bytes: number | null; content_type: string | null }[]
}

// Annotate row is hidden: no tool draws anything yet (drawTool only drives button highlight).
// Flip to true to restore it; SHOW_DRAW_TOOL separately controls the Draw button.
const SHOW_ANNOTATE_TOOLBAR = false
const SHOW_DRAW_TOOL = false

// Longer than the server's own Mux calls can normally take.
const RETRY_PROCESSING_TIMEOUT_MS = 3 * 60_000

export default function ReviewPage({ params }: { params: { id: string } }) {
  const router = useRouter()
  const { session, ready } = useSessionGuard()

  const [asset, setAsset] = useState<Asset | null>(null)
  const [loading, setLoading] = useState(true)
  const [token, setToken] = useState<string | null>(null)
  const [userName, setUserName] = useState('You')
  const [role, setRole] = useState<'admin' | 'editor' | null>(null)

  const [currentTime, setCurrentTime] = useState(0)
  const [duration, setDuration] = useState(0)
  const [comments, setComments] = useState<Comment[]>([])
  const videoPlayerRef = useRef<VideoPlayerHandle>(null)

  const [versions, setVersions] = useState<VersionEntry[]>([])
  const [showVersions, setShowVersions] = useState(false)

  const [sideTab, setSideTab] = useState<SideTab>('notes')
  const [shareOpen, setShareOpen] = useState(false)
  const [togglingComplete, setTogglingComplete] = useState(false)
  const [retryingProcessing, setRetryingProcessing] = useState(false)
  const [drawTool, setDrawTool] = useState<AnnotationTool>(null)
  const [hasAnnotations, setHasAnnotations] = useState(false)

  const [showUploadModal, setShowUploadModal] = useState(false)
  const [showFulfillModal, setShowFulfillModal] = useState(false)
  const [showCompareModal, setShowCompareModal] = useState(false)
  const [compareV1Id, setCompareV1Id] = useState<string>('')
  const [compareV2Id, setCompareV2Id] = useState<string>('')

  const { toast, showToast, dismissToast } = useToast()

  useEffect(() => {
    if (ready && session) loadData()
  }, [ready, session, params.id])

  const loadData = async () => {
    if (!session) return
    setToken(session.access_token)
    setUserName(session.user.user_metadata?.name ?? session.user.email ?? 'You')

    // Same workspace_members role lookup used on the dashboard/board admin-only
    // gates - Approve Cut is an admin-only action, not an editor one.
    const roleRes = await fetch('/api/me/role')
    const roles: string[] = roleRes.ok ? (await roleRes.json()).roles ?? [] : []
    setRole(roles.includes('admin') ? 'admin' : roles.includes('editor') ? 'editor' : null)

    const assetRes = await fetch(`/api/assets/${params.id}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
    if (assetRes.ok) {
      const { asset: assetData } = await assetRes.json()
      setAsset(assetData)
    }

    const versionsRes = await fetch(`/api/assets/${params.id}/versions`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
    if (versionsRes.ok) {
      const { versions: v } = await versionsRes.json()
      setVersions(v)
    }

    const commentsRes = await fetch(`/api/comments?asset_id=${params.id}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
    if (commentsRes.ok) {
      const data = await commentsRes.json()
      setComments(data.comments ?? [])
    }

    setLoading(false)
  }

  // Mux can take a little while after upload before a playback ID exists,
  // even once the asset record itself isn't "processing" any more — poll
  // until the stream is actually ready instead of leaving the player stuck
  // with no source.
  useEffect(() => {
    if (!asset) return
    if (!asset.mux_upload_id) return // no file yet - nothing to poll for until it's fulfilled
    const awaitingStream = asset.status === 'processing' || !asset.mux_playback_id
    if (!awaitingStream) return

    const interval = setInterval(async () => {
      const res = await fetch(`/api/assets/${asset.id}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      })
      if (res.ok) {
        const { asset: fresh } = await res.json()
        setAsset(fresh)
      }
    }, 4000)

    return () => clearInterval(interval)
  }, [asset?.id, asset?.mux_upload_id, asset?.status, asset?.mux_playback_id])

  // Keep the notes panel in step with collaborators without a manual
  // refresh. Only replaces state when the payload actually differs, so an
  // idle cycle causes no re-render at all.
  const assetIdRef = useRef<string | null>(null)
  assetIdRef.current = asset?.id ?? null
  usePolling(async () => {
    const assetId = assetIdRef.current
    if (!assetId) return
    const res = await fetch(`/api/comments?asset_id=${assetId}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
    if (!res.ok || assetIdRef.current !== assetId) return // switched versions mid-flight
    const data = await res.json()
    const next: Comment[] = data.comments ?? []
    setComments((prev) => (sameData(prev, next) ? prev : next))
  }, 6000, !loading && !!asset)

  // A cancel that arrived after the file was saved: say so and show the video.
  // This runs whenever the server answers, with `asset` still the version the
  // cancel was pressed on, so nothing is applied once another one is open.
  const handleCancelTooLate = async () => {
    showToast(CANCEL_TOO_LATE_MESSAGE, 'error')
    const assetId = asset?.id
    if (!assetId) return
    const headers = token ? { Authorization: `Bearer ${token}` } : undefined
    try {
      const [assetRes, versionsRes] = await Promise.all([
        fetch(`/api/assets/${assetId}`, { headers }),
        fetch(`/api/assets/${assetId}/versions`, { headers }),
      ])
      const fresh: { asset?: Asset } = assetRes.ok ? await assetRes.json() : {}
      const lineage: { versions?: VersionEntry[] } = versionsRes.ok ? await versionsRes.json() : {}
      if (assetIdRef.current !== assetId) return // switched versions meanwhile
      if (fresh.asset) setAsset(fresh.asset)
      if (lineage.versions) setVersions(lineage.versions)
    } catch {
      // Only a refresh: the message is already shown and a reload catches up.
    }
  }

  const handleSwitchVersion = async (targetId: string) => {
    setShowVersions(false)
    if (!asset || targetId === asset.id) return

    setLoading(true)
    router.replace(`/review/${targetId}`, { scroll: false })

    const [assetRes, versionsRes, commentsRes] = await Promise.all([
      fetch(`/api/assets/${targetId}`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined }),
      fetch(`/api/assets/${targetId}/versions`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined }),
      fetch(`/api/comments?asset_id=${targetId}`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined }),
    ])

    if (assetRes.ok) {
      const { asset: newAsset } = await assetRes.json()
      setAsset(newAsset)
    }

    if (versionsRes.ok) {
      const { versions: v } = await versionsRes.json()
      setVersions(v)
    }

    if (commentsRes.ok) {
      const data = await commentsRes.json()
      setComments(data.comments ?? [])
    }

    setCurrentTime(0)
    setLoading(false)
  }

  const handleDeleteVersion = async (v: VersionEntry) => {
    if (!asset || !confirm(`Delete v${v.version}? It will be moved to the Recycle Bin.`)) return

    const res = await fetch(`/api/assets/${v.id}/delete?scope=version`, {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    })
    if (!res.ok) {
      const data = await res.json().catch(() => null)
      showToast(data?.error ?? `Failed to delete v${v.version}`, 'error')
      return
    }

    const remaining = versions.filter((x) => x.id !== v.id)
    if (v.id === asset.id && remaining.length > 0) {
      // Viewing the deleted version - fall back to the newest one left.
      await handleSwitchVersion(remaining[0].id)
    } else {
      setVersions(remaining)
    }
    showToast(`v${v.version} moved to the Recycle Bin`)
  }

  const handleOpenCompare = () => {
    if (versions.length >= 2) {
      setCompareV1Id(versions[0].id)
      setCompareV2Id(versions[1].id)
    } else if (versions.length === 1) {
      setCompareV1Id(versions[0].id)
      setCompareV2Id(versions[0].id)
    }
    setShowCompareModal(true)
  }

  const handleAddComment = useCallback(async (text: string, status: CommentStatus, attachmentIds: string[] = []) => {
    if (!asset) return false
    const res = await fetch('/api/comments', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        asset_id: asset.id,
        time_sec: currentTime,
        text,
        status,
        author_name: userName,
        ...(attachmentIds.length > 0 ? { attachment_ids: attachmentIds } : {}),
      }),
    })
    if (res.ok) {
      const data = await res.json()
      // A poll can land between the insert and this response - don't add it twice.
      setComments((prev) =>
        prev.some((c) => c.id === data.comment.id)
          ? prev
          : [...prev, { ...data.comment, replies: [], attachments: data.comment.attachments ?? [] }].sort((a, b) => a.time_sec - b.time_sec)
      )
      showToast('Note added', 'success')
      return true
    }
    if (attachmentIds.length > 0) {
      const err = await res.json().catch(() => null)
      showToast(err?.error ?? 'Failed to add note', 'error')
    }
    return false
  }, [currentTime, asset, token, userName, showToast])

  const handleResolve = useCallback(async (id: string) => {
    const target = comments.find((c) => c.id === id)
    if (!target) return
    const newResolved = !target.resolved
    const res = await fetch(`/api/comments/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ resolved: newResolved, status: newResolved ? 'resolved' : 'open' }),
    })
    if (res.ok) {
      setComments((prev) =>
        prev.map((c) => (c.id === id ? { ...c, resolved: newResolved, status: newResolved ? 'resolved' : 'open' } : c))
      )
    }
  }, [comments, token])

  const handleDelete = useCallback(async (id: string) => {
    const res = await fetch(`/api/comments/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    })
    if (res.ok) {
      setComments((prev) => prev.filter((c) => c.id !== id))
      showToast('Note deleted')
    }
  }, [showToast, token])

  const handleReply = useCallback(async (commentId: string, text: string) => {
    const res = await fetch(`/api/comments/${commentId}/replies`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ text, author_name: userName }),
    })
    if (res.ok) {
      const data = await res.json()
      setComments((prev) =>
        prev.map((c) =>
          c.id === commentId && !(c.replies ?? []).some((r) => r.id === data.reply.id)
            ? { ...c, replies: [...(c.replies ?? []), data.reply] }
            : c
        )
      )
    }
  }, [userName, token])

  const handleToggleComplete = async () => {
    if (!asset || togglingComplete) return
    const newComplete = !asset.is_complete
    setTogglingComplete(true)
    setAsset({ ...asset, is_complete: newComplete })

    try {
      const res = await fetch(`/api/assets/${asset.id}/complete`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ complete: newComplete }),
      })
      if (!res.ok) {
        setAsset((prev) => (prev ? { ...prev, is_complete: !newComplete } : prev))
        showToast('Failed to update completion status', 'info')
      } else {
        showToast(newComplete ? '✓ Cut approved!' : 'Approval removed', newComplete ? 'success' : 'info')
      }
    } catch (err) {
      setAsset((prev) => (prev ? { ...prev, is_complete: !newComplete } : prev))
      showToast('Failed to update completion status', 'info')
    }
    setTogglingComplete(false)
  }

  const handlePriorityChange = async (priority: number) => {
    if (!asset || asset.priority === priority) return
    const previousPriority = asset.priority
    setAsset({ ...asset, priority })

    try {
      const res = await fetch(`/api/assets/${asset.id}/priority`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ priority }),
      })
      if (!res.ok) {
        setAsset((prev) => (prev ? { ...prev, priority: previousPriority } : prev))
        showToast('Failed to update priority', 'info')
      }
    } catch (err) {
      setAsset((prev) => (prev ? { ...prev, priority: previousPriority } : prev))
      showToast('Failed to update priority', 'info')
    }
  }

  // Has Mux ingest the saved original again. The server limits how often.
  const handleRetryProcessing = async () => {
    if (!asset || retryingProcessing) return
    const assetId = asset.id
    setRetryingProcessing(true)
    try {
      const res = await fetch('/api/assets/original/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ assetId }),
        signal: AbortSignal.timeout(RETRY_PROCESSING_TIMEOUT_MS),
      })
      if (res.ok) {
        setAsset((prev) => (prev?.id === assetId ? { ...prev, processing_failed: false } : prev))
      } else {
        const data: { error?: string } = await res.json().catch(() => ({}))
        showToast(data.error ?? 'Could not retry processing', 'error')
      }
    } catch {
      showToast('Could not retry processing. Check your connection.', 'error')
    }
    setRetryingProcessing(false)
  }

  const DRAW_TOOLS: { key: AnnotationTool; icon: React.ElementType; label: string }[] = [
    { key: 'line', icon: Minus, label: 'Line' },
    { key: 'rect', icon: Square, label: 'Rectangle' },
    { key: 'circle', icon: Circle, label: 'Circle' },
    // Draw is hidden for now; flip SHOW_DRAW_TOOL to true to restore it.
    ...(SHOW_DRAW_TOOL ? [{ key: 'arrow' as AnnotationTool, icon: Pencil, label: 'Draw' }] : []),
  ]

  const muxSrc = asset?.mux_playback_id
    ? `https://stream.mux.com/${asset.mux_playback_id}.m3u8`
    : undefined

  const unfulfilled = !!asset && !asset.mux_upload_id
  const awaitingStream = !!asset && (asset.status === 'processing' || !asset.mux_playback_id)
  const pb = asset?.project_brief
  const hasBrief = !!asset && !!(
    asset.notes || asset.reference || asset.deadline || asset.raw_file_url ||
    pb?.notes || pb?.reference || pb?.deadline || pb?.drive_link
  )
  // v1 (the lineage's original placeholder, lowest version number in `versions`)
  // must have a real file before a new version can be stacked on top of it -
  // otherwise the placeholder gets orphaned instead of ever being fulfilled.
  const originVersion = versions.reduce<VersionEntry | null>((min, v) => (!min || v.version < min.version ? v : min), null)
  const v1Fulfilled = originVersion ? !!originVersion.mux_upload_id : true

  if (loading) {
    return (
      <div className="flex h-screen items-center justify-center bg-th-bg">
        <Orb state="composing" size={64} label="Loading" />
      </div>
    )
  }

  if (!asset) {
    return (
      <div className="flex h-screen items-center justify-center bg-th-bg text-th-text">
        <p>Asset not found.</p>
      </div>
    )
  }

  return (
    <div className="flex flex-col h-screen overflow-hidden bg-th-bg">
      <Toast toast={toast} onDismiss={dismissToast} />
      <ShareModal
        open={shareOpen}
        assetId={asset.id}
        token={token ?? ''}
        onClose={() => setShareOpen(false)}
        onCopied={() => showToast('Review link copied!', 'success')}
      />

      <TopBar
        title={asset.name}
        before={
          <>
            <Button
              onClick={() => {
                if (typeof window !== 'undefined' && window.history.length > 1) {
                  router.back()
                } else {
                  router.push(`/project/${asset.project_id}`)
                }
              }}
              variant="secondary" size="sm" className="shrink-0" aria-label="Back"
            >
              <ButtonIcon className="group-hover:-translate-x-0.5 group-hover:translate-y-0 group-active:-translate-x-1">
                <ChevronLeft size={13} />
              </ButtonIcon> <span className="hidden sm:inline">Back</span>
            </Button>
            <div className="w-px h-5 bg-th-border shrink-0" />
          </>
        }
        leading={
          <div className="flex items-center gap-2 min-w-0">

          {asset.cut_type === 'board' ? (
            <>
              <div className="relative shrink-0">
                <Button
                  onClick={() => setShowVersions(!showVersions)}
                  variant="secondary" size="xs" className="font-mono"
                >
                  <VersionsIcon size={10} />
                  v{asset.version}
                  <ChevronDown size={10} />
                </Button>

                {showVersions && (
                  <>
                    <div className="fixed inset-0 z-40" onClick={() => setShowVersions(false)} />
                    <div className="absolute left-0 top-full mt-1.5 z-50 bg-th-surface border border-th-border rounded-th-lg shadow-panel w-60 overflow-hidden animate-slide-up">
                      <div className="px-4 py-2.5 border-b border-th-border font-mono text-[10px] text-th-muted uppercase tracking-wider">
                        Version history
                        <span className="min-[520px]:hidden"> · {String(asset.status).replace(/_/g, ' ')}</span>
                      </div>
                      <div className="max-h-60 overflow-y-auto">
                        {versions.map((v) => {
                          // Mirrors the server guards: the last version and the
                          // origin version (while others exist) can't be deleted.
                          const canDelete = !!role && versions.length > 1 && v.id !== originVersion?.id
                          return (
                            <div
                              key={v.id}
                              className="flex items-center border-b border-th-border last:border-b-0 hover:bg-th-surface-alt transition-colors"
                            >
                              <Button
                                variant="nav"
                                onClick={() => handleSwitchVersion(v.id)}
                                aria-current={v.id === asset.id ? 'true' : undefined}
                                className="flex-1 min-w-0 gap-2.5 text-left [--btn-h:52px] [--nav-px:16px]"
                              >
                                <VersionsIcon size={12} />
                                <div className="flex-1 min-w-0">
                                  <p className="text-[12px] font-medium truncate" style={{ color: v.id === asset.id ? 'var(--th-accent-text)' : 'var(--th-text)' }}>
                                    v{v.version}
                                  </p>
                                  <p className="font-mono text-[10px] text-th-muted">{new Date(v.created_at).toLocaleDateString()}</p>
                                </div>
                                {v.id === asset.id && <Check size={12} className="shrink-0" />}
                              </Button>
                              {canDelete ? (
                                <IconButton
                                  onClick={() => handleDeleteVersion(v)}
                                  label={`Delete v${v.version}`}
                                  size="sm" variant="ghost" className="mr-2"
                                >
                                  <Trash2 size={12} />
                                </IconButton>
                              ) : (
                                <div className="w-7 mr-2 shrink-0" />
                              )}
                            </div>
                          )
                        })}
                      </div>

                      <div className="p-2 border-t border-th-border bg-th-surface-alt/50">
                        {versions.length >= 2 && (
                          <Button
                            onClick={() => { setShowVersions(false); handleOpenCompare() }}
                            variant="secondary" size="sm" className="w-full mb-2 md:hidden"
                          >
                            <VersionsIcon size={13} />
                            Compare versions
                          </Button>
                        )}
                        {v1Fulfilled ? (
                          <Button
                            onClick={() => {
                              setShowVersions(false)
                              setShowUploadModal(true)
                            }}
                            variant="secondary" size="sm" className="w-full"
                          >
                            <UploadIcon size={13} />
                            Upload new version
                          </Button>
                        ) : (
                          <p className="text-center text-[11px] text-th-muted px-2 py-1">
                            Fulfill v1 before adding new versions
                          </p>
                        )}
                      </div>
                    </div>
                  </>
                )}
              </div>

              {versions.length >= 2 && (
                <Button
                  onClick={handleOpenCompare}
                  variant="secondary" size="xs" className="font-mono shrink-0 hidden md:inline-flex"
                  title="Compare versions" aria-label="Compare versions"
                >
                  <VersionsIcon size={10} className="text-th-accent-text" />
                  <span className="hidden xl:inline">Compare versions</span>
                </Button>
              )}
            </>
          ) : (
            <Button
              onClick={() => setShowUploadModal(true)}
              variant="secondary" size="xs" className="font-mono shrink-0"
            >
              <UploadIcon size={10} />
              Upload new file
            </Button>
          )}

          {/* Below md only the dot shows (label font-size 0); title/aria keep it readable. */}
          <span className="shrink-0 inline-flex max-[519px]:hidden" title={`Status: ${String(asset.status).replace(/_/g, ' ')}`}>
            <StatusBadge status={asset.status as any} className="max-md:gap-0 max-md:px-1.5 max-md:text-[0px]" />
          </span>

          </div>
        }
      >
        {/* Custom cuts have no version menu to carry the status below 520px. */}
        {asset.cut_type !== 'board' && (
          <span className="shrink-0 inline-flex min-[520px]:hidden" title={`Status: ${String(asset.status).replace(/_/g, ' ')}`}>
            <StatusBadge status={asset.status as any} />
          </span>
        )}
        {role === 'admin' ? (
          <PriorityMenu value={asset.priority} onChange={handlePriorityChange} />
        ) : (
          <PriorityBadge priority={asset.priority} />
        )}
        <Button onClick={() => setShareOpen(true)} variant="secondary" size="sm" title="Share" aria-label="Share">
          <ReviewLinkIcon size={13} /> <span className="hidden lg:inline">Share</span>
        </Button>
        {role === 'admin' && (
          <Button
            onClick={handleToggleComplete}
            loading={togglingComplete}
            size="sm"
            title={asset.is_complete ? 'Approved' : 'Approve cut'}
            aria-label={asset.is_complete ? 'Approved' : 'Approve cut'}
            className={`approve-glow font-bold ${asset.is_complete ? 'approved' : ''}`}
          >
            {asset.is_complete
              ? <><ApproveIcon size={14} /> <span className="hidden lg:inline">Approved</span></>
              : <><ApproveIcon size={13} /> <span className="hidden lg:inline">Approve cut</span></>}
          </Button>
        )}
      </TopBar>

      {SHOW_ANNOTATE_TOOLBAR && (
        <div className="h-10 shrink-0 bg-th-surface border-b border-th-border flex items-center gap-2 px-4">
          <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted mr-1">Annotate</span>
          {DRAW_TOOLS.map(({ key, icon: Icon, label }) => (
            <Button
              key={String(key)}
              variant="chip"
              aria-pressed={drawTool === key}
              onClick={() => setDrawTool(drawTool === key ? null : key)}
            >
              <Icon size={12} /> {label}
            </Button>
          ))}
          {hasAnnotations && (
            <Button
              variant="dangerOutline"
              size="xs"
              onClick={() => { setHasAnnotations(false); setDrawTool(null) }}
              className="ml-1"
            >
              <Trash2 size={11} /> Clear
            </Button>
          )}
        </div>
      )}

      {/* Two cards on the page background: the always-dark player panel and the notes panel. */}
      <div className="flex flex-1 overflow-hidden min-h-0 gap-3 p-3">
        <div className="player-panel flex-1 flex flex-col overflow-hidden min-w-0">
          {unfulfilled ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center">
                <p className="text-white text-[13px] font-medium mb-1">No file uploaded yet</p>
                <p className="text-white/50 text-[11px] mb-4">Upload a cut to fulfill this content request</p>
                <Button
                  onClick={() => setShowFulfillModal(true)}
                  size="sm" className="mx-auto"
                >
                  <UploadIcon size={13} /> Upload cut
                </Button>
              </div>
            </div>
          ) : awaitingStream && asset.processing_failed ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center">
                <p className="text-white text-[13px] font-medium mb-1">Processing failed</p>
                <p className="text-white/50 text-[11px] mb-4">
                  {asset.can_retry ? 'Your file is saved. Retry without uploading it again.' : 'Please upload this video again.'}
                </p>
                {asset.can_retry && (
                  <Button onClick={handleRetryProcessing} disabled={retryingProcessing} size="sm" className="mx-auto">
                    {retryingProcessing ? 'Retrying…' : 'Retry processing'}
                  </Button>
                )}
              </div>
            </div>
          ) : awaitingStream ? (
            <div className="flex-1 flex items-center justify-center">
              <div className="text-center">
                <Orb theme="dark" state="composing" size={64} label="Processing your video" className="mx-auto mb-4" />
                <p className="text-white text-[13px]">Mux is still processing this video…</p>
                <p className="text-white/50 text-[11px] mt-1">This updates automatically once it's ready</p>
              </div>
            </div>
          ) : (
            <VideoPlayer
              ref={videoPlayerRef}
              src={muxSrc}
              comments={comments.map(c => ({
                id: c.id,
                timeSec: c.time_sec,
                status: c.status,
                text: c.text,
                resolved: c.resolved,
              })) as any}
              onTimeUpdate={setCurrentTime}
              onDurationChange={setDuration}
              approved={!!asset.is_complete}
              getDownloadUrl={() => fetchAssetDownloadUrl(asset.id)}
            />
          )}
        </div>

        <aside className="w-85 shrink-0 bg-th-surface border border-th-border rounded-th-lg flex flex-col overflow-hidden">
          <div className="flex shrink-0 border-b border-th-border">
            {([
              { key: 'notes', icon: CommentIcon, label: `Notes (${comments.length})` },
              ...(hasBrief ? [{ key: 'brief', icon: FileText, label: 'Brief' }] : []),
            ] as { key: SideTab; icon: React.ElementType; label: string }[]).map(({ key, icon: Icon, label }) => (
              <button
                key={key}
                onClick={() => setSideTab(key)}
                className="flex-1 flex items-center justify-center gap-1.5 py-3 text-[11px] border-b-2 btn-press transition-colors"
                style={{
                  color: sideTab === key ? 'var(--th-accent-text)' : 'var(--th-muted)',
                  borderColor: sideTab === key ? 'var(--th-accent-line)' : 'transparent',
                  fontWeight: sideTab === key ? 700 : 400,
                }}
              >
                <Icon size={12} /> {label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-hidden flex flex-col min-h-0">
            {sideTab === 'notes' && (
              <CommentPanel
                comments={comments.map(c => ({
                  id: c.id,
                  timeSec: c.time_sec,
                  author: c.author_name,
                  initials: c.author_name?.[0]?.toUpperCase() ?? 'U',
                  avatarColor: 'var(--th-avatar-bg)',
                  status: c.status,
                  text: c.text,
                  replies: c.replies ?? [],
                  attachments: c.attachments ?? [],
                  resolved: c.resolved,
                  createdAt: new Date(c.created_at).toLocaleString(),
                })) as any}
                currentTime={currentTime}
                onSeek={(time) => videoPlayerRef.current?.seekTo(time)}
                onAdd={handleAddComment}
                attachments={{ assetId: asset.id, token }}
                onResolve={handleResolve}
                onDelete={handleDelete}
                onReply={handleReply}
              />
            )}
            {sideTab === 'brief' && (
              <div className="flex-1 overflow-y-auto divide-y divide-th-border">
                <div className="px-4 py-3.5">
                  <div className="flex items-center gap-1.5 mb-1.5">
                    <FileText size={11} className="text-th-muted" />
                    <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Title</span>
                  </div>
                  <p className="text-[14px] font-bold text-th-text leading-snug">{asset.name}</p>
                </div>

                {(() => {
                  const fromProject = (
                    <span className="ml-auto font-mono text-[9px] normal-case tracking-normal text-th-faint">From project brief</span>
                  )
                  const notes = asset.notes || pb?.notes
                  const reference = asset.reference || pb?.reference
                  const deadline = asset.deadline || pb?.deadline
                  const rawLink = asset.raw_file_url
                  const projectLink = pb?.drive_link
                  return (
                    <>
                      {notes && (
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <StickyNote size={11} className="text-th-muted" />
                            <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Notes</span>
                            {!asset.notes && fromProject}
                          </div>
                          <p className="text-[13px] text-th-text whitespace-pre-wrap leading-relaxed">{notes}</p>
                        </div>
                      )}

                      {reference && (
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <Link2 size={11} className="text-th-muted" />
                            <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Reference</span>
                            {!asset.reference && fromProject}
                          </div>
                          <p className="text-[13px] text-th-text whitespace-pre-wrap leading-relaxed">{reference}</p>
                        </div>
                      )}

                      {deadline && (
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <Clock size={11} className="text-th-muted" />
                            <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Deadline</span>
                            {!asset.deadline && fromProject}
                          </div>
                          <p className="text-[13px] text-th-text">
                            {new Date(asset.deadline ? asset.deadline : `${String(deadline).slice(0, 10)}T00:00:00`).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}
                          </p>
                        </div>
                      )}

                      {rawLink && (
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <ExternalLink size={11} className="text-th-muted" />
                            <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Raw Footage Link (external folder)</span>
                          </div>
                          <a
                            href={rawLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1.5 w-fit px-3 py-1.5 rounded-th-full border border-th-border hover:bg-th-surface-alt text-[12px] text-th-text font-semibold hover:border-th-accent-line hover:text-th-accent-text transition-colors btn-press"
                          >
                            <ExternalLink size={12} /> Open reference link
                          </a>
                        </div>
                      )}

                      {projectLink && (
                        <div className="px-4 py-3.5">
                          <div className="flex items-center gap-1.5 mb-1.5">
                            <ExternalLink size={11} className="text-th-muted" />
                            <span className="font-mono text-[10px] uppercase tracking-wider text-th-muted font-semibold">Project drive link</span>
                            {fromProject}
                          </div>
                          <a
                            href={projectLink}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex items-center gap-1.5 w-fit px-3 py-1.5 rounded-th-full border border-th-border hover:bg-th-surface-alt text-[12px] text-th-text font-semibold hover:border-th-accent-line hover:text-th-accent-text transition-colors btn-press"
                          >
                            <ExternalLink size={12} /> Open project drive link
                          </a>
                        </div>
                      )}
                    </>
                  )
                })()}
              </div>
            )}
          </div>
        </aside>
      </div>

      {showUploadModal && asset && (
        asset.cut_type === 'board' ? (
          <UploadModal
            projectId={asset.project_id}
            cutType="board"
            linkedAsset={{ id: asset.id, name: asset.name }}
            onClose={() => setShowUploadModal(false)}
            onCancelTooLate={handleCancelTooLate}
            onUploaded={async () => {
              setShowUploadModal(false)
              const versionsRes = await fetch(`/api/assets/${asset.id}/versions`, {
                headers: token ? { Authorization: `Bearer ${token}` } : undefined,
              })
              let newest: VersionEntry | null = null
              if (versionsRes.ok) {
                const { versions: v } = await versionsRes.json()
                setVersions(v)
                newest = (v as VersionEntry[]).reduce<VersionEntry | null>((max, x) => (!max || x.version > max.version ? x : max), null)
              }
              showToast('New version uploaded!', 'success')
              // Land on the new version; if it's still encoding, the existing
              // processing panel shows for it.
              if (newest && newest.id !== asset.id) await handleSwitchVersion(newest.id)
            }}
          />
        ) : (
          // Custom Cut has no versioning - this always creates a brand new,
          // independent asset (no linkedAsset), so there's nothing on this
          // page to refresh. Send the user to the project's Custom Cut grid
          // where the new upload actually shows up.
          <UploadModal
            projectId={asset.project_id}
            cutType="custom"
            onClose={() => setShowUploadModal(false)}
            onCancelTooLate={() => showToast(CANCEL_TOO_LATE_IN_PROJECT_MESSAGE, 'error')}
            onUploaded={() => {
              setShowUploadModal(false)
              showToast('New cut uploaded!', 'success')
              router.push(`/project/${asset.project_id}`)
            }}
          />
        )
      )}

      {showFulfillModal && asset && (
        <UploadModal
          projectId={asset.project_id}
          fulfillAssetId={asset.id}
          onClose={() => setShowFulfillModal(false)}
          onCancelTooLate={handleCancelTooLate}
          onUploaded={async () => {
            setShowFulfillModal(false)
            const [assetRes, versionsRes] = await Promise.all([
              fetch(`/api/assets/${asset.id}`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined }),
              fetch(`/api/assets/${asset.id}/versions`, { headers: token ? { Authorization: `Bearer ${token}` } : undefined }),
            ])
            if (assetRes.ok) {
              const { asset: fresh } = await assetRes.json()
              setAsset(fresh)
            }
            if (versionsRes.ok) {
              const { versions: v } = await versionsRes.json()
              setVersions(v)
            }
            showToast('Cut uploaded!', 'success')
          }}
        />
      )}

      {showCompareModal && (
        <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 sm:p-6">
          <div className="bg-th-surface border border-th-border rounded-th-lg w-full max-w-6xl h-[85vh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-6 py-4 border-b border-th-border flex items-center justify-between">
              <div className="flex items-center gap-2">
                <VersionsIcon size={16} className="text-th-accent-text" />
                <h2 className="font-bold text-[16px]">Compare versions</h2>
              </div>
              <IconButton
                onClick={() => setShowCompareModal(false)}
                label="Close"
                size="sm" variant="ghost"
              >
                <X size={18} />
              </IconButton>
            </div>

            <div className="flex-1 grid grid-cols-1 md:grid-cols-2 gap-4 p-6 overflow-hidden min-h-0 bg-black/40">
              <div className="flex flex-col h-full overflow-hidden card-elevated border border-th-border rounded-th-lg">
                <div className="p-3 border-b border-th-border flex items-center justify-between bg-th-surface-alt">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-th-muted font-semibold">Version A</span>
                  <select
                    value={compareV1Id}
                    onChange={(e) => setCompareV1Id(e.target.value)}
                    className="bg-th-surface border border-th-border text-th-text text-[12px] rounded-th px-2.5 py-1 outline-none focus:border-th-accent-line font-mono font-medium"
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        v{v.version} ({new Date(v.created_at).toLocaleDateString()})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex-1 bg-black relative overflow-hidden">
                  {(() => {
                    const selV1 = versions.find((v) => v.id === compareV1Id)
                    const v1Src = selV1?.mux_playback_id
                      ? `https://stream.mux.com/${selV1.mux_playback_id}.m3u8`
                      : undefined

                    return (
                      <VideoPlayer
                        src={v1Src}
                        comments={[]}
                        getDownloadUrl={selV1 ? () => fetchAssetDownloadUrl(selV1.id) : undefined}
                      />
                    )
                  })()}
                </div>
              </div>

              <div className="flex flex-col h-full overflow-hidden card-elevated border border-th-border rounded-th-lg">
                <div className="p-3 border-b border-th-border flex items-center justify-between bg-th-surface-alt">
                  <span className="font-mono text-[11px] uppercase tracking-wider text-th-muted font-semibold">Version B</span>
                  <select
                    value={compareV2Id}
                    onChange={(e) => setCompareV2Id(e.target.value)}
                    className="bg-th-surface border border-th-border text-th-text text-[12px] rounded-th px-2.5 py-1 outline-none focus:border-th-accent-line font-mono font-medium"
                  >
                    {versions.map((v) => (
                      <option key={v.id} value={v.id}>
                        v{v.version} ({new Date(v.created_at).toLocaleDateString()})
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex-1 bg-black relative overflow-hidden">
                  {(() => {
                    const selV2 = versions.find((v) => v.id === compareV2Id)
                    const v2Src = selV2?.mux_playback_id
                      ? `https://stream.mux.com/${selV2.mux_playback_id}.m3u8`
                      : undefined

                    return (
                      <VideoPlayer
                        src={v2Src}
                        comments={[]}
                        getDownloadUrl={selV2 ? () => fetchAssetDownloadUrl(selV2.id) : undefined}
                      />
                    )
                  })()}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}