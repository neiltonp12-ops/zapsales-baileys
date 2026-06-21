# ZapSales — Baileys Server

Motor WhatsApp via Baileys (multi-device, sem API oficial).

## Instalação

```bash
cd zapsales-baileys
npm install
npm start
```

## Endpoints

| Método | URL | Descrição |
|--------|-----|-----------|
| GET  | /api/whatsapp/status     | Estado atual da conexão |
| GET  | /api/whatsapp/qrcode     | QR Code em base64 |
| GET  | /api/whatsapp/logs       | Log de atividade |
| GET  | /api/whatsapp/messages   | Histórico de mensagens |
| POST | /api/whatsapp/connect    | Iniciar conexão |
| POST | /api/whatsapp/disconnect | Desconectar |
| POST | /api/whatsapp/send       | Enviar mensagem |
| POST | /api/whatsapp/send-bulk  | Disparo em massa |
| POST | /api/whatsapp/clear-session | Limpar sessão |
| GET  | /health                  | Health check |

## WebSocket

Conecte em `ws://localhost:3001/ws` para receber eventos em tempo real:

| Evento | Payload |
|--------|---------|
| `state`          | Estado atual completo |
| `qr`             | `{ qr: "data:image/png;base64,...", expiresIn: 60 }` |
| `qr_expired`     | `{}` |
| `connected`      | `{ phone, connectedAt }` |
| `reconnecting`   | `{ attempt, delayMs }` |
| `disconnected`   | `{}` |
| `session_invalid`| `{ reason }` |
| `message_sent`   | `{ to, message, waMsgId, status }` |
| `message_failed` | `{ to, message, error }` |
| `message_ack`    | `{ waMsgId, ack }` — ack levels: pending→server_ack→device_ack→read |
| `message_received`| `{ from, content }` |
| `bulk_started`   | `{ jobId, total }` |
| `bulk_progress`  | `{ jobId, sent, failed, progress, total }` |
| `bulk_completed` | `{ jobId, sent, failed, total }` |
| `log`            | `{ ts, msg, level }` |
| `health_ok`      | `{ uptime }` |

## Variáveis de ambiente

```env
PORT=3001          # Porta do servidor (padrão: 3001)
DEBUG=1            # Ativa logs de debug
```

## Estrutura de pastas

```
zapsales-baileys/
├── src/
│   ├── server.js           # Express + WebSocket
│   ├── whatsapp-manager.js # Motor Baileys
│   ├── logger.js           # Logger colorido
│   └── utils.js            # Utilitários
├── sessions/               # Sessões WhatsApp (auto-criado)
├── logs/                   # Logs diários (auto-criado)
└── package.json
```

## Como funciona

1. `npm start` inicia o servidor
2. Abre `zapsales.html` no navegador
3. Va em **WhatsApp → Iniciar conexão**
4. Escaneie o QR Code com seu celular
5. Sessão é salva automaticamente — não precisa escanear de novo

## Segurança

- Sessões salvas em `sessions/` (não versionar no git)
- Reconexão automática com backoff exponencial (5s → 10s → 20s → ... → 60s)
- Detecção de logout/banimento — limpa sessão automaticamente
- Health check a cada 30 segundos
