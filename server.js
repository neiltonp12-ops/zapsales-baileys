/**
 * ZapSales — Baileys WhatsApp Server v2.0
 * Motor: @whiskeysockets/baileys (multi-device)
 * API:   REST + WebSocket em tempo real
 */

import express from 'express'
import { WebSocketServer } from 'ws'
import cors from 'cors'
import http from 'http'
import path from 'path'
import fs from 'fs'
import { fileURLToPath } from 'url'

import { WhatsAppManager } from './whatsapp-manager.js'
import { Logger } from './logger.js'
import { validatePhone } from './utils.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PORT = process.env.PORT || 3001

// ── Express + HTTP server ─────────────────────────────────────────────────────
const app = express()
const server = http.createServer(app)

app.use(cors({ origin: '*' }))
app.use(express.json({ limit: '10mb' }))

// ── WebSocket server ──────────────────────────────────────────────────────────
const wss = new WebSocketServer({ server, path: '/ws' })

const clients = new Set()

wss.on('connection', (ws, req) => {
  const clientId = `ws_${Date.now()}`
  clients.add(ws)
  Logger.info(`WebSocket conectado: ${clientId} (total: ${clients.size})`)

  // Send current state immediately
  ws.send(JSON.stringify({ type: 'state', data: manager.getState() }))

  ws.on('close', () => {
    clients.delete(ws)
    Logger.info(`WebSocket desconectado: ${clientId} (total: ${clients.size})`)
  })

  ws.on('error', (err) => {
    Logger.error(`WebSocket erro: ${err.message}`)
    clients.delete(ws)
  })
})

// Broadcast to all connected WS clients
function broadcast(type, data) {
  const msg = JSON.stringify({ type, data, ts: Date.now() })
  clients.forEach(ws => {
    if (ws.readyState === 1) { // OPEN
      try { ws.send(msg) } catch {}
    }
  })
}

// ── WhatsApp Manager ──────────────────────────────────────────────────────────
const manager = new WhatsAppManager({
  sessionsDir: path.join(__dirname, '..', 'sessions'),
  logsDir:     path.join(__dirname, '..', 'logs'),
  onEvent: (type, data) => broadcast(type, data)
})

// ── REST API ──────────────────────────────────────────────────────────────────

// GET /api/whatsapp/status
app.get('/api/whatsapp/status', (req, res) => {
  res.json({ success: true, data: manager.getState() })
})

// GET /api/whatsapp/qrcode
app.get('/api/whatsapp/qrcode', (req, res) => {
  const qr = manager.getCurrentQR()
  if (!qr) return res.json({ success: false, error: 'Nenhum QR disponível agora' })
  res.json({ success: true, data: { qr, expiresIn: manager.getQRExpiry() } })
})

// GET /api/whatsapp/logs
app.get('/api/whatsapp/logs', (req, res) => {
  const limit = parseInt(req.query.limit) || 100
  res.json({ success: true, data: manager.getLogs(limit) })
})

// GET /api/whatsapp/messages
app.get('/api/whatsapp/messages', (req, res) => {
  const limit = parseInt(req.query.limit) || 100
  res.json({ success: true, data: manager.getMessageLog(limit) })
})

// POST /api/whatsapp/connect
app.post('/api/whatsapp/connect', async (req, res) => {
  try {
    const { sessionId = 'default' } = req.body
    await manager.connect(sessionId)
    res.json({ success: true, message: 'Conexão iniciada' })
  } catch (err) {
    Logger.error('Connect error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

// POST /api/whatsapp/disconnect
app.post('/api/whatsapp/disconnect', async (req, res) => {
  try {
    await manager.disconnect()
    res.json({ success: true, message: 'Desconectado' })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

// POST /api/whatsapp/send
app.post('/api/whatsapp/send', async (req, res) => {
  try {
    const { phone, message, type = 'text', media } = req.body

    if (!phone || !message) {
      return res.status(400).json({ success: false, error: 'phone e message são obrigatórios' })
    }

    const normalized = validatePhone(phone)
    if (!normalized) {
      return res.status(400).json({
        success: false,
        error: `Número inválido: "${phone}". Use formato: 5511999999999`
      })
    }

    if (manager.getState().status !== 'connected') {
      return res.status(503).json({
        success: false,
        error: 'WhatsApp não está conectado. Estado atual: ' + manager.getState().status
      })
    }

    const result = await manager.sendMessage({ phone: normalized, message, type, media })

    if (result.success) {
      res.json({
        success: true,
        data: { messageId: result.messageId, phone: normalized, status: 'sent' }
      })
    } else {
      res.status(500).json({ success: false, error: result.error })
    }
  } catch (err) {
    Logger.error('Send error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

// POST /api/whatsapp/send-bulk
app.post('/api/whatsapp/send-bulk', async (req, res) => {
  try {
    const { contacts, message, intervalMs = 3000 } = req.body

    if (!contacts?.length || !message) {
      return res.status(400).json({ success: false, error: 'contacts[] e message são obrigatórios' })
    }

    if (manager.getState().status !== 'connected') {
      return res.status(503).json({ success: false, error: 'WhatsApp não conectado' })
    }

    // Starts async bulk send, returns job ID immediately
    const jobId = await manager.startBulkSend({ contacts, message, intervalMs })
    res.json({ success: true, data: { jobId, total: contacts.length } })

  } catch (err) {
    Logger.error('Bulk send error:', err)
    res.status(500).json({ success: false, error: err.message })
  }
})

// POST /api/whatsapp/clear-session
app.post('/api/whatsapp/clear-session', async (req, res) => {
  try {
    await manager.clearSession()
    res.json({ success: true, message: 'Sessão removida' })
  } catch (err) {
    res.status(500).json({ success: false, error: err.message })
  }
})

// Health check
app.get('/health', (_, res) => res.json({ ok: true, uptime: process.uptime() }))

// ── Boot ──────────────────────────────────────────────────────────────────────
server.listen(PORT, async () => {
  Logger.info(`🚀 ZapSales Baileys Server rodando em http://localhost:${PORT}`)
  Logger.info(`📡 WebSocket disponível em ws://localhost:${PORT}/ws`)

  // Auto-connect with saved session on boot
  try {
    await manager.connect('default')
  } catch (err) {
    Logger.warn(`Auto-connect falhou: ${err.message}`)
  }
})

// ── Global error handlers ─────────────────────────────────────────────────────
process.on('uncaughtException', (err) => {
  Logger.error(`UncaughtException: ${err.message}`)
  Logger.error(err.stack)
})

process.on('unhandledRejection', (reason) => {
  Logger.error(`UnhandledRejection: ${reason}`)
})

process.on('SIGTERM', async () => {
  Logger.info('SIGTERM recebido — encerrando graciosamente')
  await manager.disconnect()
  server.close()
  process.exit(0)
})
