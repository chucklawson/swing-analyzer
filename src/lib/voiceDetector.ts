// eslint-disable-next-line @typescript-eslint/no-explicit-any
const SR: (new () => SpeechRecognition) | undefined = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition

export class VoiceDetector {
  private rec: SpeechRecognition | null = null
  private active = false

  constructor(private onReplay: () => void) {}

  static isSupported(): boolean {
    const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
    return !!SR && !isIOS
  }

  start(): void {
    if (!SR || this.active) return
    this.active = true
    this.createAndStart()
  }

  stop(): void {
    this.active = false
    if (this.rec) {
      this.rec.onend = null
      this.rec.abort()
      this.rec = null
    }
  }

  private createAndStart(): void {
    if (!SR || !this.active) return
    const rec = new SR()
    rec.continuous = true
    rec.interimResults = false
    rec.lang = 'en-US'

    rec.onresult = (e: SpeechRecognitionEvent) => {
      for (let i = 0; i < e.results.length; i++) {
        const result = e.results[i]
        if (result.isFinal) {
          const transcript = result[0].transcript.toLowerCase().trim()
          if (transcript.includes('replay')) {
            this.onReplay()
          }
        }
      }
    }

    rec.onerror = (e: SpeechRecognitionErrorEvent) => {
      if (e.error === 'no-speech') return
      if (e.error === 'network' || e.error === 'audio-capture') {
        setTimeout(() => { if (this.active) this.createAndStart() }, 1000)
      }
    }

    // continuous mode still fires onend after long silence on some browsers — restart
    rec.onend = () => {
      if (this.active) this.createAndStart()
    }

    this.rec = rec
    try {
      rec.start()
    } catch {
      // already started or other transient error — ignore
    }
  }
}
