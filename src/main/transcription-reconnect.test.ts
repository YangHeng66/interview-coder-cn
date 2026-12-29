import { gunzipSync, gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import appConfig from '../../app.config.json'

type FakeSocket = {
  sent: unknown[]
  pings: number
  readyState: number
  emit: (event: string, ...args: unknown[]) => void
}

const handlers = vi.hoisted(() => new Map<string, (...args: unknown[]) => unknown>())
const sockets = vi.hoisted(() => [] as FakeSocket[])

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler),
    on: (channel: string, handler: (...args: unknown[]) => unknown) =>
      handlers.set(channel, handler)
  }
}))

vi.mock('ws', async () => {
  const { EventEmitter } = await import('node:events')
  class Socket extends EventEmitter {
    static CONNECTING = 0
    static OPEN = 1
    readyState = 1
    sent: unknown[] = []
    pings = 0
    constructor() {
      super()
      sockets.push(this)
    }
    send(data: unknown, callback?: (error?: Error) => void) {
      this.sent.push(data)
      callback?.()
    }
    ping() {
      this.pings++
    }
    close() {
      this.readyState = 3
    }
    terminate() {
      this.readyState = 3
    }
  }
  return { default: Socket }
})

vi.mock('./transcription-timeline', () => ({ logTimeline: () => {} }))

const {
  reconnectDelaysMs,
  reconnectStableMs,
  reconnectGiveUpMs,
  reconnectBufferMs,
  heartbeatMs,
  partialIdleMs,
  volcenginePartialIdleMs,
  sampleRate
} = appConfig.transcription
const CONFIG = {
  provider: 'dashscope',
  apiKey: 'test-key',
  model: 'fun-asr-realtime',
  wsUrl: 'wss://asr.example.test/api'
}

const rendererSend = vi.fn()
let transcription: typeof import('./transcription')

const latest = () => sockets.at(-1)!
const message = (event: string, extra: object = {}) =>
  latest().emit('message', JSON.stringify({ header: { event, ...extra } }))
const sentence = (text: string, end: boolean, socket = latest(), begin = 0, endTime?: number) =>
  socket.emit(
    'message',
    JSON.stringify({
      header: { event: 'result-generated' },
      payload: {
        output: { sentence: { text, sentence_end: end, begin_time: begin, end_time: endTime } }
      }
    })
  )
const accept = () => {
  latest().emit('open')
  message('task-started')
}
const start = (channels?: string[]) =>
  handlers.get('start-transcription')!({}, CONFIG, 'run', channels)
const audio = (byte: number, bytes = 4) =>
  handlers.get('transcription-audio-chunk')!({}, 'run', new Uint8Array(bytes).fill(byte).buffer)
const sentAudio = () => latest().sent.filter((data) => Buffer.isBuffer(data)) as Buffer[]
const taskId = (socket: FakeSocket) => JSON.parse(String(socket.sent[0])).header.task_id
const statuses = () =>
  rendererSend.mock.calls
    .filter(([channel]) => channel === 'transcription-status')
    .map(([, event]) => event.status)
const errors = () =>
  rendererSend.mock.calls.filter(([channel]) => channel === 'transcription-error')

