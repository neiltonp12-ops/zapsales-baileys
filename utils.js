/**
 * Utils — Phone validation, helpers
 */

/**
 * Normalizes a phone number to E.164 format for Brazil (55XX9XXXXXXXX).
 * Returns null if the number cannot be reliably normalized.
 */
export function validatePhone(raw) {
  if (!raw) return null
  const digits = String(raw).replace(/\D/g, '')

  // Already full BR number (13 digits: 55 + DDD 2 + 9 + 8)
  if (digits.length === 13 && digits.startsWith('55')) return digits

  // BR with country code, 12 digits (landline or old mobile without 9th digit)
  if (digits.length === 12 && digits.startsWith('55')) {
    const num = digits.substring(4)
    // Add 9th digit for mobile numbers (first digit >= 6)
    if (num.length === 8 && parseInt(num[0]) >= 6) {
      return '55' + digits.substring(2, 4) + '9' + num
    }
    return digits
  }

  // 11 digits: DDD + 9 + 8 (no country code)
  if (digits.length === 11) return '55' + digits

  // 10 digits: DDD + 8 digits (add 9th digit for mobile)
  if (digits.length === 10) {
    const ddd = digits.substring(0, 2)
    const num = digits.substring(2)
    if (parseInt(num[0]) >= 6) return '55' + ddd + '9' + num
    return '55' + digits
  }

  // International numbers (non-BR) — accept as-is if >= 10 digits
  if (digits.length >= 10 && digits.length <= 15 && !digits.startsWith('0')) {
    return digits
  }

  return null
}

/**
 * Sleep / delay helper
 */
export function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

/**
 * Format seconds to human readable uptime
 */
export function formatUptime(seconds) {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = seconds % 60
  if (h > 0) return `${h}h ${m}m ${s}s`
  if (m > 0) return `${m}m ${s}s`
  return `${s}s`
}

/**
 * Sanitize message content
 */
export function sanitizeMessage(msg) {
  if (!msg || typeof msg !== 'string') return ''
  return msg.trim().substring(0, 4096) // WhatsApp message limit
}
