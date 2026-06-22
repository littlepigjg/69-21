const { checkService } = require('./checker')
const storage = require('./storage')
const status = require('./status')
const notifier = require('./notifier')
const frequencyManager = require('./frequencyManager')
const { DEFAULT_CONFIG } = require('./constants')
const { clamp } = require('./utils')

const serviceTimers = new Map()
const lastStatuses = new Map()

function getBaseInterval(service) {
  const seconds = clamp(
    Number(service.interval_seconds) || DEFAULT_CONFIG.DEFAULT_INTERVAL_SECONDS,
    DEFAULT_CONFIG.MIN_INTERVAL_SECONDS,
    86400
  )
  return seconds
}

function getInterval(service) {
  const baseInterval = getBaseInterval(service)
  const adaptiveInterval = frequencyManager.getCurrentInterval(service.id)
  const finalInterval = adaptiveInterval !== null ? adaptiveInterval : baseInterval
  return finalInterval * 1000
}

async function runCheck(service) {
  if (!frequencyManager.canRunCheck(service.id)) {
    console.log(`[Scheduler] Global frequency limit reached, skipping check for #${service.id}`)
    return
  }

  const timestamp = new Date().toISOString()
  frequencyManager.recordCheckExecution(service.id)

  let isMaintenance = false
  try {
    const active = await storage.maintenance.getActive(service.id, timestamp)
    isMaintenance = active.length > 0
  } catch (e) {
    console.error(`[Scheduler] Maintenance check error for #${service.id}:`, e.message)
  }

  const rawResult = await checkService(service)
  const checkSuccess = isMaintenance ? true : rawResult.success

  const storedResult = {
    service_id: service.id,
    timestamp,
    success: checkSuccess ? 1 : 0,
    response_time_ms: rawResult.response_time_ms ?? null,
    error_message: isMaintenance ? null : (rawResult.error_message || null),
    status_code: rawResult.status_code ?? null,
    is_maintenance: isMaintenance ? 1 : 0
  }

  try {
    await storage.checkResults.insert(storedResult)
  } catch (e) {
    console.error(`[Scheduler] DB insert error for ${service.name}:`, e.message)
  }

  let frequencyChanged = false
  try {
    const freqResult = await frequencyManager.processCheckResult(
      service.id,
      checkSuccess,
      isMaintenance
    )
    frequencyChanged = freqResult.changed

    if (frequencyChanged) {
      const timerEntry = serviceTimers.get(service.id)
      if (timerEntry && timerEntry.service) {
        updateServiceInterval(service.id, freqResult.interval)
      }
    }
  } catch (e) {
    console.error(`[Scheduler] Frequency adjustment error for ${service.name}:`, e.message)
  }

  try {
    const summary = await status.getServiceSummary(service.id)
    const frequencyInfo = frequencyManager.getFrequencyInfo(service.id)
    notifier.notifyNewCheck(service.id, storedResult, summary, frequencyInfo)

    const previous = lastStatuses.get(service.id)
    if (previous !== summary.status) {
      lastStatuses.set(service.id, summary.status)
      if (previous !== undefined) {
        notifier.notifyStatusChange(service.id, summary.status, summary)
      }
    }
  } catch (e) {
    console.error(`[Scheduler] Summary calc error for ${service.name}:`, e.message)
  }
}

function updateServiceInterval(serviceId, newIntervalSeconds) {
  const existing = serviceTimers.get(serviceId)
  if (!existing) return

  const newIntervalMs = newIntervalSeconds * 1000
  if (existing.interval === newIntervalMs) return

  clearInterval(existing.timer)

  const timer = setInterval(() => {
    runCheck(existing.service).catch(err => {
      console.error(`[Scheduler] Check error for ${existing.service.name}:`, err.message)
    })
  }, newIntervalMs)

  serviceTimers.set(serviceId, { ...existing, timer, interval: newIntervalMs })
  console.log(`[Scheduler] Updated interval for service #${serviceId} to ${newIntervalSeconds}s`)
}

function startServiceCheck(service) {
  stopServiceCheck(service.id)

  if (!service.enabled) return

  const baseInterval = getBaseInterval(service)
  frequencyManager.initService(service.id, baseInterval)

  const interval = getInterval(service)

  runCheck(service).catch(err => {
    console.error(`[Scheduler] Initial check error for ${service.name}:`, err.message)
  })

  const timer = setInterval(() => {
    runCheck(service).catch(err => {
      console.error(`[Scheduler] Check error for ${service.name}:`, err.message)
    })
  }, interval)

  serviceTimers.set(service.id, { timer, interval, service })
  console.log(`[Scheduler] Started monitoring "${service.name}" every ${interval / 1000}s`)
}

function stopServiceCheck(serviceId) {
  const existing = serviceTimers.get(serviceId)
  if (existing) {
    clearInterval(existing.timer)
    serviceTimers.delete(serviceId)
    lastStatuses.delete(serviceId)
    frequencyManager.removeService(serviceId)
    console.log(`[Scheduler] Stopped monitoring service #${serviceId}`)
  }
}

function restartServiceCheck(service) {
  stopServiceCheck(service.id)
  startServiceCheck(service)
}

async function startAll() {
  let allServices = []
  try {
    allServices = await storage.services.getAll()
  } catch (e) {
    console.error('[Scheduler] Failed to load services:', e.message)
    return
  }
  for (const svc of allServices) {
    if (svc.enabled) {
      startServiceCheck(svc)
    }
  }
  console.log(`[Scheduler] Started ${allServices.filter(s => s.enabled).length}/${allServices.length} service monitors`)
}

function stopAll() {
  for (const id of [...serviceTimers.keys()]) {
    stopServiceCheck(id)
  }
}

function reloadAll() {
  stopAll()
  startAll()
}

function isMonitoring(serviceId) {
  return serviceTimers.has(serviceId)
}

function listMonitoredIds() {
  return [...serviceTimers.keys()]
}

function getFrequencyInfo(serviceId) {
  return frequencyManager.getFrequencyInfo(serviceId)
}

function getAllFrequencyStates() {
  return frequencyManager.getAllStates()
}

function getGlobalFrequencyStats() {
  return frequencyManager.getGlobalStats()
}

module.exports = {
  startAll,
  stopAll,
  reloadAll,
  startServiceCheck,
  stopServiceCheck,
  restartServiceCheck,
  isMonitoring,
  listMonitoredIds,
  runCheck,
  getInterval,
  getBaseInterval,
  getFrequencyInfo,
  getAllFrequencyStates,
  getGlobalFrequencyStats
}