beforeEach(async () => {
  vi.useFakeTimers()
  vi.resetModules()
  vi.spyOn(console, 'error').mockImplementation(() => {})
  handlers.clear()
  sockets.length = 0
  rendererSend.mockClear()
  global.mainWindow = {
    isDestroyed: () => false,
    webContents: { send: rendererSend }
  } as unknown as typeof global.mainWindow
  transcription = await import('./transcription')
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('transcription reconnect', () => {
  it('recognizes the interrupted sentence again from its start', () => {
    start()
    accept()
    audio(1)
    audio(2)
    sentence('介绍一下', false)
    latest().emit('close')

    expect(statuses().at(-1)).toBe('reconnecting')
    expect(transcription.isTranscriptionListening()).toBe(true)
    audio(3)
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    expect(sockets).toHaveLength(2)
    audio(4)
    accept()

    expect(statuses().at(-1)).toBe('listening')
    expect(sentAudio().map((chunk) => chunk[0])).toEqual([1, 2, 3, 4])
    expect(taskId(sockets[1])).not.toBe(taskId(sockets[0]))
    // The replay starts over; the text on screen must not jump back
    sentence('介', false)
    expect(transcription.getTranscriptionText()).toBe('介绍一下')
    sentence('介绍一下你的', false)
    expect(transcription.getTranscriptionText()).toBe('介绍一下你的')
    sentence('介绍一下你的项目。', true)
    expect(transcription.getTranscriptionText()).toBe('介绍一下你的项目。')
    expect(errors()).toEqual([])
  })

  it('does not send audio again that already became a finished sentence', () => {
    start()
    accept()
    for (let index = 0; index < 4; index++) audio(index, sampleRate * 2)
    sentence('第一句。', true, latest(), 0, 2500)
    latest().emit('close')
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    accept()

    expect(sentAudio().map((chunk) => chunk[0])).toEqual([2, 3])
    // The new connection counts time from its own first audio
    sentence('第二句。', true, latest(), 500, 1000)
    latest().emit('close')
    vi.advanceTimersByTime(reconnectDelaysMs[1])
    accept()

    expect(sentAudio().map((chunk) => chunk[0])).toEqual([3])
    expect(transcription.getTranscriptionText()).toBe('第一句。第二句。')
  })

  it('replays the chunk Volcengine keeps back for the end of the stream', () => {
    handlers.get('start-transcription')!(
      {},
      { ...CONFIG, provider: 'volcengine', resourceId: 'resource' },
      'run'
    )
    latest().emit('open')
    for (const byte of [1, 2, 3]) audio(byte)
    latest().emit('close')
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    latest().emit('open')
    audio(4)
    void handlers.get('stop-transcription')!()

    const [, ...frames] = sentAudio()
    expect(frames.map((frame) => gunzipSync(frame.subarray(8))[0])).toEqual([1, 2, 3, 4])
    expect(frames.map((frame) => frame[1])).toEqual([0x20, 0x20, 0x20, 0x22])
  })

  it('hands an interrupted sentence to the voice auto reply once', () => {
    const finals: string[] = []
    transcription.subscribeTranscription((event) => {
      if (!event.isPartial) finals.push(transcription.consumeConfirmedTranscriptionText())
    })
    start()
    accept()
    audio(1)
    sentence('什么是闭包', false)
    latest().emit('close')
    expect(finals).toEqual([])
    vi.advanceTimersByTime(partialIdleMs)
    accept()
    sentence('什么', false)
    sentence('什么是闭包，有什么用', false)
    sentence('什么是闭包，有什么用？', true)

    expect(finals).toEqual(['什么是闭包', '，有什么用？'])
  })

  it('keeps the text of a sentence longer than the buffer and continues behind it', () => {
    start()
    accept()
    const seconds = reconnectBufferMs / 1000 + 5
    for (let index = 0; index < seconds; index++) audio(index, sampleRate * 2)
    sentence('很长的一句', false, latest(), 0, (seconds - 2) * 1000)
    latest().emit('close')
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    accept()

    expect(sentAudio().map((chunk) => chunk[0])).toEqual([seconds - 2, seconds - 1])
    sentence('还没说完。', true)
    expect(transcription.getTranscriptionText()).toBe('很长的一句还没说完。')
  })

  it('keeps trying through a long outage and gives up with the last error', () => {
    start()
    accept()
    const outageStart = Date.now()
    latest().emit('close')
    while (!errors().length) {
      const opened = sockets.length
      while (sockets.length === opened) vi.advanceTimersByTime(100)
      latest().emit('error', new Error('getaddrinfo ENOTFOUND'))
    }

    const outage = Date.now() - outageStart
    expect(outage).toBeGreaterThanOrEqual(reconnectGiveUpMs)
    expect(outage).toBeLessThan(reconnectGiveUpMs + reconnectDelaysMs.at(-1)! + 200)
    expect(errors()).toEqual([['transcription-error', 'getaddrinfo ENOTFOUND']])
    expect(statuses().at(-1)).toBe('error')
    expect(transcription.isTranscriptionListening()).toBe(false)
  })

  it('reconnects when the server stops answering without closing the connection', () => {
    start()
    accept()
    vi.advanceTimersByTime(heartbeatMs)
    latest().emit('pong')
    vi.advanceTimersByTime(heartbeatMs)
    expect(statuses().at(-1)).toBe('listening')
    vi.advanceTimersByTime(heartbeatMs)

    expect(statuses().at(-1)).toBe('reconnecting')
  })

  it('leaves a server alone that never answers pings', () => {
    start()
    accept()
    vi.advanceTimersByTime(heartbeatMs * 10)

    expect(latest().pings).toBe(10)
    expect(statuses().at(-1)).toBe('listening')
  })

  it('counts attempts anew after a connection that lasted', () => {
    start()
    accept()
    for (let drop = 0; drop < reconnectDelaysMs.length * 2; drop++) {
      vi.advanceTimersByTime(reconnectStableMs)
      latest().emit('close')
      vi.advanceTimersByTime(reconnectDelaysMs[0])
      accept()
    }

    expect(errors()).toEqual([])
    expect(statuses().at(-1)).toBe('listening')
  })

  it('reports a first connection that fails right away', () => {
    start()
    latest().emit('unexpected-response', {}, { statusCode: 401 })
    vi.advanceTimersByTime(60_000)

    expect(sockets).toHaveLength(1)
    expect(errors()).toEqual([
      [
        'transcription-error',
        '语音服务连接失败（HTTP 401），请检查 API Key 是否正确、服务是否已开通'
      ]
    ])
  })

  it('reports a rejection by the provider instead of retrying it', () => {
    start()
    accept()
    message('task-failed', { error_message: '额度已用完' })
    vi.advanceTimersByTime(60_000)

    expect(sockets).toHaveLength(1)
    expect(errors()).toEqual([['transcription-error', '额度已用完']])
  })

  it('stops while reconnecting without opening another connection', async () => {
    start()
    accept()
    latest().emit('close')
    const stopped = handlers.get('stop-transcription')!()
    vi.advanceTimersByTime(60_000)
    await stopped

    expect(sockets).toHaveLength(1)
    expect(statuses().at(-1)).toBe('stopped')
    expect(errors()).toEqual([])
  })

  it('keeps only the latest audio when the outage outlasts the buffer', () => {
    start()
    accept()
    latest().emit('close')
    const second = sampleRate * 2
    const seconds = reconnectBufferMs / 1000
    for (let index = 0; index < seconds + 3; index++) audio(index, second)
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    accept()

    expect(sentAudio()).toHaveLength(seconds)
    expect(sentAudio()[0][0]).toBe(3)
    expect(errors()).toEqual([])
  })

  it('leaves the other channel running while one reconnects', () => {
    start(['system', 'microphone'])
    const [system, microphone] = sockets
    for (const socket of [system, microphone]) {
      socket.emit('open')
      socket.emit('message', JSON.stringify({ header: { event: 'task-started' } }))
    }
    system.emit('close')
    sentence('我来回答', true, microphone)
    vi.advanceTimersByTime(reconnectDelaysMs[0])
    accept()
    sentence('继续说', true)

    expect(transcription.getTranscriptionText()).toBe('我：我来回答\n面试官：继续说')
    expect(statuses().at(-1)).toBe('listening')
  })
})

describe('silence fallback', () => {
  it('waits for the corrected Volcengine sentence before the voice auto reply uses it', () => {
    const finals: (string | undefined)[] = []
    transcription.subscribeTranscription((event) => {
      if (!event.isPartial) finals.push(event.reason)
    })
    const result = (...utterances: { text: string; definite: boolean }[]) => {
      const text = utterances.map((utterance) => utterance.text).join('')
      const body = gzipSync(JSON.stringify({ result: { text, utterances } }))
      const size = Buffer.alloc(4)
      size.writeUInt32BE(body.length)
      latest().emit('message', Buffer.concat([Buffer.from([0x11, 0x90, 0x11, 0]), size, body]))
    }
    handlers.get('start-transcription')!(
      {},
      { ...CONFIG, provider: 'volcengine', resourceId: 'resource' },
      'run'
    )
    latest().emit('open')
    result({ text: '红任务和微任务有什么区别', definite: false })
    // Measured against the real service: the correction follows 1.0 to 1.75 s after the last words
    vi.advanceTimersByTime(1750)
    const corrected = { text: '宏任务和微任务有什么区别？', definite: true }
    result(corrected)
    expect(finals).toEqual(['provider'])

    result(corrected, { text: '没有收到修正', definite: false })
    vi.advanceTimersByTime(volcenginePartialIdleMs)
    expect(finals).toEqual(['provider', 'silence'])
  })
})
