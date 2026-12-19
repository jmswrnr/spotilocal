import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const MAX_LOG_BYTES = 1024 * 1024 // 1 MB
const MAX_DETAIL_CHARS = 16 * 1024 // 16 KB

const getLogFilePath = (): string | null => {
  try {
    const userData = app?.getPath?.('userData')
    if (!userData) return null
    const logsDir = path.join(userData, 'logs')
    fs.mkdirSync(logsDir, { recursive: true })
    return path.join(logsDir, 'spotilocal.log')
  } catch {
    return null
  }
}

const rotateIfNeeded = (logPath: string) => {
  let stat: fs.Stats
  try {
    stat = fs.statSync(logPath)
  } catch {
    // Log file may not exist yet on first write.
    return
  }
  if (stat.size < MAX_LOG_BYTES) {
    return
  }
  const rotatedPath = `${logPath}.1`
  try {
    try {
      fs.unlinkSync(rotatedPath)
    } catch {
      // Rotated log file may not exist yet.
    }
    fs.renameSync(logPath, rotatedPath)
  } catch {
    // If rotation fails (e.g., spotilocal.log.1 is locked on Windows), prevent unbounded
    // growth by truncating spotilocal.log once it reaches 2x the rotation threshold.
    if (stat.size >= MAX_LOG_BYTES * 2) {
      try {
        fs.truncateSync(logPath, 0)
      } catch {
        // Best-effort only.
      }
    }
  }
}

const capDetailString = (raw: string): string => {
  if (raw.length <= MAX_DETAIL_CHARS) {
    return raw
  }
  return `${raw.slice(0, MAX_DETAIL_CHARS)}... [truncated ${raw.length - MAX_DETAIL_CHARS} chars]`
}

const safeToString = (value: unknown): string => {
  try {
    return String(value)
  } catch {
    return '[unserializable]'
  }
}

const formatError = (value: unknown): string => {
  let formatted: string
  if (value instanceof Error) {
    try {
      if (typeof value.stack === 'string' && value.stack.length > 0) {
        formatted = value.stack
      } else {
        formatted = `${safeToString(value.name)}: ${safeToString(value.message)}`
      }
    } catch {
      formatted = '[unserializable Error]'
    }
  } else if (typeof value === 'string') {
    formatted = value
  } else {
    try {
      formatted = JSON.stringify(value) ?? safeToString(value)
    } catch {
      formatted = safeToString(value)
    }
  }
  return capDetailString(formatted)
}

const writeLog = (
  level: 'INFO' | 'WARN' | 'ERROR',
  scope: string,
  message: string,
  detail?: unknown
) => {
  const timestamp = new Date().toISOString()
  const suffix = detail !== undefined ? ` | ${formatError(detail)}` : ''
  const line = `[${timestamp}] [${level}] [${scope}] ${message}${suffix}\n`

  if (level === 'ERROR') {
    console.error(line.trimEnd())
  } else if (level === 'WARN') {
    console.warn(line.trimEnd())
  }

  const logPath = getLogFilePath()
  if (!logPath) {
    return
  }
  try {
    rotateIfNeeded(logPath)
    fs.appendFileSync(logPath, line, 'utf-8')
  } catch {
    // Never throw from logger if disk is read-only or unavailable.
  }
}

export const logger = {
  info: (scope: string, message: string, detail?: unknown) =>
    writeLog('INFO', scope, message, detail),
  warn: (scope: string, message: string, detail?: unknown) =>
    writeLog('WARN', scope, message, detail),
  error: (scope: string, message: string, detail?: unknown) =>
    writeLog('ERROR', scope, message, detail)
}
