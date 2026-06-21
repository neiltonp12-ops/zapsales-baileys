/**
 * WhatsAppManager — Motor central Baileys
 * Gerencia: conexão, QR, sessão, envio, reconexão, eventos
 */

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion,
  getContentType,
  jidNormalizedUser,
  proto
} from '@whiskeysockets/baileys'

import pino from 'pino'
import path from 'path'
import fs from 'fs'
import QRCode from 'qrcode'
import { Logger } from './logger.js'
import { validatePhone, delay } from './utils.js'

const RECONNECT_DELAY_BASE = 5000   // 5s base
const RECONNECT_MAX_ATTEMPTS = 10
const QR_TIMEOUT_MS = 60000         // 60s QR expiry
const HEALTH_CHECK_INTERVAL = 30000 // 30s health check

export class WhatsAppManager {
  constructor({ sessionsDir, logsDir, onEvent }) {
    this.sessionsDir = sessionsDir
    this.logsDir     = logsDir
    this.onEvent     = onEvent || (() => {})

    this.socket      = null
    this.sessionId   = 'default'
    this.state       = 'disconnected' // disconnected | connecting | waiting_qr | connected | reconnecting
    this.phone       = null
    this.qrData      = null         // raw QR string
    this.qrBase64    = null         // base64 PNG for display
    this.qrExpiry    = null
    this.qrTimer     = null
    this.connectedAt = null
    this.lastDisconnect = null
    this.reconnectAttempts = 0
    this.healthTimer = null
    this.isReconnecting = false
    this.activeJobs  = new Map()

    this.logs        = []
    this.messageLog  = []
    this.messagesSent = 0
    this.lastError   = null

    // Ensure dirs exist
    fs.mkdirSync(sessionsDir, { recursive: true })
    fs.mkdirSync(logsDir,     { recursive: true })
  }

  // ── Public API ──────────────────────────────────────────────────────────────

  getState() {
    const uptime = this.connectedAt
      ? Math.floor((Date.now() - this.connectedAt) / 1000)
      : 0

    return {
      status:       this.state,
      phone:        this.phone,
      connectedAt:  this.connectedAt,
      lastDisconnect: this.lastDisconnect,
      reconnectAttempts: this.reconnectAttempts,
      messagesSent: this.messagesSent,
      lastError:    this.lastError,
      hasQR:        !!this.qrBase64,
      qrExpiry:     this.qrExpiry,
      uptime
    }
  }

  getCurrentQR()  { return this.qrBase64 }
  getQRExpiry()   { return this.qrExpiry ? Math.max(0, Math.floor((this.qrExpiry - Date.now()) / 1000)) : 0 }
  getLogs(n = 100)      { return this.logs.slice(0, n) }
  getMessageLog(n = 100){ return this.messageLog.slice(0, n) }

  // ── Connect ─────────────────────────────────────────────────────────────────

  async connect(sessionId = 'default') {
    if (this.state === 'connected' || this.state === 'connecting') {
      this.log('Já conectado ou conectando — ignorando', 'warn')
      return
    }

    this.sessionId = sessionId
    const sessionPath = path.join(this.sessionsDir, sessionId)
    fs.mkdirSync(sessionPath, { recursive: true })

    this._setState('connecting')
    this.log(`Iniciando conexão — sessão: ${sessionId}`, 'info')

    try {
      const { version, isLatest } = await fetchLatestBaileysVersion()
      this.log(`Baileys versão: ${version.join('.')} (latest: ${isLatest})`, 'info')

      const { state: authState, saveCreds } = await useMultiFileAuthState(sessionPath)

      // Pino logger silenciado para não poluir console
      const silentLogger = pino({ level: 'silent' })

      this.socket = makeWASocket({
        version,
        logger: silentLogger,
        auth: authState,
        printQRInTerminal: false,         // handled via events
        generateHighQualityLinkPreview: false,
        syncFullHistory: false,
        connectTimeoutMs: 30000,
        keepAliveIntervalMs: 10000,
        retryRequestDelayMs: 2000,
        defaultQueryTimeoutMs: 30000,
        browser: ['ZapSales', 'Chrome', '120.0.0'],
      })

      this._bindEvents(saveCreds)

    } catch (err) {
      this.lastError = err.message
      this.log(`Erro ao iniciar conexão: ${err.message}`, 'error')
      this._setState('disconnected')
      throw err
    }
  }

