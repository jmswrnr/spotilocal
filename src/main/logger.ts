import { app } from 'electron'
import fs from 'node:fs'
import path from 'node:path'

const MAX_LOG_BYTES = 1024 * 1024 // 1 MB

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
  try {
    const stat = fs.statSync(logPath)
    if (stat.size >= MAX_LOG_BYTES) {
      const rotatedPath = `${logPath}.1`
      try {
        fs.unlinkSync(rotatedPath)
      } catch {
        // Rotated log file may not exist yet.
      }
      fs.renameSync(logPath, rotatedPath)
    }
  } catch {
    // Log file may not exist yet on first write.
  }
}

const formatError = (value: unknown): string => {
  if (value instanceof Error) {
    return value.stack || `${value.name}: ${value.message}`
  }
  if (typeof value === 'string') {
    return value
  }
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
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
