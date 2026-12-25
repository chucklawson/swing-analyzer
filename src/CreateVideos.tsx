import { useRef, useState, useEffect, useCallback } from 'react'
import { useNavigate } from 'react-router-dom'
import { loadConfig, saveConfig, DEFAULT_CONFIG, type SwingConfig, type NormalizedRect } from './lib/swingConfig.ts'
import { AudioDetector } from './lib/audioDetector.ts'
import { SwingFusion } from './lib/swingFusion.ts'
import { TraceRecorder } from './lib/traceRecorder.ts'
import { BallDetector, type BallPosition } from './lib/ballDetector.ts'
import RoiOverlay from './components/RoiOverlay.tsx'
import DebugPanel from './components/DebugPanel.tsx'
import type { VideoFitInfo } from './lib/roiCoords.ts'

const PRE_ROLL_MS  = 1500
const POST_ROLL_MS = 2000
const CHUNK_MS     = 100
const BUFFER_MS    = 1500

// iPadOS 13+ in desktop mode reports as MacIntel but has maxTouchPoints > 1
const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
              (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
const iosBrowser: 'chrome' | 'firefox' | 'edge' | 'safari' = (() => {
  if (!isIOS) return 'safari'
  const ua = navigator.userAgent
  if (/CriOS/.test(ua))  return 'chrome'
  if (/FxiOS/.test(ua))  return 'firefox'
  if (/EdgiOS/.test(ua)) return 'edge'
  return 'safari'
})()

const sleep = (ms: number) => new Promise<void>(res => setTimeout(res, ms))

interface Chunk { data: Blob; ts: number }

function makeFilename(ext: string, label: 'F' | 'D', impactMs: number, fps: number) {
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const date = `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}`
  const time = `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const key   = `clip-count-${date}`
  const count = (parseInt(localStorage.getItem(key) ?? '0') + 1)
  localStorage.setItem(key, String(count))
  const impact = String(Math.round(impactMs)).padStart(4, '0')
  return `${date}_${time}_${count}_${label}_${impact}_${fps}.${ext}`
}

function pickMime() {
  // iOS claims VP9/WebM support via isTypeSupported but cannot decode WebM
  // in a video element, so force MP4 on all iOS/iPadOS devices.
  const order = isIOS
    ? ['video/mp4;codecs="avc1.42E01E,mp4a.40.2"', 'video/mp4',
       'video/webm;codecs=vp9', 'video/webm']
    : ['video/webm;codecs=vp9', 'video/webm',
       'video/mp4;codecs="avc1.42E01E,mp4a.40.2"', 'video/mp4']
  for (const t of order) {
    if (MediaRecorder.isTypeSupported(t)) return t
  }
  return ''
}

// Strip the first WebM Cluster from the init blob so the combined clip starts
// directly at the pre-roll data — no frozen t≈0 frame.
async function webmPureInit(initBlob: Blob): Promise<ArrayBuffer> {
  const buf = new Uint8Array(await initBlob.arrayBuffer())
  for (let i = 0; i < buf.length - 4; i++) {
    if (buf[i] === 0x1F && buf[i+1] === 0x43 && buf[i+2] === 0xB6 && buf[i+3] === 0x75) {
      return buf.buffer.slice(0, i)
    }
  }
  return buf.buffer
}

// Rewrite every Cluster Timecode in an assembled WebM blob so the first
// cluster is at T=0. Without this the clip starts at whatever absolute
// timestamp the rolling recorder was at when the pre-roll began, so the
// video element shows black for N seconds before any frame appears.
async function webmNormalizeTimecodes(blob: Blob): Promise<Blob> {
  const buf = new Uint8Array(await blob.arrayBuffer())
  let firstTimecode = -1

  for (let i = 0; i < buf.length - 20; i++) {
    if (buf[i] !== 0x1F || buf[i+1] !== 0x43 || buf[i+2] !== 0xB6 || buf[i+3] !== 0x75) continue

    // Determine the VINT length of the cluster size field
    const sb = buf[i + 4]
    let sizeLen = 8
    for (let b = 7; b >= 0; b--) { if (sb & (1 << b)) { sizeLen = 8 - b; break } }

    const tcOff = i + 4 + sizeLen
    if (tcOff + 4 >= buf.length || buf[tcOff] !== 0xE7) continue  // no Timecode element

    // VINT-decode the Timecode element's data size (typically 0x81 or 0x82)
    const tcSzByte = buf[tcOff + 1]
    let tcSize: number
    if      (tcSzByte & 0x80) tcSize = tcSzByte & 0x7F
    else if (tcSzByte & 0x40) tcSize = ((tcSzByte & 0x3F) << 8) | buf[tcOff + 2]
    else continue
    if (tcSize < 1 || tcSize > 4) continue

    let tcVal = 0
    for (let j = 0; j < tcSize; j++) tcVal = (tcVal << 8) | buf[tcOff + 2 + j]

    if (firstTimecode < 0) firstTimecode = tcVal
    let newTc = tcVal - firstTimecode
    for (let j = tcSize - 1; j >= 0; j--) { buf[tcOff + 2 + j] = newTc & 0xFF; newTc >>>= 8 }
  }

  return new Blob([buf], { type: blob.type })
}

// Strip any moof+mdat from the MP4 init blob — keep only ftyp+moov so the
// assembled clip starts cleanly at the pre-roll chunks (no t=0 gap).
async function mp4PureInit(initBlob: Blob): Promise<ArrayBuffer> {
  const buf = new Uint8Array(await initBlob.arrayBuffer())
  let i = 0
  while (i + 8 <= buf.length) {
    const size = ((buf[i] << 24) | (buf[i+1] << 16) | (buf[i+2] << 8) | buf[i+3]) >>> 0
    const type = String.fromCharCode(buf[i+4], buf[i+5], buf[i+6], buf[i+7])
    if (type === 'moof') return buf.buffer.slice(0, i)
    if (size < 8) break
    i += size
  }
  return buf.buffer
}

// Rewrite base_media_decode_time in every tfdt box so the first fragment
// of each track starts at T=0. iOS MediaRecorder embeds absolute session
// timestamps, so without this the assembled clip shows black from T=0 until
// the pre-roll window begins (often 10–60 s into the session).
async function mp4NormalizeTimecodes(blob: Blob): Promise<Blob> {
  const buf = new Uint8Array(await blob.arrayBuffer())
  const firstTimes: Record<number, number> = {}

  const u32 = (o: number) => ((buf[o]<<24)|(buf[o+1]<<16)|(buf[o+2]<<8)|buf[o+3])>>>0

  // Proper recursive box walker — only reads tfhd/tfdt inside moof > traf,
  // avoiding false matches in mdat video frame data.
  function walkBoxes(start: number, end: number, inTraf: boolean, trackId: { v: number }) {
    let i = start
    while (i + 8 <= end) {
      const size = u32(i)
      if (size < 8 || i + size > end) break
      const type = String.fromCharCode(buf[i+4], buf[i+5], buf[i+6], buf[i+7])

      if (type === 'moof') walkBoxes(i + 8, i + size, false, { v: 0 })
      if (type === 'traf') walkBoxes(i + 8, i + size, true,  { v: 0 })

      if (inTraf) {
        if (type === 'tfhd') {
          // size(4)+type(4)+version(1)+flags(3) = 12 bytes before track_ID
          trackId.v = u32(i + 12)
        }
        if (type === 'tfdt') {
          const version = buf[i + 8]
          const toff    = i + 12   // skip size+type+version+flags
          let timeVal: number
          if (version === 1) {
            timeVal = u32(toff) * 4294967296 + u32(toff + 4)
          } else {
            timeVal = u32(toff)
          }
          const tid = trackId.v
          if (!(tid in firstTimes)) firstTimes[tid] = timeVal
          let t = timeVal - firstTimes[tid]
          if (version === 1) {
            const hi = Math.floor(t / 4294967296); const lo = t >>> 0
            buf[toff]=(hi>>>24)&0xFF; buf[toff+1]=(hi>>>16)&0xFF; buf[toff+2]=(hi>>>8)&0xFF; buf[toff+3]=hi&0xFF
            buf[toff+4]=(lo>>>24)&0xFF; buf[toff+5]=(lo>>>16)&0xFF; buf[toff+6]=(lo>>>8)&0xFF; buf[toff+7]=lo&0xFF
          } else {
            buf[toff]=(t>>>24)&0xFF; buf[toff+1]=(t>>>16)&0xFF; buf[toff+2]=(t>>>8)&0xFF; buf[toff+3]=t&0xFF
          }
        }
      }
      i += size
    }
  }

  walkBoxes(0, buf.length, false, { v: 0 })
  return new Blob([buf], { type: blob.type })
}

export default function CreateVideos() {
  const navigate = useNavigate()

  const videoRef          = useRef<HTMLVideoElement>(null)
  const reviewRef         = useRef<HTMLVideoElement>(null)
  const streamRef         = useRef<MediaStream | null>(null)
  const audioCtxRef       = useRef<AudioContext | null>(null)
  const analyserRef       = useRef<AnalyserNode | null>(null)
  const audioDetectorRef  = useRef<AudioDetector | null>(null)
  const gainNodeRef       = useRef<GainNode | null>(null)
  const swingFusionRef    = useRef<SwingFusion | null>(null)
  const traceRecorderRef  = useRef<TraceRecorder>(new TraceRecorder())

  const rollingRecRef     = useRef<MediaRecorder | null>(null)
  const rollingIntRef     = useRef<ReturnType<typeof setInterval> | null>(null)
  const restartTimerRef   = useRef<ReturnType<typeof setTimeout> | null>(null) // used only for warmup guard on start
  const postRollTimerRef  = useRef<ReturnType<typeof setTimeout> | null>(null)
  const reviewTimeoutRef  = useRef<ReturnType<typeof setTimeout> | null>(null)
  const rollingInitRef    = useRef<Blob | null>(null)
  const rollingChunksRef  = useRef<Chunk[]>([])
  const triggerTimeRef    = useRef<number | null>(null)

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dirHandleRef      = useRef<any>(null)
  const cooldownRef       = useRef(false)
  const capturingRef      = useRef(false)
  const recorderReadyRef  = useRef(false)
  const mimeRef           = useRef('')
  const facingRef         = useRef<'environment' | 'user'>('environment')
  const isFrontRef        = useRef(false)
  const ballDetectorRef   = useRef<BallDetector | null>(null)
  const roiRef            = useRef<NormalizedRect>(loadConfig().roi)
  const peakLevelRef      = useRef(0)
  const armedRef          = useRef(false)
  const configRef         = useRef<SwingConfig>(loadConfig())
  const actualFpsRef      = useRef<number>(30)
  const lastClipBlobRef   = useRef<Blob | null>(null)
  const capAt10Ref        = useRef(false)

  const [status,       setStatus]       = useState<'idle' | 'starting' | 'listening' | 'recording' | 'reviewing'>('idle')
  const [level,        setLevel]        = useState(0)
  const [facing,       setFacing]       = useState<'environment' | 'user'>('environment')
  const [saveFolder,   setSaveFolder]   = useState<string | null>(null)
  const [error,        setError]        = useState<string | null>(null)
  const [reviewTap,    setReviewTap]    = useState(false)
  const [config,       setConfig]       = useState<SwingConfig>(() => loadConfig())
  const [roi,          setRoi]          = useState<NormalizedRect>(() => loadConfig().roi)
  const [hasLastClip,  setHasLastClip]  = useState(false)
  const [capAt10,      setCapAt10]      = useState(() => localStorage.getItem('capAt10') === 'true')
  const [debugOpen,    setDebugOpen]    = useState(false)
  const [fusionLog,    setFusionLog]    = useState<string[]>([])
  const [fitInfo,      setFitInfo]      = useState<VideoFitInfo>({
    containerW: 640, containerH: 360,
    videoW: 1280,    videoH: 720,
    objectFit: 'cover',
  })
  const [isFront,      setIsFront]      = useState(false)
  const [armed,        setArmed]        = useState(false)
  const [bgLevel,      setBgLevel]      = useState(0)
  const [flashedBtn,   setFlashedBtn]   = useState<string | null>(null)
  type ProfileType = 'F' | 'D' | 'Diag' | 'F2' | 'D2' | 'Diag2'
  const PROFILE_LABELS: Record<ProfileType, string> = {
    F: 'Front', D: 'DTL', Diag: 'Diag', F2: 'Front-2', D2: 'DTL-2', Diag2: 'Diag-2',
  }
  const [profiles,         setProfiles]         = useState<Record<ProfileType, boolean>>(() => ({
    F:     !!localStorage.getItem('swing-config-profile-F'),
    D:     !!localStorage.getItem('swing-config-profile-D'),
    Diag:  !!localStorage.getItem('swing-config-profile-Diag'),
    F2:    !!localStorage.getItem('swing-config-profile-F2'),
    D2:    !!localStorage.getItem('swing-config-profile-D2'),
    Diag2: !!localStorage.getItem('swing-config-profile-Diag2'),
  }))
  const [profileSaveError, setProfileSaveError] = useState<string | null>(null)
  const [fetchingClip,     setFetchingClip]     = useState(false)
  const [cameraActive,     setCameraActive]     = useState(false)
  const [ballPos,      setBallPos]      = useState<BallPosition | null>(null)
  const ballDebugCanvasRef = useRef<HTMLCanvasElement>(null)
  const [debugPos,     setDebugPos]     = useState({ x: 10, y: 60 })
  const [ballDebugOpen, setBallDebugOpen] = useState(false)
  const debugDragRef   = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null)

  const [cameraOrientation, setCameraOrientation] = useState<'landscape' | 'portrait'>(
    () => (localStorage.getItem('camera-orientation') as 'landscape' | 'portrait') ?? 'landscape'
  )
  const cameraOrientationRef = useRef<'landscape' | 'portrait'>(
    (localStorage.getItem('camera-orientation') as 'landscape' | 'portrait') ?? 'landscape'
  )

  const [zoom,       setZoom]       = useState<number>(() => Number(localStorage.getItem('camera-zoom') ?? 1))
  const zoomRef                     = useRef<number>(Number(localStorage.getItem('camera-zoom') ?? 1))
  const [zoomLevels, setZoomLevels] = useState<number[]>([])

  const [calibPhase,     setCalibPhase]     = useState<null | 'waiting' | 'ball' | 'mic' | 'done'>(null)
  const [calibStatus,    setCalibStatus]    = useState('')
  const calibCancelRef = useRef(false)

  const [clearStatus,    setClearStatus]    = useState<null | 'clearing' | 'done'>(null)
  const [clearCount,     setClearCount]     = useState(0)
  const [opfsLastClip,   setOpfsLastClip]   = useState<string | null>(null)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hasFsApi  = 'showDirectoryPicker' in (window as any)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hasOpfs   = 'storage' in navigator && typeof (navigator.storage as any).getDirectory === 'function'

  useEffect(() => () => teardown(), [])
  // On mount, find the most recent OPFS clip so the replay button is active immediately
  useEffect(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if (!(navigator.storage as any)?.getDirectory) return
    ;(async () => {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const root = await (navigator.storage as any).getDirectory()
        const names: string[] = []
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for await (const [name, handle] of (root as any).entries()) {
          if (handle.kind === 'file' && /^\d{8}_\d{6}_\d+_[FD](?:_\d+){0,2}\.(mp4|webm)$/.test(name)) {
            names.push(name)
          }
        }
        if (names.length > 0) {
          names.sort()
          setOpfsLastClip(names[names.length - 1])
        }
      } catch { /* non-fatal */ }
    })()
  }, [])
  // Persist config when it changes
  useEffect(() => { saveConfig({ ...config, roi }) }, [config, roi])
  // Keep refs in sync so callbacks always read the latest values
  useEffect(() => { roiRef.current = roi }, [roi])
  useEffect(() => { configRef.current = config }, [config])
  useEffect(() => { capAt10Ref.current = capAt10; localStorage.setItem('capAt10', String(capAt10)) }, [capAt10])
  useEffect(() => {
    cameraOrientationRef.current = cameraOrientation
    localStorage.setItem('camera-orientation', cameraOrientation)
  }, [cameraOrientation])
  useEffect(() => {
    zoomRef.current = zoom
    localStorage.setItem('camera-zoom', String(zoom))
  }, [zoom])
  // Wire debug canvas to ball detector after it renders; also clears it when closed
  useEffect(() => {
    const isActive = status === 'listening' || status === 'recording' || status === 'reviewing'
    if (isActive && config.ballDetectionEnabled && ballDetectorRef.current) {
      ballDetectorRef.current.setDebugCanvas(ballDebugOpen ? ballDebugCanvasRef.current : null)
    }
  }, [status, config.ballDetectionEnabled, ballDebugOpen])

  // Keep fitInfo in sync with the video element's actual dimensions
  const updateFitInfo = useCallback(() => {
    const video = videoRef.current
    if (!video) return
    const container = video.parentElement
    if (!container) return
    const r = container.getBoundingClientRect()
    if (r.width === 0 || r.height === 0) return
    setFitInfo({
      containerW: r.width,
      containerH: r.height,
      videoW: video.videoWidth  || 1280,
      videoH: video.videoHeight || 720,
      objectFit: 'cover',
    })
  }, [])

  function flash(key: string) {
    setFlashedBtn(key)
    setTimeout(() => setFlashedBtn(k => k === key ? null : k), 900)
  }

  function saveProfile(type: ProfileType) {
    try {
      localStorage.setItem(`swing-config-profile-${type}`, JSON.stringify({ ...config, roi }))
      setProfiles(prev => ({ ...prev, [type]: true }))
      flash(`save-${type}`)
    } catch {
      setProfileSaveError('Save failed — browser storage may be full or blocked. Try clearing site data in browser settings.')
      setTimeout(() => setProfileSaveError(null), 5000)
    }
  }

  function loadProfile(type: ProfileType) {
    const raw = localStorage.getItem(`swing-config-profile-${type}`)
    if (!raw) return
    flash(`load-${type}`)
    try {
      const saved = JSON.parse(raw) as SwingConfig
      setConfig(saved)
      setRoi(saved.roi)
      audioDetectorRef.current?.updateConfig({ audioSpikeRatio: saved.audioSpikeRatio, audioBackgroundWindow: saved.audioBackgroundWindow })
      swingFusionRef.current?.updateConfig({ cooldownMs: saved.cooldownMs, fusionWindowMs: saved.fusionWindowMs })
      if (gainNodeRef.current) gainNodeRef.current.gain.value = saved.micGain
      ballDetectorRef.current?.updateConfig({ brightnessThreshold: saved.ballBrightnessThreshold, minBlobPixels: saved.ballMinPixels, maxBlobPixels: saved.ballMaxPixels })
    } catch { /* ignore corrupt data */ }
  }

  function exportTrace() {
    const json = traceRecorderRef.current.export()
    const blob = new Blob([json], { type: 'application/json' })
    const url  = URL.createObjectURL(blob)
    const a    = document.createElement('a')
    a.href = url
    a.download = `swing-trace-${Date.now()}.json`
    a.click()
    URL.revokeObjectURL(url)
  }


  async function pickFolder() {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const dir = await (window as any).showDirectoryPicker({ mode: 'readwrite' })
      dirHandleRef.current = dir
      setSaveFolder(dir.name)
    } catch { /* cancelled */ }
  }

  async function saveClip(blob: Blob, name: string) {
    // OPFS: silently back up to browser-private storage — no dialog, no user input.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    if ((navigator.storage as any)?.getDirectory) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const root = await (navigator.storage as any).getDirectory()
        const fh = await root.getFileHandle(name, { create: true })
        const writable = await fh.createWritable()
        await writable.write(blob)
        await writable.close()
      } catch { /* non-fatal */ }
    }

    // Desktop FS API — if a folder is set, save silently there (no download dialog)
    if (dirHandleRef.current) {
      try {
        const fh = await dirHandleRef.current.getFileHandle(name, { create: true })
        const writable = await fh.createWritable()
        await writable.write(blob)
        await writable.close()
      } catch { /* non-fatal */ }
    }
  }


  async function start() {
    setStatus('starting')
    setError(null)
    try {
      let stream: MediaStream
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: { ideal: facingRef.current },
            width:  { ideal: cameraOrientationRef.current === 'portrait' ? 720  : 1280 },
            height: { ideal: cameraOrientationRef.current === 'portrait' ? 1280 : 720  },
            frameRate: { ideal: 120 },
          },
          audio: { echoCancellation: { ideal: false }, noiseSuppression: { ideal: false }, autoGainControl: { ideal: false } },
        })
      } catch (inner) {
        if ((inner as Error).name === 'NotAllowedError' || (inner as Error).name === 'PermissionDeniedError') throw inner
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: facingRef.current } }, audio: true })
      }
      streamRef.current = stream
      actualFpsRef.current = Math.round(stream.getVideoTracks()[0]?.getSettings().frameRate ?? 30)

      // Detect zoom capability and apply saved zoom level
      {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const caps = (stream.getVideoTracks()[0]?.getCapabilities() as any)?.zoom
        if (caps) {
          const PRESETS = [0.5, 0.75, 1, 1.5, 2]
          const levels = PRESETS.filter(l => l >= (caps.min ?? 1) - 0.05 && l <= (caps.max ?? 10) + 0.05)
          setZoomLevels(levels)
          setTimeout(() => applyZoom(zoomRef.current), 300)
        } else {
          setZoomLevels([])
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream
        videoRef.current.play().catch(() => {})
      }

      mimeRef.current = pickMime()

      // Wire up fusion + detectors
      const fusion = new SwingFusion({
        fusionWindowMs:  config.fusionWindowMs,
        audioLookbackMs: config.audioLookbackMs,
        cooldownMs:      config.cooldownMs,
        audioOnlyMode:   true,
      })
      fusion.onSwing((audioTs) => {
        if (configRef.current.ballDetectionEnabled && !armedRef.current) return
        trigger(audioTs)
      })
      fusion.onRejected((reason, ts) => {
        const label = reason === 'audio-only' ? 'rejected: audio only'
          : reason === 'motion-only' ? 'rejected: motion only'
          : reason === 'cooldown'    ? 'rejected: cooldown'
          : 'rejected: ordering'
        const entry = `${new Date(ts).toLocaleTimeString()} ${label}`
        setFusionLog(prev => [...prev.slice(-19), entry])
        traceRecorderRef.current.record({ ts, motionScore: 0, audioLevel: level, decision: reason })
      })
      fusion.onCooldownEnd(() => { cooldownRef.current = false })
      swingFusionRef.current = fusion

      startAudio(stream)
      recorderReadyRef.current = false
      setTimeout(() => { startRollingRecorder(); recorderReadyRef.current = true }, 500)

      if (config.ballDetectionEnabled && videoRef.current) {
        const bd = new BallDetector({
          brightnessThreshold: config.ballBrightnessThreshold,
          minBlobPixels: config.ballMinPixels,
          maxBlobPixels: config.ballMaxPixels,
          everyNthFrame: 2,
        })
        bd.onBallDetected(pos => { armedRef.current = true;  setArmed(true);  setBallPos(pos) })
        bd.onBallLost(()    => { armedRef.current = false; setArmed(false); setBallPos(null) })
        bd.start(videoRef.current, () => roiRef.current)
        ballDetectorRef.current = bd
      }


      // Keep fitInfo in sync after video metadata loads
      if (videoRef.current) {
        videoRef.current.addEventListener('loadedmetadata', updateFitInfo, { once: false })
      }
      updateFitInfo()

      setCameraActive(true)
      setStatus('listening')
    } catch (err) {
      const name = (err as Error).name
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
        setError('denied')
      } else {
        setError(`Camera error: ${name || 'unknown'} — try closing other apps using the camera.`)
      }
      setStatus('idle')
    }
  }

  async function applyZoom(level: number) {
    const track = streamRef.current?.getVideoTracks()[0]
    if (!track) return
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const caps = (track.getCapabilities() as any)?.zoom
      if (!caps) return
      // Pass the value directly — sub-1 levels trigger ultra-wide on iPhone Pro
      // even when getCapabilities() reports min:1
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await track.applyConstraints({ advanced: [{ zoom: level } as any] })
    } catch { /* level not supported on this device */ }
  }

  async function toggleOrientation() {
    const next: 'landscape' | 'portrait' =
      cameraOrientationRef.current === 'landscape' ? 'portrait' : 'landscape'
    cameraOrientationRef.current = next
    setCameraOrientation(next)
    if (!streamRef.current) return
    audioDetectorRef.current?.stop();  audioDetectorRef.current  = null
    swingFusionRef.current?.reset();   swingFusionRef.current    = null
    ballDetectorRef.current?.stop();   ballDetectorRef.current   = null
    armedRef.current = false; setArmed(false); setBallPos(null)
    stopRollingRecorder()
    streamRef.current?.getTracks().forEach(t => t.stop())
    audioCtxRef.current?.close()
    streamRef.current = null
    audioCtxRef.current = null
    analyserRef.current = null
    cooldownRef.current = false
    capturingRef.current = false
    recorderReadyRef.current = false
    await start()
  }

  async function flipCamera() {
    const next: 'environment' | 'user' = facingRef.current === 'environment' ? 'user' : 'environment'
    facingRef.current = next
    setFacing(next)
    audioDetectorRef.current?.stop();  audioDetectorRef.current  = null
    swingFusionRef.current?.reset();   swingFusionRef.current    = null
    ballDetectorRef.current?.stop();   ballDetectorRef.current   = null
    armedRef.current = false; setArmed(false); setBallPos(null)
    stopRollingRecorder()
    streamRef.current?.getTracks().forEach(t => t.stop())
    audioCtxRef.current?.close()
    streamRef.current = null
    audioCtxRef.current = null
    analyserRef.current = null
    cooldownRef.current = false
    capturingRef.current = false
    recorderReadyRef.current = false
    await start()
  }

  function startAudio(stream: MediaStream) {
    const ctx = new AudioContext()
    audioCtxRef.current = ctx
    // iOS may create AudioContext in 'suspended' state even after user gesture
    ctx.resume().catch(() => {})
    const src = ctx.createMediaStreamSource(stream)
    const gain = ctx.createGain()
    gain.gain.value = config.micGain
    gainNodeRef.current = gain
    const analyser = ctx.createAnalyser()
    analyser.fftSize = 512
    analyser.smoothingTimeConstant = 0
    src.connect(gain)
    gain.connect(analyser)
    analyserRef.current = analyser

    const detector = new AudioDetector(analyser, {
      audioSpikeRatio:       config.audioSpikeRatio,
      audioBackgroundWindow: config.audioBackgroundWindow,
    })
    detector.onLevelUpdate((pct) => {
      // Peak-hold with exponential decay: snap up instantly, drain ~300 ms.
      // Prevents brief ball-strike spikes (1-2 frames) from being missed by React's render cycle.
      if (pct >= peakLevelRef.current) {
        peakLevelRef.current = pct
      } else {
        peakLevelRef.current = Math.max(pct, peakLevelRef.current * 0.85)
      }
      setLevel(Math.round(peakLevelRef.current))
      setBgLevel(detector.backgroundLevel())
    })
    detector.onImpact((ts, pct) => {
      const fusion = swingFusionRef.current
      if (!fusion) return
      fusion.feedAudioImpact(ts, pct)
      const entry = `${new Date(ts).toLocaleTimeString()} FIRED audio impact (${pct}%)`
      setFusionLog(prev => [...prev.slice(-19), entry])
      traceRecorderRef.current.record({ ts, motionScore: 0, audioLevel: pct, decision: 'audio-impact' })
    })
    audioDetectorRef.current = detector
    detector.start()
  }

  function stopRollingRecorder() {
    if (restartTimerRef.current) { clearTimeout(restartTimerRef.current);  restartTimerRef.current  = null }
    if (rollingIntRef.current)   { clearInterval(rollingIntRef.current);   rollingIntRef.current    = null }
    rollingRecRef.current?.stop()
    rollingRecRef.current = null
  }

  function startRollingRecorder() {
    if (!streamRef.current) return
    const mime = mimeRef.current
    const rec  = new MediaRecorder(streamRef.current, mime ? { mimeType: mime } : undefined)
    // Read back the actual mimeType the browser chose (may differ from what we requested)
    if (rec.mimeType) mimeRef.current = rec.mimeType
    rollingRecRef.current   = rec
    rollingInitRef.current  = null
    rollingChunksRef.current = []

    rec.ondataavailable = (e) => {
      if (!e.data || e.data.size === 0) return
      if (!rollingInitRef.current) { rollingInitRef.current = e.data; return }
      const chunk: Chunk = { data: e.data, ts: Date.now() }
      rollingChunksRef.current.push(chunk)
      if (!capturingRef.current) {
        const cutoff = Date.now() - BUFFER_MS
        rollingChunksRef.current = rollingChunksRef.current.filter(c => c.ts >= cutoff)
      }
    }

    rec.start(CHUNK_MS)
    rollingIntRef.current = setInterval(() => {
      if (rec.state === 'recording') rec.requestData()
    }, CHUNK_MS)
  }

  function trigger(ts?: number) {
    if (!recorderReadyRef.current) return
    cooldownRef.current  = true
    capturingRef.current = true
    setStatus('recording')
    triggerTimeRef.current = ts ?? Date.now()
    const fireEntry = `${new Date(triggerTimeRef.current).toLocaleTimeString()} FIRED swing`
    setFusionLog(prev => [...prev.slice(-19), fireEntry])
    if (restartTimerRef.current) { clearTimeout(restartTimerRef.current); restartTimerRef.current = null }
    postRollTimerRef.current = setTimeout(finalize, POST_ROLL_MS)
  }

  function finalize() {
    const rec = rollingRecRef.current
    if (!rec) return

    // Flush any unflushed data, then stop. All chunks (including any iOS
    // late-fired ondataavailable) arrive before onstop fires.
    if (rec.state === 'recording') rec.requestData()

    rec.addEventListener('stop', () => {
      const triggerTime = triggerTimeRef.current!
      const clipChunks  = rollingChunksRef.current.filter(c => c.ts >= triggerTime - PRE_ROLL_MS)
      const init        = rollingInitRef.current

      capturingRef.current   = false
      triggerTimeRef.current = null
      if (rollingIntRef.current)   { clearInterval(rollingIntRef.current);  rollingIntRef.current  = null }
      if (restartTimerRef.current) { clearTimeout(restartTimerRef.current); restartTimerRef.current = null }
      rollingRecRef.current    = null
      rollingInitRef.current   = null
      rollingChunksRef.current = []

      if (!streamRef.current) { cooldownRef.current = false; return }

      const mime = mimeRef.current || (isIOS ? 'video/mp4' : 'video/webm')

      if (init && clipChunks.length > 0) {
        const ext = mime.includes('mp4') ? 'mp4' : 'webm'
        const processInit = mime.startsWith('video/webm') ? webmPureInit : mp4PureInit
        processInit(init).then(async initData => {
          let blob = new Blob([initData, ...clipChunks.map(c => c.data)], { type: mime })
          if (mime.startsWith('video/webm')) blob = await webmNormalizeTimecodes(blob)
          else if (mime.includes('mp4'))    blob = await mp4NormalizeTimecodes(blob)
          // Store ms from trigger to last chunk so the player can seek via
          // (video.duration - impactMs/1000) — that math works whether or not
          // timecode normalization produced a perfect T=0 at the first frame.
          const impactFromEndMs = Math.round(clipChunks[clipChunks.length - 1].ts - triggerTime)
          const filename = makeFilename(ext, isFrontRef.current ? 'F' : 'D', impactFromEndMs, actualFpsRef.current)
          lastClipBlobRef.current = blob
          setHasLastClip(true)
          saveClip(blob, filename)
          if (capAt10Ref.current) enforceClipCap()
          showReview(blob)
        })
      } else {
        setStatus('listening')
        cooldownRef.current = false
        startRollingRecorder()
      }
    }, { once: true })

    // Small pause so requestData chunk arrives before stop fires
    setTimeout(() => { if (rec.state === 'recording') rec.stop() }, 250)
  }

  function showReview(blob: Blob) {
    const cameraWasRunning = !!streamRef.current
    const rev = reviewRef.current
    if (!rev) {
      if (cameraWasRunning) { setStatus('listening'); cooldownRef.current = false; startRollingRecorder() }
      else { setStatus('idle') }
      return
    }

    const url = URL.createObjectURL(blob)

    let done = false
    const finish = () => {
      if (done) return
      done = true
      if (reviewTimeoutRef.current) { clearTimeout(reviewTimeoutRef.current); reviewTimeoutRef.current = null }
      rev.onended          = null
      rev.oncanplay        = null
      rev.onloadeddata     = null
      rev.onloadedmetadata = null
      rev.onerror          = null
      rev.autoplay         = false
      if (!rev.paused) rev.pause()
      rev.removeAttribute('src')
      rev.load()
      URL.revokeObjectURL(url)
      if (videoRef.current) videoRef.current.style.visibility = ''
      setReviewTap(false)
      if (cameraWasRunning) { setStatus('listening'); cooldownRef.current = false; startRollingRecorder() }
      else { setStatus('idle') }
    }

    if (videoRef.current) videoRef.current.style.visibility = 'hidden'
    setStatus('reviewing')

    rev.onended = finish

    // Seek to the first seekable position — normalizeTimecodes should make
    // this T=0, but this is a safety net in case any offset slips through.
    rev.onloadedmetadata = () => {
      rev.onloadedmetadata = null
      if (rev.seekable.length > 0 && rev.seekable.start(0) > 0.05) {
        rev.currentTime = rev.seekable.start(0)
      }
    }

    // Set playback handlers BEFORE assigning src so events aren't missed
    let played = false
    const tryPlay = () => {
      if (played) return
      played = true
      rev.oncanplay    = null
      rev.onloadeddata = null
      rev.play().catch(() => setTimeout(() =>
        rev.play().catch(() => setReviewTap(true))   // show tap overlay if autoplay blocked
      , 300))
    }
    rev.oncanplay    = tryPlay
    rev.onloadeddata = tryPlay

    rev.onerror = () => {
      setReviewTap(true)
    }

    // Safety net: if neither canplay nor loadeddata fires within 500 ms, force a
    // play attempt anyway — iOS sometimes skips these events on blob URLs.
    setTimeout(() => { if (!played) tryPlay() }, 500)

    rev.muted    = true   // explicit — iOS autoplay requires muted
    rev.autoplay = true
    rev.setAttribute('playsinline', '')
    rev.src = url
    rev.load()
    reviewTimeoutRef.current = setTimeout(finish, PRE_ROLL_MS + POST_ROLL_MS + 5000)
  }

  // ── Clear all clips ─────────────────────────────────────────────────────────

  async function clearAllClips() {
    if (clearStatus === 'clearing') return
    setClearStatus('clearing')
    setClearCount(0)
    let count = 0
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const root = await (navigator.storage as any).getDirectory()
      const toDelete: string[] = []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const [name, handle] of (root as any).entries()) {
        if (handle.kind === 'file' && /^\d{8}_\d{6}_\d+_[FD](?:_\d+){0,2}\.(mp4|webm)$/.test(name)) {
          toDelete.push(name)
        }
      }
      for (const name of toDelete) {
        await root.removeEntry(name)
        count++
      }
    } catch { /* non-fatal — partial delete is still progress */ }
    setClearCount(count)
    setClearStatus('done')
    setOpfsLastClip(null)
    setHasLastClip(false)
    lastClipBlobRef.current = null
    setTimeout(() => setClearStatus(null), 4000)
  }

  async function deleteLastClip() {
    flash('delete-clip')
    lastClipBlobRef.current = null
    setHasLastClip(false)
    if (opfsLastClip) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const root = await (navigator.storage as any).getDirectory()
        await root.removeEntry(opfsLastClip)
        const names: string[] = []
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        for await (const [name, handle] of (root as any).entries()) {
          if (handle.kind === 'file' && /^\d{8}_\d{6}_\d+_[FD](?:_\d+){0,2}\.(mp4|webm)$/.test(name)) {
            names.push(name)
          }
        }
        names.sort()
        setOpfsLastClip(names.length > 0 ? names[names.length - 1] : null)
      } catch {
        setOpfsLastClip(null)
      }
    }
  }

  async function enforceClipCap() {
    if (!hasOpfs) return
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const root = await (navigator.storage as any).getDirectory()
      const clips: string[] = []
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for await (const [name, handle] of (root as any).entries()) {
        if (handle.kind === 'file' && /^\d{8}_\d{6}_\d+_[FD](?:_\d+){0,2}\.(mp4|webm)$/.test(name)) {
          clips.push(name)
        }
      }
      clips.sort() // lexicographic = chronological (YYYYMMDD_HHMMSS prefix)
      while (clips.length > 10) {
        await root.removeEntry(clips.shift()!)
      }
    } catch { /* silent */ }
  }

  // ── Auto-calibrate ──────────────────────────────────────────────────────────

  function startCalibrate() {
    calibCancelRef.current = false
    setCalibPhase('waiting')
    setCalibStatus('Place ball near the ROI box, then tap Continue')
  }

  function cancelCalibrate() {
    calibCancelRef.current = true
    setCalibPhase(null)
    setCalibStatus('')
  }

  async function continueCalibrate() {
    const clamp01 = (v: number, max: number) => Math.max(0, Math.min(max, v))

    // ── Ensure ball detection is running at the most permissive threshold ──
    setCalibPhase('ball')
    if (!ballDetectorRef.current && videoRef.current) {
      setConfig(prev => ({ ...prev, ballDetectionEnabled: true }))
      const bd = new BallDetector({
        brightnessThreshold: 20,
        minBlobPixels:       configRef.current.ballMinPixels,
        maxBlobPixels:       configRef.current.ballMaxPixels,
        everyNthFrame:       2,
      })
      bd.onBallDetected(pos => { armedRef.current = true;  setArmed(true);  setBallPos(pos) })
      bd.onBallLost(()    => { armedRef.current = false; setArmed(false); setBallPos(null) })
      bd.start(videoRef.current, () => roiRef.current)
      ballDetectorRef.current = bd
    } else {
      ballDetectorRef.current?.updateConfig({ brightnessThreshold: 20 })
      setConfig(prev => ({ ...prev, ballBrightnessThreshold: 20 }))
    }

    // ── Phase 0: scan ROI position to locate ball ──────────────────────────
    setCalibStatus('Scanning for ball…')
    await sleep(500)   // let detector stabilise at threshold 20

    let ballFound = ballDetectorRef.current?.currentPosition() !== null

    if (!ballFound) {
      const startRoi = roiRef.current
      // Front view scans X; DTL scans Y
      const scanAxis  = isFrontRef.current ? 'x' : 'y'
      const sizeKey   = scanAxis === 'x' ? 'w' : 'h'
      const maxOffset = 1 - startRoi[sizeKey]   // can't go past frame edge

      const offsets: number[] = []
      for (let step = 1; step <= 6; step++) {
        offsets.push( step * 0.03)
        offsets.push(-step * 0.03)
      }

      for (const offset of offsets) {
        if (calibCancelRef.current) return
        const newVal = clamp01(startRoi[scanAxis] + offset, maxOffset)
        const newRoi = { ...startRoi, [scanAxis]: newVal }
        setRoi(newRoi)
        await sleep(300)
        if (ballDetectorRef.current?.currentPosition() !== null) { ballFound = true; break }
      }

      // If still not found, restore original ROI position
      if (!ballFound) setRoi(startRoi)
    }

    if (calibCancelRef.current) return

    if (ballFound) {
      // Re-centre ROI on detected ball position
      const pos = ballDetectorRef.current!.currentPosition()!
      const r   = roiRef.current
      setRoi({
        ...r,
        x: clamp01(pos.nx - r.w / 2, 1 - r.w),
        y: clamp01(pos.ny - r.h / 2, 1 - r.h),
      })
      await sleep(200)
    } else {
      setCalibStatus('Ball not found — skipping threshold calibration')
      await sleep(1500)
    }

    if (calibCancelRef.current) return

    // ── Phase 1: sweep ball brightness threshold ───────────────────────────
    let bestThreshold = 20
    if (ballFound) {
      setCalibStatus('Finding threshold…')
      for (let t = 20; t <= 80; t += 5) {
        if (calibCancelRef.current) return
        setConfig(prev => ({ ...prev, ballBrightnessThreshold: t }))
        ballDetectorRef.current?.updateConfig({ brightnessThreshold: t })
        await sleep(350)
        if (ballDetectorRef.current?.currentPosition() !== null) {
          bestThreshold = t
        } else if (t > 20) {
          break
        }
      }
      // Apply and re-confirm
      setConfig(prev => ({ ...prev, ballBrightnessThreshold: bestThreshold }))
      ballDetectorRef.current?.updateConfig({ brightnessThreshold: bestThreshold })
    }

    if (calibCancelRef.current) return

    // ── Phase 2: ramp mic gain until background is in target range ─────────
    setCalibPhase('mic')

    const TARGET_LOW  = 10
    const TARGET_HIGH = 25
    let gain = 1

    setConfig(prev => ({ ...prev, micGain: gain }))
    if (gainNodeRef.current) gainNodeRef.current.gain.value = gain

    const sampleBackground = async (): Promise<number> => {
      const samples: number[] = []
      const t0 = Date.now()
      while (Date.now() - t0 < 500) {
        samples.push(peakLevelRef.current)
        await sleep(50)
        if (calibCancelRef.current) return 0
      }
      samples.sort((a, b) => a - b)
      return samples[Math.floor(samples.length / 2)]
    }

    for (let attempt = 0; attempt < 12; attempt++) {
      if (calibCancelRef.current) return
      const bg = await sampleBackground()
      if (calibCancelRef.current) return
      if (bg >= TARGET_LOW && bg <= TARGET_HIGH) break
      if (bg < TARGET_LOW) {
        gain = Math.min(10, gain + 1)
        setCalibStatus(`Mic too quiet (${bg}%) — boosting…`)
      } else {
        gain = Math.max(1, gain - 0.5)
        setCalibStatus(`Mic too loud (${bg}%) — reducing…`)
      }
      setConfig(prev => ({ ...prev, micGain: gain }))
      if (gainNodeRef.current) gainNodeRef.current.gain.value = gain
    }

    if (calibCancelRef.current) return

    // Derive spike ratio from final background sample
    const finalBg = await sampleBackground()
    const spikeRatio = finalBg < 15 ? 2.0 : finalBg < 25 ? 2.5 : 3.0
    setConfig(prev => ({ ...prev, audioSpikeRatio: spikeRatio }))
    audioDetectorRef.current?.updateConfig({ audioSpikeRatio: spikeRatio })

    // ── Done ───────────────────────────────────────────────────────────────
    const ballPart  = ballFound ? ` · Ball thr ${bestThreshold}` : ''
    const gainFixed = Number.isInteger(gain) ? `${gain}` : gain.toFixed(1)
    setCalibPhase('done')
    setCalibStatus(`Done — Mic ${gainFixed}× · Ratio ${spikeRatio}${ballPart}`)
    await sleep(3000)
    if (!calibCancelRef.current) setCalibPhase(null)
  }

  // ────────────────────────────────────────────────────────────────────────────

  function teardown() {
    if (postRollTimerRef.current) clearTimeout(postRollTimerRef.current)
    if (reviewTimeoutRef.current) clearTimeout(reviewTimeoutRef.current)
    audioDetectorRef.current?.stop();  audioDetectorRef.current  = null
    swingFusionRef.current?.reset();   swingFusionRef.current    = null
    ballDetectorRef.current?.stop();   ballDetectorRef.current   = null
    armedRef.current = false
    stopRollingRecorder()
    streamRef.current?.getTracks().forEach(t => t.stop())
    audioCtxRef.current?.close()
    streamRef.current    = null
    audioCtxRef.current  = null
    analyserRef.current  = null
    cooldownRef.current  = false
    capturingRef.current = false
    triggerTimeRef.current   = null
    rollingInitRef.current   = null
    rollingChunksRef.current = []
    setCameraActive(false)
    setStatus('idle')
    setReviewTap(false)
    setLevel(0)
    peakLevelRef.current = 0
    setArmed(false)
    setBallPos(null)
    setZoomLevels([])
  }

  const active = status === 'listening' || status === 'recording' || status === 'reviewing'
  const [showHelp, setShowHelp] = useState(false)

  return (
    <div className="min-h-screen bg-gray-950 text-gray-100 flex flex-col items-center p-4 gap-6">

      {/* ── In-app help overlay ── */}
      {showHelp && (
        <div
          className="fixed inset-0 bg-black/80 flex items-start justify-center overflow-y-auto"
          style={{ zIndex: 100 }}
          onClick={() => setShowHelp(false)}
        >
          <div
            className="relative bg-gray-900 rounded-2xl m-4 p-6 max-w-2xl w-full text-sm text-gray-200 flex flex-col gap-5"
            onClick={e => e.stopPropagation()}
          >
            <button
              onClick={() => setShowHelp(false)}
              className="absolute top-4 right-4 w-8 h-8 rounded-full bg-gray-700 hover:bg-gray-600 flex items-center justify-center text-gray-300 text-lg cursor-pointer"
              aria-label="Close help"
            >✕</button>

            <h2 className="text-xl font-semibold text-white">How to use Create Videos</h2>

            {/* Getting started */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Getting started</h3>
              <ol className="list-decimal list-inside flex flex-col gap-1 text-gray-300 leading-relaxed">
                <li>Tap <strong className="text-white">Start Camera</strong> and grant camera + microphone permission.</li>
                <li>Point the phone at your swing area so the ball is visible.</li>
                <li><strong className="text-white">Draw a box</strong> around the ball position by dragging on the video — keep it tight.</li>
                <li>Take your swing — a clip saves automatically when the impact sound is detected.</li>
                <li>The clip plays back immediately. Tap <strong className="text-white">⌂ Home</strong> → <strong className="text-white">Analyze My Swing</strong> to review it.</li>
              </ol>
              <p className="text-gray-400 text-xs leading-relaxed mt-1">For fewer false saves, enable <strong className="text-white">Require ball in ROI</strong> — the app will only save when a ball is visible in the box at the time of impact. See Ball Detection below.</p>
            </section>

            {/* Replay & Delete */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Replay & Delete buttons</h3>
              <div className="flex flex-col gap-2">
                {[
                  ['↺  Replay', 'Appears in the header once a clip exists. Tap to play back the most recent clip. The button pulses green while loading a clip from storage, then goes frosted-glass during playback.'],
                  ['🗑  Delete', 'Appears next to Replay. Tap to permanently delete the most recent clip. The button flashes ✓ to confirm. If additional clips remain on the device the next most recent clip becomes available immediately.'],
                ].map(([name, desc]) => (
                  <div key={name}>
                    <p className="text-white font-medium">{name}</p>
                    <p className="text-gray-400 text-xs leading-relaxed">{desc}</p>
                  </div>
                ))}
              </div>
            </section>

            {/* Status badges */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Status badges (top-left of video)</h3>
              <div className="flex flex-col gap-1.5">
                {[
                  ['🟢 Listening',      'Ready — watching for an impact sound'],
                  ['🔴 Recording',      'Impact detected — capturing post-roll footage'],
                  ['🔵 Review · Saved', 'Playing back the just-saved clip'],
                ].map(([badge, desc]) => (
                  <div key={badge} className="flex gap-2">
                    <span className="text-white w-36 shrink-0">{badge}</span>
                    <span className="text-gray-400">{desc}</span>
                  </div>
                ))}
                <p className="text-gray-500 text-xs mt-1">When ball detection is on, a second badge appears below Listening:</p>
                {[
                  ['● Armed',           'Ball is visible in the ROI — a clip will save on next impact'],
                  ['● Waiting for ball','No ball detected yet — impact sound alone will not save a clip'],
                ].map(([badge, desc]) => (
                  <div key={badge} className="flex gap-2">
                    <span className="text-white w-36 shrink-0">{badge}</span>
                    <span className="text-gray-400">{desc}</span>
                  </div>
                ))}
              </div>
            </section>

            {/* ROI box */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">The ROI box (white rectangle)</h3>
              <p className="text-gray-300 leading-relaxed">The white rectangle is the <strong className="text-white">Region of Interest</strong> — the area the ball detector watches. Position it tightly around where the ball sits at address.</p>
              <ul className="list-disc list-inside flex flex-col gap-1 text-gray-300 leading-relaxed">
                <li><strong className="text-white">Draw new box</strong> — drag anywhere on the video from scratch</li>
                <li><strong className="text-white">Move box</strong> — tap and drag from inside the box</li>
                <li><strong className="text-white">Resize</strong> — drag any of the 8 white circular handles</li>
                <li><strong className="text-white">Reset box</strong> button — returns to the default center position</li>
                <li>When a ball is detected, a <strong className="text-white">green crosshair and circle</strong> appear on its position inside the box</li>
                <li>Box position is saved and restored automatically</li>
              </ul>
            </section>

            {/* Trigger logic */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">When does a clip save?</h3>
              <p className="text-gray-300 leading-relaxed font-medium">Audio-only mode (default):</p>
              <p className="text-gray-300 leading-relaxed">A clip saves whenever a sharp impact sound — much louder than the background — is detected. Simple and reliable in quiet environments.</p>
              <p className="text-gray-300 leading-relaxed font-medium mt-1">With ball detection enabled:</p>
              <p className="text-gray-300 leading-relaxed">A clip only saves when <strong className="text-white">both</strong> conditions are true:</p>
              <ol className="list-decimal list-inside flex flex-col gap-1 text-gray-300 leading-relaxed">
                <li>A golf ball is visible in the ROI (<strong className="text-white">Armed</strong> badge is showing)</li>
                <li>An audio impact fires</li>
              </ol>
              <p className="text-gray-400 text-xs leading-relaxed mt-1">This prevents false saves from background noise, clapping, or any loud sound when no ball is present. A 7-second cooldown prevents multiple clips from a single swing.</p>
            </section>

            {/* Ball detection */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Ball detection</h3>
              <div className="flex flex-col gap-2">
                {[
                  ['Require ball in ROI', 'Master toggle. When checked, the app watches the ROI box every frame for a white golf ball. A clip only saves when the ball is confirmed visible (Armed) at the time of impact. Off by default.'],
                  ['Ball threshold (↑ stricter)', 'How much brighter than its background the ball must appear. Higher = stricter — only a clearly bright white ball triggers Armed. Lower = more permissive — detects dimmer balls but may false-trigger on bright grass or mats. If Armed stays on without a ball present, raise the threshold. If the ball is in the ROI but Armed never shows, lower it.'],
                  ['Show ball detector view', 'Opens a small draggable window on the video showing exactly what the detector sees: bright areas are highlighted orange-red, the detected ball is circled in green, and a stats bar at the bottom shows mean brightness, threshold, and blob size. Drag the "⠿ Ball View" title bar to move it anywhere on the screen. Use this to tune Ball threshold — you want the ball to light up orange-red while the background stays dim.'],
                  ['Auto-Cal', 'Visible during Listening when ball detection is on. Guides a two-step automatic calibration: place the ball near the ROI box, tap Continue, and the app scans for the ball, re-centers the ROI on it, and sweeps the threshold to find the highest value that still detects the ball. It then ramps the Mic boost until background noise sits in the ideal range. Tap Cancel at any time to abort.'],
                ].map(([name, desc]) => (
                  <div key={name}>
                    <p className="text-white font-medium">{name}</p>
                    <p className="text-gray-400 text-xs leading-relaxed">{desc}</p>
                  </div>
                ))}
              </div>
            </section>

            {/* Profiles */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Profiles</h3>
              <p className="text-gray-300 leading-relaxed">Six named profiles let you save and restore complete camera setups: <strong className="text-white">Front, DTL, Diag, Front-2, DTL-2, Diag-2</strong>. Each profile stores the ROI position, audio sensitivity, mic boost, ball detection settings, and all other configuration.</p>
              <ul className="list-disc list-inside flex flex-col gap-1 text-gray-300 leading-relaxed">
                <li>Tap <strong className="text-white">Save [name]</strong> to capture the current settings — button flashes ✓ Saved to confirm</li>
                <li>Tap <strong className="text-white">Load [name]</strong> to restore a saved profile — dimmed until a profile has been saved for that slot</li>
                <li>Profiles survive page reloads and can be loaded before or after starting the camera</li>
                <li>Use the numbered slots (Front-2, DTL-2, Diag-2) for alternate setups — different distances, lighting, or courses</li>
              </ul>
            </section>

            {/* Controls */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Other controls</h3>
              <div className="flex flex-col gap-2">
                {[
                  ['Audio sensitivity', 'How much louder than background a sound must be to count as an impact. Higher = only loud sharp strikes; lower = lighter contact also triggers. Default 2.5×.'],
                  ['Mic boost', 'Amplifies the microphone signal before the spike detector sees it (1–10×). Increase it in noisy outdoor environments or when the camera is far from the impact zone. Auto-Cal sets this automatically.'],
                  ['Front / Down the line', 'Checked = front/face-on view, filenames end in _F. Unchecked = down-the-line, filenames end in _D.'],
                  ['Cap clips at 10', 'When checked, automatically deletes the oldest clip whenever a new one is saved, keeping on-device storage to 10 clips maximum.'],
                  ['↕ Portrait / ↔ Landscape', 'Toggles the camera between portrait (9:16) and landscape (16:9) aspect ratio. If the camera is already running it restarts automatically at the new orientation.'],
                  ['Zoom (bottom of video)', 'Zoom preset buttons appear at the bottom of the live video on devices that support camera zoom. Tap 0.5× for the ultra-wide lens on Pro phones, or higher values to frame a tighter shot. The selected level is saved and restored automatically.'],
                  ['Flip camera', 'Icon at the top-right of the video (visible when Listening) — switches between front and rear camera.'],
                  ['Reset box', 'Returns the ROI box to the default position — lower-left of frame, sized for a typical ball-at-address setup.'],
                ].map(([name, desc]) => (
                  <div key={name}>
                    <p className="text-white font-medium">{name}</p>
                    <p className="text-gray-400 text-xs leading-relaxed">{desc}</p>
                  </div>
                ))}
              </div>
            </section>

            {/* Debug panel */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">Debug panel</h3>
              <p className="text-gray-300 leading-relaxed">Tap <strong className="text-white">Debug</strong> to show a live audio level meter and a rolling log of the last 20 trigger decisions (FIRED / rejected: cooldown / audio only).</p>
            </section>

            {/* File names */}
            <section className="flex flex-col gap-2">
              <h3 className="font-semibold text-green-400">File names</h3>
              <p className="text-gray-300 leading-relaxed">Files are saved as <span className="font-mono text-green-300 text-xs">YYYYMMDD_HHMMSS_count_F_2250_30.mp4</span> (or <span className="font-mono text-green-300 text-xs">_D_…</span>). The second-to-last number is the impact time in milliseconds from the end of the clip; the last number is the recorded frame rate. On iPhone 15 Pro or newer, the app automatically requests 120 fps from the camera — the player's Speed buttons and frame-step precision will reflect the actual recorded rate. The count resets each day. All clips are saved automatically to the browser's private storage (OPFS) and accessible from the My Clips browser on the home screen.</p>
            </section>


            <button
              onClick={() => setShowHelp(false)}
              className="mt-2 px-6 py-2.5 rounded-xl bg-green-400 hover:bg-green-300 text-black font-semibold active:scale-95 transition-all cursor-pointer self-center"
            >
              Got it
            </button>
          </div>
        </div>
      )}

      <div className="flex items-center gap-3 w-full max-w-2xl">
        <button
          onClick={() => { teardown(); navigate('/') }}
          className="w-12 h-12 shrink-0 rounded-full bg-gray-700 hover:bg-gray-600 flex items-center justify-center"
          title="Home"
        >⌂</button>
        <h1 className="text-3xl font-semibold tracking-tight min-w-0 truncate">Create Videos</h1>
        {(hasLastClip || !!opfsLastClip) && status !== 'recording' && (
          <div className="flex gap-2 shrink-0">
            <button
              onClick={deleteLastClip}
              disabled={status === 'reviewing' || fetchingClip}
              className={`h-16 w-32 rounded-2xl flex items-center justify-center text-white text-3xl transition-colors disabled:opacity-30 disabled:cursor-default cursor-pointer ${flashedBtn === 'delete-clip' ? 'bg-red-600' : 'bg-gray-700 hover:bg-red-700'}`}
              title="Delete last clip"
            >{flashedBtn === 'delete-clip' ? '✓' : '🗑'}</button>
            <button
              onClick={async () => {
                if (status === 'reviewing' || fetchingClip) return
                if (lastClipBlobRef.current) {
                  stopRollingRecorder()
                  showReview(lastClipBlobRef.current)
                } else if (opfsLastClip) {
                  setFetchingClip(true)
                  try {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any
                    const root = await (navigator.storage as any).getDirectory()
                    const fh = await root.getFileHandle(opfsLastClip)
                    const file = await fh.getFile()
                    stopRollingRecorder()
                    showReview(file)
                  } catch { /* non-fatal — file may have been removed externally */ } finally {
                    setFetchingClip(false)
                  }
                }
              }}
              disabled={status === 'reviewing' || fetchingClip}
              className={`h-16 w-32 rounded-2xl flex items-center justify-center text-white text-3xl transition-colors ${fetchingClip ? 'bg-green-700 animate-pulse cursor-not-allowed' : status === 'reviewing' ? 'bg-white/10 backdrop-blur-sm cursor-not-allowed' : 'bg-gray-700 hover:bg-gray-600'}`}
              title={fetchingClip ? 'Loading…' : status === 'reviewing' ? 'Replaying…' : 'Replay last clip'}
            >↺</button>
          </div>
        )}
        <button
          onClick={() => setShowHelp(true)}
          className="w-12 h-12 shrink-0 rounded-full bg-gray-700 hover:bg-gray-600 flex items-center justify-center text-gray-300 font-semibold cursor-pointer"
          title="Help"
        >?</button>
      </div>

      <div className={`bg-black rounded-xl overflow-hidden relative ${
        cameraOrientation === 'portrait'
          ? 'w-full max-w-xs aspect-[9/16]'
          : 'w-full max-w-2xl aspect-video'
      }`}>
        <video
          ref={videoRef}
          className="absolute inset-0 w-full h-full object-cover"
          style={{ zIndex: status === 'reviewing' ? 0 : 1 }}
          playsInline muted
        />
        <video
          ref={reviewRef}
          className="absolute inset-0 w-full h-full object-cover"
          style={{ zIndex: status === 'reviewing' ? 1 : 0 }}
          playsInline muted
        />

        {/* ROI drawing overlay — zIndex 3, above status overlays */}
        <RoiOverlay
          roi={roi}
          onRoiChange={setRoi}
          fitInfo={fitInfo}
          active={status === 'listening'}
          ballPos={config.ballDetectionEnabled ? ballPos : null}
        />

        {/* Debug panel — zIndex 4 */}
        {debugOpen && (
          <DebugPanel
            audioLevel={level}
            config={config}
            fusionLog={fusionLog}
          />
        )}

        {/* overlay layer — zIndex 5, above ROI canvas (3) and DebugPanel (4) so status badges
             and flip button remain tappable. Parent has pointerEvents:none so it doesn't
             block ROI drawing; each interactive child re-enables it individually. */}
        <div className="absolute inset-0" style={{ zIndex: 5, pointerEvents: 'none' }}>
          {!active && (
            <div className="absolute inset-0 flex items-center justify-center bg-black/70" style={{ pointerEvents: 'auto' }}>
              <p className="text-gray-500">Camera off</p>
            </div>
          )}
          {status === 'recording' && (
            <div className="absolute top-3 left-3 flex items-center gap-2 bg-black/50 rounded-full px-3 py-1">
              <div className="w-2.5 h-2.5 rounded-full bg-red-500 animate-pulse" />
              <span className="text-white text-sm font-medium">Recording</span>
            </div>
          )}
          {status === 'listening' && (
            <div className="absolute top-3 left-3 flex items-center gap-2 bg-black/50 rounded-full px-3 py-1">
              <div className="w-2.5 h-2.5 rounded-full bg-green-400" />
              <span className="text-white text-sm font-medium">Listening</span>
            </div>
          )}
          {status === 'listening' && config.ballDetectionEnabled && (
            <div className="absolute top-11 left-3 flex items-center gap-2 bg-black/50 rounded-full px-3 py-1">
              <div className={`w-2 h-2 rounded-full ${armed ? 'bg-green-400' : 'bg-yellow-400'}`} />
              <span className="text-white text-sm font-medium">{armed ? 'Armed' : 'Waiting for ball'}</span>
            </div>
          )}
          {status === 'reviewing' && (
            <div className="absolute top-3 left-3 flex items-center gap-2 bg-black/50 rounded-full px-3 py-1">
              <div className="w-2.5 h-2.5 rounded-full bg-blue-400" />
              <span className="text-white text-sm font-medium">Review · Saved ✓</span>
            </div>
          )}
          {status === 'reviewing' && reviewTap && (
            <button
              className="absolute inset-0 flex items-center justify-center"
              style={{ pointerEvents: 'auto', background: 'transparent' }}
              onClick={() => {
                setReviewTap(false)
                reviewRef.current?.play().catch(() => {})
              }}
            >
              <div className="w-20 h-20 rounded-full bg-black/50 flex items-center justify-center">
                <svg width="36" height="36" viewBox="0 0 24 24" fill="white"><polygon points="5,3 19,12 5,21"/></svg>
              </div>
            </button>
          )}
          {status === 'listening' && (
            <button
              onClick={flipCamera}
              className="absolute top-3 right-3 w-9 h-9 rounded-full bg-black/50 hover:bg-black/70 flex items-center justify-center transition-colors cursor-pointer"
              style={{ pointerEvents: 'auto' }}
              title={facing === 'environment' ? 'Switch to front camera' : 'Switch to back camera'}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/>
                <path d="M16 3l-4 4-4-4"/>
                <circle cx="12" cy="13" r="3"/>
              </svg>
            </button>
          )}
          {(status === 'listening' || status === 'recording') && zoomLevels.length > 0 && (
            <div
              className="absolute bottom-3 left-1/2 -translate-x-1/2 flex gap-1.5"
              style={{ pointerEvents: 'auto' }}
            >
              {zoomLevels.map(level => (
                <button
                  key={level}
                  onClick={() => { setZoom(level); applyZoom(level) }}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold transition-colors cursor-pointer ${
                    zoom === level
                      ? 'bg-yellow-400 text-black'
                      : 'bg-black/50 text-white hover:bg-black/70'
                  }`}
                >
                  {level}×
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Ball detector debug view — zIndex 6, draggable */}
        {config.ballDetectionEnabled && active && ballDebugOpen && (
          <div
            className="absolute rounded-md overflow-hidden"
            style={{ zIndex: 6, left: debugPos.x, top: debugPos.y, boxShadow: '0 2px 8px rgba(0,0,0,0.6)' }}
          >
            <div
              className="bg-gray-900/90 text-gray-300 text-xs px-2 py-0.5 flex items-center gap-1 select-none"
              style={{ cursor: 'move', touchAction: 'none' }}
              onPointerDown={(e) => {
                e.currentTarget.setPointerCapture(e.pointerId)
                debugDragRef.current = { startX: e.clientX, startY: e.clientY, origX: debugPos.x, origY: debugPos.y }
              }}
              onPointerMove={(e) => {
                if (!debugDragRef.current) return
                const { startX, startY, origX, origY } = debugDragRef.current
                setDebugPos({ x: origX + e.clientX - startX, y: origY + e.clientY - startY })
              }}
              onPointerUp={() => { debugDragRef.current = null }}
              onPointerCancel={() => { debugDragRef.current = null }}
            >
              ⠿ Ball View
            </div>
            <canvas
              ref={ballDebugCanvasRef}
              width={128}
              height={128}
              style={{ display: 'block', width: 192, height: 192, imageRendering: 'pixelated' }}
            />
          </div>
        )}
      </div>

      {error && (
        <div className="w-full max-w-2xl">
          {error === 'denied' ? (
            <div className="bg-gray-800 rounded-xl p-5 flex flex-col gap-3">
              <p className="text-red-400 font-semibold">Camera &amp; microphone access blocked</p>
              {isIOS ? (
                <div className="flex flex-col gap-4 text-sm text-gray-300">
                  <p className="text-gray-500 text-xs">Detected browser: iOS {iosBrowser.charAt(0).toUpperCase() + iosBrowser.slice(1)}</p>

                  {iosBrowser === 'chrome' && <>
                    <div className="bg-gray-700/50 rounded-lg p-3">
                      <p className="text-green-400 font-medium mb-1.5">Fix for this site (try this first):</p>
                      <ol className="flex flex-col gap-1 list-decimal list-inside leading-relaxed">
                        <li>Tap the <strong className="text-white">lock icon</strong> in Chrome's address bar</li>
                        <li>Tap <strong className="text-white">Website settings</strong></li>
                        <li>Set <strong className="text-white">Camera</strong> and <strong className="text-white">Microphone</strong> to <strong className="text-white">Allow</strong></li>
                        <li>Return here and tap <strong className="text-white">Start Camera</strong></li>
                      </ol>
                    </div>
                    <div>
                      <p className="text-gray-400 mb-1.5">Or via iOS Settings:</p>
                      <ol className="flex flex-col gap-1 list-decimal list-inside leading-relaxed">
                        <li>Open <strong className="text-white">Settings</strong> → scroll to <strong className="text-white">Chrome</strong></li>
                        <li>Enable <strong className="text-white">Camera</strong> and <strong className="text-white">Microphone</strong></li>
                        <li>Return to Chrome and tap <strong className="text-white">Start Camera</strong></li>
                      </ol>
                    </div>
                  </>}

                  {iosBrowser === 'safari' && <>
                    <div className="bg-gray-700/50 rounded-lg p-3">
                      <p className="text-green-400 font-medium mb-1.5">Fix for this site (try this first):</p>
                      <ol className="flex flex-col gap-1 list-decimal list-inside leading-relaxed">
                        <li>Tap <strong className="text-white">AA</strong> in Safari's address bar</li>
                        <li>Tap <strong className="text-white">Website Settings</strong></li>
                        <li>Set <strong className="text-white">Camera</strong> and <strong className="text-white">Microphone</strong> to <strong className="text-white">Allow</strong></li>
                        <li>Tap <strong className="text-white">Done</strong>, then tap <strong className="text-white">Start Camera</strong></li>
                      </ol>
                    </div>
                    <div>
                      <p className="text-gray-400 mb-1.5">Or via iOS Settings:</p>
                      <ol className="flex flex-col gap-1 list-decimal list-inside leading-relaxed">
                        <li>Open <strong className="text-white">Settings</strong> → <strong className="text-white">Apps</strong> → <strong className="text-white">Safari</strong></li>
                        <li>Tap <strong className="text-white">Settings for Websites</strong></li>
                        <li>Set <strong className="text-white">Camera</strong> and <strong className="text-white">Microphone</strong> to <strong className="text-white">Allow</strong></li>
                        <li>Return here and tap <strong className="text-white">Start Camera</strong></li>
                      </ol>
                    </div>
                  </>}

                  {(iosBrowser === 'firefox' || iosBrowser === 'edge') && <>
                    <div className="bg-gray-700/50 rounded-lg p-3">
                      <p className="text-green-400 font-medium mb-1.5">Via iOS Settings:</p>
                      <ol className="flex flex-col gap-1 list-decimal list-inside leading-relaxed">
                        <li>Open <strong className="text-white">Settings</strong> → scroll to <strong className="text-white">{iosBrowser === 'firefox' ? 'Firefox' : 'Edge'}</strong></li>
                        <li>Enable <strong className="text-white">Camera</strong> and <strong className="text-white">Microphone</strong></li>
                        <li>Return here and tap <strong className="text-white">Start Camera</strong></li>
                      </ol>
                    </div>
                  </>}
                </div>
              ) : (
                <p className="text-gray-300 text-sm">
                  Click the lock or camera icon in the browser address bar, allow camera and microphone for this site, then tap <strong>Start Camera</strong> again.
                </p>
              )}
            </div>
          ) : (
            <p className="text-red-400 text-sm text-center">{error}</p>
          )}
        </div>
      )}

      {active && (
        <div className="w-full max-w-2xl flex flex-col gap-3">
          {/* Audio level bar */}
          <div className="flex items-center gap-3">
            <span className="text-gray-400 text-sm w-20 shrink-0">Audio</span>
            <div className="flex-1 h-3 relative">
              <div className="absolute inset-0 bg-gray-800 rounded-full overflow-hidden">
                <div
                  className="h-full rounded-full"
                  style={{ width: `${level}%`, backgroundColor: '#22c55e' }}
                />
              </div>
              <div
                className="absolute top-0 h-full w-0.5 bg-yellow-400 rounded-full"
                style={{ left: `${Math.min(99, Math.max(bgLevel, 1) * config.audioSpikeRatio)}%`, transform: 'translateX(-50%)' }}
              />
            </div>
            <span className="text-gray-500 text-sm w-10 text-right">{level}%</span>
          </div>

          {/* Mic boost slider */}
          <div className="flex items-center gap-3">
            <span className="text-gray-400 text-sm w-20 shrink-0">Mic boost</span>
            <input
              type="range" min={1} max={10} step={0.5} value={config.micGain}
              onChange={e => {
                const v = Number(e.target.value)
                setConfig(prev => ({ ...prev, micGain: v }))
                if (gainNodeRef.current) gainNodeRef.current.gain.value = v
              }}
              className="flex-1 accent-green-400"
            />
            <span className="text-gray-500 text-sm w-10 text-right">{config.micGain}×</span>
          </div>

          {/* Audio sensitivity slider */}
          <div className="flex items-center gap-3">
            <span className="text-gray-400 text-sm w-20 shrink-0">Audio sens.</span>
            <input
              type="range" min={1.2} max={6} step={0.1} value={config.audioSpikeRatio}
              onChange={e => {
                const v = Number(e.target.value)
                setConfig(prev => ({ ...prev, audioSpikeRatio: v }))
                audioDetectorRef.current?.updateConfig({ audioSpikeRatio: v })
              }}
              className="flex-1 accent-green-400"
            />
            <span className="text-gray-500 text-sm w-10 text-right">{config.audioSpikeRatio.toFixed(1)}×</span>
          </div>

          {/* Fusion window slider */}
          <div className="flex items-center gap-3">
            <span className="text-gray-400 text-sm w-20 shrink-0">Window</span>
            <input
              type="range" min={100} max={800} step={50} value={config.fusionWindowMs}
              onChange={e => {
                const v = Number(e.target.value)
                setConfig(prev => ({ ...prev, fusionWindowMs: v }))
                swingFusionRef.current?.updateConfig({ fusionWindowMs: v })
              }}
              className="flex-1 accent-blue-400"
            />
            <span className="text-gray-500 text-sm w-12 text-right">{config.fusionWindowMs} ms</span>
          </div>

          {/* Cooldown slider */}
          <div className="flex items-center gap-3">
            <span className="text-gray-400 text-sm w-20 shrink-0">Cooldown</span>
            <input
              type="range" min={3000} max={15000} step={1000} value={config.cooldownMs}
              onChange={e => {
                const v = Number(e.target.value)
                setConfig(prev => ({ ...prev, cooldownMs: v }))
                swingFusionRef.current?.updateConfig({ cooldownMs: v })
              }}
              className="flex-1 accent-orange-400"
            />
            <span className="text-gray-500 text-sm w-10 text-right">{config.cooldownMs / 1000}s</span>
          </div>

          {/* Ball detection toggle + sensitivity */}
          <label className="flex items-center gap-2 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={config.ballDetectionEnabled}
              onChange={e => {
                const v = e.target.checked
                setConfig(prev => ({ ...prev, ballDetectionEnabled: v }))
                if (!v) {
                  ballDetectorRef.current?.stop()
                  ballDetectorRef.current = null
                  armedRef.current = false; setArmed(false); setBallPos(null)
                } else if (videoRef.current) {
                  const bd = new BallDetector({
                    brightnessThreshold: config.ballBrightnessThreshold,
                    minBlobPixels: config.ballMinPixels,
                    maxBlobPixels: config.ballMaxPixels,
                    everyNthFrame: 2,
                  })
                  bd.onBallDetected(pos => { armedRef.current = true;  setArmed(true);  setBallPos(pos) })
                  bd.onBallLost(()    => { armedRef.current = false; setArmed(false); setBallPos(null) })
                  bd.start(videoRef.current, () => roiRef.current)
                  ballDetectorRef.current = bd
                }
              }}
              className="w-4 h-4 accent-green-400 cursor-pointer"
            />
            <span className="text-gray-300 text-sm">Require ball in ROI before saving</span>
          </label>

          {config.ballDetectionEnabled && (
            <>
              <div className="flex items-center gap-3">
                <span className="text-gray-400 text-sm w-20 shrink-0 leading-tight">Ball thresh.<br/><span className="text-gray-600 text-xs">↑ stricter</span></span>
                <input
                  type="range" min={20} max={80} step={5} value={config.ballBrightnessThreshold}
                  onChange={e => {
                    const v = Number(e.target.value)
                    setConfig(prev => ({ ...prev, ballBrightnessThreshold: v }))
                    ballDetectorRef.current?.updateConfig({ brightnessThreshold: v })
                  }}
                  className="flex-1 accent-green-400"
                />
                <span className="text-gray-500 text-sm w-10 text-right">{config.ballBrightnessThreshold}</span>
              </div>
              <label className="flex items-center gap-2 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={ballDebugOpen}
                  onChange={e => setBallDebugOpen(e.target.checked)}
                  className="w-4 h-4 accent-green-400 cursor-pointer"
                />
                <span className="text-gray-300 text-sm">Show ball detector view</span>
              </label>
            </>
          )}

          {/* Calibration banner */}
          {calibPhase && (
            <div className="bg-indigo-900/60 border border-indigo-700 rounded-xl px-4 py-3 flex items-center justify-between gap-3">
              <span className="text-sm text-indigo-200 flex-1">{calibStatus}</span>
              <div className="flex gap-2">
                {calibPhase === 'waiting' && (
                  <button
                    onClick={continueCalibrate}
                    className="px-3 py-1.5 rounded-lg bg-green-600 hover:bg-green-500 text-white text-xs cursor-pointer"
                  >
                    Continue
                  </button>
                )}
                {calibPhase !== 'done' && (
                  <button
                    onClick={cancelCalibrate}
                    className="px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 text-gray-300 text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Action row: ROI hint, Auto-Cal, Debug, Reset box, Export */}
          <div className="flex flex-wrap gap-2 items-center justify-between">
            <p className="text-gray-600 text-xs flex-1 min-w-48">
              Draw a box around the ball &amp; club head area, then keep the camera still.
            </p>
            <div className="flex gap-2 flex-wrap">
              {status === 'listening' && calibPhase === null && (
                <button
                  onClick={startCalibrate}
                  className="px-3 py-1.5 rounded-lg bg-indigo-700 hover:bg-indigo-600 text-indigo-100 text-xs cursor-pointer"
                >
                  Auto-Cal
                </button>
              )}
              <button
                onClick={() => { flash('reset-box'); setRoi(DEFAULT_CONFIG.roi) }}
                className={`px-3 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${flashedBtn === 'reset-box' ? 'bg-blue-600 text-white' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}
              >
                {flashedBtn === 'reset-box' ? '✓ Reset' : 'Reset box'}
              </button>
              <button
                onClick={() => { flash('debug'); setDebugOpen(v => !v) }}
                className={`px-3 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${flashedBtn === 'debug' ? 'bg-blue-600 text-white' : debugOpen ? 'bg-blue-700 text-blue-100' : 'bg-gray-700 text-gray-300 hover:bg-gray-600'}`}
              >
                {flashedBtn === 'debug' ? (debugOpen ? '✓ Debug off' : '✓ Debug on') : 'Debug'}
              </button>
              {config.traceEnabled && (
                <button
                  onClick={exportTrace}
                  className="px-3 py-1.5 rounded-lg bg-gray-700 hover:bg-gray-600 text-gray-300 text-xs cursor-pointer"
                >
                  Export trace
                </button>
              )}
            </div>
          </div>


          <p className="text-gray-600 text-xs text-center">
            Clip saves on audio impact · {PRE_ROLL_MS/1000}s pre-roll · {POST_ROLL_MS/1000}s post-roll
          </p>
        </div>
      )}

      {hasFsApi && (
        <div className="w-full max-w-2xl">
          <button
            onClick={pickFolder}
            className="w-full px-4 py-2.5 rounded-xl border border-gray-700 hover:border-gray-500 text-sm text-left cursor-pointer transition-colors"
            style={{ color: saveFolder ? '#86efac' : '#9ca3af' }}
          >
            {saveFolder
              ? `Save folder: ${saveFolder}`
              : 'Set save folder — clips save silently here (no download dialog)'}
          </button>
        </div>
      )}

      <div className="w-full max-w-2xl flex items-center justify-between flex-wrap gap-3">
        <label className="flex items-center gap-2.5 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={isFront}
            onChange={e => {
              setIsFront(e.target.checked)
              isFrontRef.current = e.target.checked
            }}
            className="w-4 h-4 accent-green-400 cursor-pointer"
          />
          <span className="text-gray-300 text-sm">
            Front <span className="text-gray-500 text-xs ml-1">(unchecked = Down the line · files saved as …_{isFront ? 'F' : 'D'}.mp4)</span>
          </span>
        </label>
        <label className="flex items-center gap-2 cursor-pointer select-none">
          <input
            type="checkbox"
            checked={capAt10}
            onChange={e => setCapAt10(e.target.checked)}
            className="w-4 h-4 accent-green-400 cursor-pointer"
          />
          <span className="text-gray-300 text-sm">Cap clips at 10 <span className="text-gray-500 text-xs">(auto-delete oldest)</span></span>
        </label>
      </div>

      {/* View profiles — always visible so profiles can be loaded before camera starts */}
      <div className="w-full max-w-2xl flex items-center gap-3">
        <span className="text-gray-400 text-sm w-20 shrink-0">Profiles</span>
        <div className="flex gap-2 flex-wrap flex-1">
          {(['F', 'D', 'Diag', 'F2', 'D2', 'Diag2'] as const).map(type => (
            <div key={type} className="flex gap-1">
              <button
                onClick={() => saveProfile(type)}
                className={`px-3 py-1.5 rounded-lg text-xs cursor-pointer transition-colors ${flashedBtn === `save-${type}` ? 'bg-blue-600 text-white' : 'bg-gray-700 hover:bg-gray-600 text-gray-300'}`}
              >
                {flashedBtn === `save-${type}` ? '✓ Saved' : `Save ${PROFILE_LABELS[type]}`}
              </button>
              <button
                onClick={() => loadProfile(type)}
                disabled={!profiles[type]}
                className={`px-3 py-1.5 rounded-lg text-xs cursor-pointer disabled:opacity-30 disabled:cursor-default transition-colors ${flashedBtn === `load-${type}` ? 'bg-blue-600 text-white' : 'bg-green-800 hover:bg-green-700 text-green-200'}`}
              >
                {flashedBtn === `load-${type}` ? '✓ Loaded' : `Load ${PROFILE_LABELS[type]}`}
              </button>
            </div>
          ))}
        </div>
      </div>
      {profileSaveError && (
        <p className="text-red-400 text-xs text-center w-full max-w-2xl">{profileSaveError}</p>
      )}

      {/* Clear all clips */}
      {hasOpfs && (
        <div className="w-full max-w-2xl flex items-center gap-3">
          <span className="text-gray-400 text-sm w-20 shrink-0">Clips</span>
          <button
            onClick={clearAllClips}
            disabled={clearStatus === 'clearing'}
            className={`px-4 py-2 rounded-lg text-sm cursor-pointer disabled:cursor-wait transition-colors ${
              clearStatus === 'clearing' ? 'bg-orange-800 text-orange-200 animate-pulse' :
              clearStatus === 'done'     ? 'bg-green-800 text-green-200' :
                                          'bg-red-900/70 hover:bg-red-800 text-red-300'
            }`}
          >
            {clearStatus === 'clearing' ? 'Clearing…' :
             clearStatus === 'done'     ? `✓ Cleared ${clearCount} clip${clearCount !== 1 ? 's' : ''}` :
                                         'Clear All Clips'}
          </button>
        </div>
      )}

      <div className="flex gap-3">
        <button
          onClick={toggleOrientation}
          className="px-4 py-3 rounded-xl bg-gray-700 hover:bg-gray-600 text-white font-medium active:scale-95 transition-all cursor-pointer"
          title={`Switch to ${cameraOrientation === 'landscape' ? 'portrait' : 'landscape'}`}
        >
          {cameraOrientation === 'landscape' ? '↕ Portrait' : '↔ Landscape'}
        </button>
        {status === 'idle' || status === 'starting' || (status === 'reviewing' && !cameraActive) ? (
          <button
            onClick={start}
            disabled={status === 'starting'}
            className="px-8 py-3 rounded-xl bg-green-400 hover:bg-green-300 text-black font-semibold active:scale-95 transition-all disabled:opacity-50 cursor-pointer"
          >
            {status === 'starting' ? 'Starting…' : 'Start Camera'}
          </button>
        ) : (
          <button
            onClick={() => { flash('stop'); setTimeout(teardown, 250) }}
            className={`px-8 py-3 rounded-xl font-semibold active:scale-95 transition-all cursor-pointer ${flashedBtn === 'stop' ? 'bg-blue-600 text-white' : 'bg-gray-700 hover:bg-gray-600 text-white'}`}
          >
            {flashedBtn === 'stop' ? '✓ Stopping…' : 'Stop Camera'}
          </button>
        )}
      </div>

    </div>
  )
}
