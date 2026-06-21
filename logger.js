/**
 * Logger — Structured console output
 */

const COLORS = {
  reset:   '\x1b[0m',
  green:   '\x1b[32m',
  yellow:  '\x1b[33m',
  red:     '\x1b[31m',
  cyan:    '\x1b[36m',
  gray:    '\x1b[90m',
  white:   '\x1b[37m',
  bold:    '\x1b[1m',
}

function ts() {
  return new Date().toLocaleTimeString('pt-BR', { hour12: false })
}

export const Logger = {
  info(msg, ...args) {
    console.log(`${COLORS.gray}[${ts()}]${COLORS.reset} ${COLORS.cyan}ℹ${COLORS.reset} ${msg}`, ...args)
  },
  success(msg, ...args) {
    console.log(`${COLORS.gray}[${ts()}]${COLORS.reset} ${COLORS.green}✓${COLORS.reset} ${msg}`, ...args)
  },
  warn(msg, ...args) {
    console.warn(`${COLORS.gray}[${ts()}]${COLORS.reset} ${COLORS.yellow}⚠${COLORS.reset} ${msg}`, ...args)
  },
  error(msg, ...args) {
    console.error(`${COLORS.gray}[${ts()}]${COLORS.reset} ${COLORS.red}✕${COLORS.reset} ${msg}`, ...args)
  },
  debug(msg, ...args) {
    if (process.env.DEBUG) {
      console.log(`${COLORS.gray}[${ts()}] 🐛 ${msg}${COLORS.reset}`, ...args)
    }
  }
}