  // ── Disconnect ──────────────────────────────────────────────────────────────

  async disconnect() {
    this.log('Desconectando manualmente', 'info')
    this.isReconnecting = false
    this.reconnectAttempts = 0
    clearInterval(this.healthTimer)
    clearTimeout(this.qrTimer)

    if (this.socket) {
      try { await this.socket.logout() } catch {}
      try { this.socket.end() } catch {}
      this.socket = null
    }

    this.phone = null
    this.qrData = null
    this.qrBase64 = null
    this.lastDisconnect = Date.now()
    this._setState('disconnected')
  }

  // ── Clear session ────────────────────────────────────────────────────────────

  async clearSession(sessionId = null) {
    const sid = sessionId || this.sessionId
    await this.disconnect()

    const sessionPath = path.join(this.sessionsDir, sid)
    if (fs.existsSync(sessionPath)) {
      fs.rmSync(sessionPath, { recursive: true, force: true })
      this.log(`Sessão "${sid}" removida`, 'warn')
    }

    this._emit('session_cleared', { sessionId: sid })
  }

  // ── Send message ─────────────────────────────────────────────────────────────

  async sendMessage({ phone, message, type = 'text', media }) {
    const jid = `${phone}@s.whatsapp.net`
    const msgEntry = {
      id:        `msg_${Date.now()}_${Math.random().toString(36).slice(2,7)}`,
      to:        phone,
      toJid:     jid,
      message,
      type,
      status:    'pending',
      sentAt:    null,
      error:     null,
      waMsgId:   null,
      ack:       null,
      createdAt: new Date().toISOString()
    }

    this.messageLog.unshift(msgEntry)
    if (this.messageLog.length > 500) this.messageLog.pop()

    this.log(`📤 Enviando → ${phone} | "${message.substring(0,50)}${message.length>50?'…':''}"`, 'info')
    msgEntry.status = 'sending'

    try {
      let sentMsg

      if (type === 'text' || !type) {
        sentMsg = await this.socket.sendMessage(jid, { text: message })

      } else if (type === 'image' && media) {
        sentMsg = await this.socket.sendMessage(jid, {
          image: { url: media.url || media },
          caption: message
        })

      } else if (type === 'video' && media) {
        sentMsg = await this.socket.sendMessage(jid, {
          video: { url: media.url || media },
          caption: message
        })

      } else if (type === 'audio' && media) {
        sentMsg = await this.socket.sendMessage(jid, {
          audio: { url: media.url || media },
          mimetype: 'audio/mp4',
          ptt: true
        })

      } else if (type === 'document' && media) {
        sentMsg = await this.socket.sendMessage(jid, {
          document: { url: media.url || media },
          mimetype: media.mimetype || 'application/octet-stream',
          fileName: media.filename || 'arquivo',
          caption: message
        })

      } else {
        throw new Error(`Tipo de mensagem desconhecido: ${type}`)
      }

      // Extract message ID from Baileys response
      const waMsgId = sentMsg?.key?.id
      msgEntry.status  = 'sent'
      msgEntry.sentAt  = new Date().toISOString()
      msgEntry.waMsgId = waMsgId
      this.messagesSent++

      this.log(`✅ Enviado → ${phone} | waMsgId=${waMsgId}`, 'success')
      this._emit('message_sent', { ...msgEntry })
      this._saveMessageLog()

      return { success: true, messageId: waMsgId, msgId: msgEntry.id }

    } catch (err) {
      msgEntry.status = 'failed'
      msgEntry.error  = err.message

      this.log(`❌ Falha no envio → ${phone} | ${err.message}`, 'error')
      this.lastError = err.message
      this._emit('message_failed', { ...msgEntry, error: err.message })
      this._saveMessageLog()

      return { success: false, error: err.message, msgId: msgEntry.id }
    }
  }

  // ── Bulk send (campaign) ──────────────────────────────────────────────────────

  async startBulkSend({ contacts, message, intervalMs = 3000, campaignId }) {
    const jobId = `job_${Date.now()}`

    this.activeJobs.set(jobId, {
      id: jobId, campaignId, total: contacts.length,
      sent: 0, failed: 0, status: 'running', startedAt: Date.now()
    })

    this.log(`🚀 Bulk send iniciado: jobId=${jobId} | ${contacts.length} contatos | intervalo=${intervalMs}ms`, 'info')
    this._emit('bulk_started', { jobId, total: contacts.length })

    // Non-blocking async loop
    ;(async () => {
      const job = this.activeJobs.get(jobId)

      for (let i = 0; i < contacts.length; i++) {
        const contact = contacts[i]

        if (!this.activeJobs.has(jobId)) {
          this.log(`Bulk job ${jobId} cancelado`, 'warn')
          break
        }
        if (this.state !== 'connected') {
          this.log(`Bulk job ${jobId} pausado — WA desconectado`, 'warn')
          job.status = 'paused'
          this._emit('bulk_paused', { jobId })
          break
        }

        // Replace variables
        const phone = validatePhone(contact.phone)
        if (!phone) {
          job.failed++
          this.log(`⚠️  Número inválido ignorado: ${contact.phone}`, 'warn')
          continue
        }

        const text = message
          .replace(/\{\{nome\}\}/gi,    (contact.name    || 'Cliente').trim())
          .replace(/\{\{empresa\}\}/gi, (contact.company || '').trim())
          .replace(/\{\{cidade\}\}/gi,  (contact.city    || '').trim())

        const result = await this.sendMessage({ phone, message: text, type: 'text' })

        if (result.success) {
          job.sent++
        } else {
          job.failed++
        }

        job.progress = Math.round(((i + 1) / contacts.length) * 100)
        this._emit('bulk_progress', { jobId, sent: job.sent, failed: job.failed, progress: job.progress, total: contacts.length })

        // Wait interval between messages (min 1s to avoid spam block)
        if (i < contacts.length - 1) {
          await delay(Math.max(intervalMs, 1000))
        }
      }

      const job2 = this.activeJobs.get(jobId)
      if (job2) {
        job2.status = 'completed'
        job2.completedAt = Date.now()
        this.log(`🏁 Bulk job ${jobId} concluído: ${job2.sent} enviadas, ${job2.failed} falhas`, 'info')
        this._emit('bulk_completed', { jobId, sent: job2.sent, failed: job2.failed, total: contacts.length })
      }
    })()

    return jobId
  }

  stopBulkSend(jobId) {
    if (this.activeJobs.has(jobId)) {
      this.activeJobs.delete(jobId)
      this.log(`Bulk job ${jobId} cancelado pelo usuário`, 'warn')
      return true
    }
    return false
  }

  // ── Internal: Baileys event binding ─────────────────────────────────────────

  _bindEvents(saveCreds) {
    const sock = this.socket

    // Credentials updated — save to disk
    sock.ev.on('creds.update', async () => {
      try { await saveCreds() } catch (err) {
        this.log(`Erro ao salvar credenciais: ${err.message}`, 'error')
      }
    })

    // Connection state changes
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect: ld, qr } = update

      // ── QR Code received ────────────────────────────────────────────────────
      if (qr) {
        this._handleQR(qr)
      }

      // ── Connected ───────────────────────────────────────────────────────────
      if (connection === 'open') {
        this._handleConnected()
      }

      // ── Closed / Disconnected ───────────────────────────────────────────────
      if (connection === 'close') {
        const statusCode = ld?.error?.output?.statusCode
        const reason     = DisconnectReason

        const isLoggedOut = statusCode === reason.loggedOut
        const isBanned    = statusCode === reason.forbidden
        const isRestart   = statusCode === reason.restartRequired
        const isTimedOut  = statusCode === reason.timedOut

        this.log(
          `Conexão fechada | code=${statusCode} | reason=${ld?.error?.message || 'unknown'}`,
          isLoggedOut || isBanned ? 'error' : 'warn'
        )

        this.lastDisconnect = Date.now()
        this.phone = null
        clearInterval(this.healthTimer)
        clearTimeout(this.qrTimer)

        if (isLoggedOut || isBanned) {
          // Session permanently invalid — must clear
          this.log('Sessão inválida (logout/banido) — limpando sessão', 'error')
          this.lastError = isLoggedOut ? 'Sessão encerrada — faça login novamente' : 'Conta banida pelo WhatsApp'
          await this.clearSession(this.sessionId)
          this._setState('disconnected')
          this._emit('session_invalid', { reason: this.lastError })

        } else if (isRestart) {
          this.log('Reinicialização solicitada pelo WhatsApp — reconectando', 'warn')
          await this._reconnect()

        } else if (isTimedOut) {
          this.log('Timeout de conexão — reconectando', 'warn')
          await this._reconnect()

        } else {
          // Generic disconnect — retry
          await this._reconnect()
        }
      }
    })

    // Message events — track ACKs
    sock.ev.on('messages.update', (updates) => {
      for (const update of updates) {
        const { key, update: upd } = update
        if (!key?.id) continue

        const msgId = key.id
        const ackLevel = upd?.status

        // ack levels: 1=PENDING, 2=SERVER_ACK, 3=DEVICE_ACK, 4=READ, 5=PLAYED
        const ackMap = { 1: 'pending', 2: 'server_ack', 3: 'device_ack', 4: 'read', 5: 'played' }
        const ackLabel = ackMap[ackLevel] || `ack_${ackLevel}`

        const logEntry = this.messageLog.find(m => m.waMsgId === msgId)
        if (logEntry) {
          logEntry.ack = ackLabel
          if (ackLevel >= 2) logEntry.status = 'delivered'
          if (ackLevel >= 4) logEntry.status = 'read'
          this.log(`ACK → ${logEntry.to} | msgId=${msgId} | ${ackLabel}`, 'info')
          this._emit('message_ack', { msgId, waMsgId: msgId, ack: ackLabel, to: logEntry.to })
          this._saveMessageLog()
        }
      }
    })

    // Inbound messages
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify') return
      for (const msg of messages) {
        if (msg.key.fromMe) continue
        const from    = msg.key.remoteJid?.replace('@s.whatsapp.net', '') || ''
        const content = msg.message?.conversation
          || msg.message?.extendedTextMessage?.text
          || '[mídia]'

        this.log(`📩 Recebido de ${from}: "${content.substring(0,60)}"`, 'info')
        this._emit('message_received', { from, content, msgId: msg.key.id, ts: Date.now() })
      }
    })
  }

  // ── Internal: QR handling ─────────────────────────────────────────────────

  async _handleQR(rawQR) {
    try {
      clearTimeout(this.qrTimer)
      this.qrData   = rawQR
      this.qrExpiry = Date.now() + QR_TIMEOUT_MS

      // Convert to base64 PNG
      this.qrBase64 = await QRCode.toDataURL(rawQR, {
        errorCorrectionLevel: 'H',
        type:    'image/png',
        quality: 0.92,
        margin:  2,
        width:   280,
        color:   { dark: '#000000', light: '#ffffff' }
      })

      this._setState('waiting_qr')
      this.log('QR Code gerado — escaneie em até 60 segundos', 'info')

      this._emit('qr', {
        qr:       this.qrBase64,
        expiresIn: 60,
        expiresAt: this.qrExpiry
      })

      // Auto-expire
      this.qrTimer = setTimeout(() => {
        if (this.state === 'waiting_qr') {
          this.log('QR Code expirou — aguardando novo QR do Baileys', 'warn')
          this.qrData   = null
          this.qrBase64 = null
          this._emit('qr_expired', {})
        }
      }, QR_TIMEOUT_MS)

    } catch (err) {
      this.log(`Erro ao gerar QR: ${err.message}`, 'error')
    }
  }

  // ── Internal: Connected ─────────────────────────────────────────────────────

  _handleConnected() {
    clearTimeout(this.qrTimer)
    this.qrData   = null
    this.qrBase64 = null
    this.lastError = null

    // Extract phone from socket user JID
    const jid = this.socket?.user?.id
    this.phone = jid
      ? jid.split(':')[0].split('@')[0]
      : null

    this.connectedAt = Date.now()
    this.reconnectAttempts = 0
    this.isReconnecting = false

    this._setState('connected')
    this.log(`✅ Conectado | Número: +${this.phone}`, 'success')

    this._emit('connected', {
      phone:       this.phone,
      connectedAt: this.connectedAt
    })

    // Start health check
    this._startHealthCheck()
  }

  // ── Internal: Reconnect (exponential backoff) ────────────────────────────────

  async _reconnect() {
    if (this.isReconnecting) return
    if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
      this.log(`Máximo de ${RECONNECT_MAX_ATTEMPTS} tentativas atingido — desistindo`, 'error')
      this.lastError = `Falha após ${RECONNECT_MAX_ATTEMPTS} tentativas de reconexão`
      this._setState('disconnected')
      this._emit('reconnect_failed', { attempts: this.reconnectAttempts })
      return
    }

    this.isReconnecting = true
    this.reconnectAttempts++
    this._setState('reconnecting')

    const backoff = Math.min(RECONNECT_DELAY_BASE * Math.pow(2, this.reconnectAttempts - 1), 60000)
    this.log(`Reconectando em ${backoff / 1000}s (tentativa ${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS})`, 'warn')

    this._emit('reconnecting', { attempt: this.reconnectAttempts, delayMs: backoff })

    await delay(backoff)
    this.isReconnecting = false

    if (this.socket) {
      try { this.socket.end() } catch {}
      this.socket = null
    }

    try {
      await this.connect(this.sessionId)
    } catch (err) {
      this.log(`Falha na reconexão ${this.reconnectAttempts}: ${err.message}`, 'error')
      await this._reconnect()
    }
  }

  // ── Internal: Health check ─────────────────────────────────────────────────

  _startHealthCheck() {
    clearInterval(this.healthTimer)
    this.healthTimer = setInterval(async () => {
      if (this.state !== 'connected' || !this.socket) {
        clearInterval(this.healthTimer)
        return
      }

      try {
        // Baileys keepAlive ping
        await this.socket.query({
          tag: 'iq',
          attrs: { to: '@s.whatsapp.net', type: 'get', xmlns: 'w:p' },
          content: [{ tag: 'ping', attrs: {} }]
        }).catch(() => {})

        this.log(`Health check OK | uptime=${Math.floor((Date.now()-this.connectedAt)/1000)}s`, 'debug')
        this._emit('health_ok', { uptime: Math.floor((Date.now()-this.connectedAt)/1000) })

      } catch (err) {
        this.log(`Health check FALHOU: ${err.message}`, 'error')
        this._handleConnected()  // attempt recovery
      }
    }, HEALTH_CHECK_INTERVAL)
  }

  // ── Internal helpers ─────────────────────────────────────────────────────────

  _setState(state) {
    const prev = this.state
    this.state = state
    if (prev !== state) {
      this._emit('state_change', { state, prev, ts: Date.now() })
    }
  }

  _emit(type, data) {
    try { this.onEvent(type, data) } catch {}
  }

  log(msg, level = 'info') {
    const entry = { ts: new Date().toISOString(), msg, level }
    this.logs.unshift(entry)
    if (this.logs.length > 200) this.logs.pop()
    Logger[level === 'debug' ? 'debug' : level === 'error' ? 'error' : level === 'warn' ? 'warn' : level === 'success' ? 'info' : 'info'](msg)
    this._emit('log', entry)
    this._saveLogs()
  }

  _saveLogs() {
    const file = path.join(this.logsDir, `${new Date().toISOString().slice(0,10)}.log`)
    const last  = this.logs[0]
    if (last) fs.appendFile(file, `[${last.ts}] [${last.level.toUpperCase()}] ${last.msg}\n`, () => {})
  }

  _saveMessageLog() {
    const file = path.join(this.logsDir, 'messages.jsonl')
    const last  = this.messageLog[0]
    if (last) fs.appendFile(file, JSON.stringify(last) + '\n', () => {})
  }
}
