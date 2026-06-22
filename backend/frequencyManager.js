const config = require('./config')
const storage = require('./storage')
const notifier = require('./notifier')
const { FREQUENCY_LEVELS } = require('./constants')
const { clamp } = require('./utils')

class FrequencyState {
  constructor(serviceId, baseInterval) {
    this.serviceId = serviceId
    this.baseInterval = baseInterval
    this.currentInterval = baseInterval
    this.targetInterval = baseInterval
    this.consecutiveFailures = 0
    this.consecutiveSuccesses = 0
    this.lastLevel = FREQUENCY_LEVELS.NORMAL
    this.currentLevel = FREQUENCY_LEVELS.NORMAL
    this.transitionProgress = 0
    this.pendingDirection = null
    this.debounceCounter = 0
    this.lastChangeTime = null
    this.checksInCurrentMinute = 0
    this.lastCheckMinute = null
  }

  reset() {
    this.consecutiveFailures = 0
    this.consecutiveSuccesses = 0
    this.debounceCounter = 0
    this.pendingDirection = null
  }
}

const serviceStates = new Map()
const checkTimestamps = []
let globalChecksThisMinute = 0
let lastGlobalMinute = null

function getAdaptiveConfig() {
  return config.adaptiveFrequency || {
    enabled: true,
    minIntervalSeconds: 5,
    mediumIntervalSeconds: 10,
    defaultIntervalSeconds: 30,
    failuresToMedium: 3,
    failuresToMin: 5,
    successesToRecover: 5,
    debounceChecks: 2,
    smoothTransition: true,
    transitionSteps: 3,
    globalMaxChecksPerMinute: 60,
    highFrequencyThresholdSeconds: 10
  }
}

function getIntervalForLevel(level, baseInterval) {
  const ac = getAdaptiveConfig()
  switch (level) {
    case FREQUENCY_LEVELS.HIGH:
      return ac.minIntervalSeconds
    case FREQUENCY_LEVELS.MEDIUM:
      return ac.mediumIntervalSeconds
    case FREQUENCY_LEVELS.NORMAL:
    default:
      return baseInterval
  }
}

function getLevelForInterval(interval, baseInterval) {
  const ac = getAdaptiveConfig()
  if (interval <= ac.minIntervalSeconds) return FREQUENCY_LEVELS.HIGH
  if (interval <= ac.mediumIntervalSeconds) return FREQUENCY_LEVELS.MEDIUM
  return FREQUENCY_LEVELS.NORMAL
}

function initService(serviceId, baseInterval) {
  if (!serviceStates.has(serviceId)) {
    serviceStates.set(serviceId, new FrequencyState(serviceId, baseInterval))
  }
  return serviceStates.get(serviceId)
}

function removeService(serviceId) {
  serviceStates.delete(serviceId)
}

function getState(serviceId) {
  return serviceStates.get(serviceId)
}

function getCurrentInterval(serviceId) {
  const state = serviceStates.get(serviceId)
  if (!state) return null
  return state.currentInterval
}

function getFrequencyInfo(serviceId) {
  const state = serviceStates.get(serviceId)
  const ac = getAdaptiveConfig()
  if (!state) {
    return null
  }
  return {
    currentInterval: state.currentInterval,
    targetInterval: state.targetInterval,
    baseInterval: state.baseInterval,
    level: state.currentLevel,
    consecutiveFailures: state.consecutiveFailures,
    consecutiveSuccesses: state.consecutiveSuccesses,
    isHighFrequency: state.currentInterval <= ac.highFrequencyThresholdSeconds,
    isAdjusting: state.currentInterval !== state.targetInterval
  }
}

function updateGlobalCheckCounter() {
  const now = new Date()
  const currentMinute = Math.floor(now.getTime() / 60000)

  if (lastGlobalMinute !== currentMinute) {
    lastGlobalMinute = currentMinute
    globalChecksThisMinute = 0
  }

  const oneMinuteAgo = now.getTime() - 60000
  while (checkTimestamps.length > 0 && checkTimestamps[0] < oneMinuteAgo) {
    checkTimestamps.shift()
  }

  globalChecksThisMinute = checkTimestamps.length
}

function canRunCheck(serviceId) {
  const ac = getAdaptiveConfig()
  if (!ac.enabled) return true

  updateGlobalCheckCounter()

  if (globalChecksThisMinute >= ac.globalMaxChecksPerMinute) {
    return false
  }

  const state = serviceStates.get(serviceId)
  if (!state) return true

  const now = new Date()
  const currentMinute = Math.floor(now.getTime() / 60000)
  if (state.lastCheckMinute !== currentMinute) {
    state.lastCheckMinute = currentMinute
    state.checksInCurrentMinute = 0
  }

  const maxPerServicePerMinute = Math.ceil(60 / ac.minIntervalSeconds)
  if (state.checksInCurrentMinute >= maxPerServicePerMinute) {
    return false
  }

  return true
}

function recordCheckExecution(serviceId) {
  const now = Date.now()
  checkTimestamps.push(now)

  const state = serviceStates.get(serviceId)
  if (state) {
    state.checksInCurrentMinute++
  }

  updateGlobalCheckCounter()
}

async function logFrequencyChange(serviceId, oldInterval, newInterval, reason, metadata = {}) {
  const logEntry = {
    service_id: serviceId,
    old_interval_seconds: oldInterval,
    new_interval_seconds: newInterval,
    reason,
    metadata: JSON.stringify(metadata),
    timestamp: new Date().toISOString()
  }

  try {
    if (storage && storage.frequencyLogs && typeof storage.frequencyLogs.insert === 'function') {
      await storage.frequencyLogs.insert(logEntry)
    }
  } catch (e) {
    console.warn(`[FrequencyManager] Log insert warning for #${serviceId}:`, e.message)
  }

  console.log(`[FrequencyManager] Service #${serviceId} interval changed: ${oldInterval}s → ${newInterval}s (${reason})`)

  try {
    if (notifier && typeof notifier.notifyFrequencyChange === 'function') {
      notifier.notifyFrequencyChange(serviceId, {
        oldInterval,
        newInterval,
        reason,
        level: getLevelForInterval(newInterval, metadata.baseInterval || newInterval),
        ...metadata
      })
    }
  } catch (e) {
    console.warn(`[FrequencyManager] Notification warning for #${serviceId}:`, e.message)
  }
}

function calculateSmoothTransition(state, targetInterval) {
  const ac = getAdaptiveConfig()
  if (!ac.smoothTransition) {
    return targetInterval
  }

  const diff = targetInterval - state.currentInterval
  if (Math.abs(diff) < 1) {
    return targetInterval
  }

  const steps = ac.transitionSteps
  const stepSize = diff / steps
  const nextInterval = state.currentInterval + stepSize

  return clamp(
    Math.round(nextInterval),
    ac.minIntervalSeconds,
    state.baseInterval
  )
}

function calculateTargetInterval(state, isSuccess, isMaintenance) {
  const ac = getAdaptiveConfig()

  if (isMaintenance) {
    return state.baseInterval
  }

  if (isSuccess) {
    state.consecutiveSuccesses++
    state.consecutiveFailures = 0

    if (state.currentLevel === FREQUENCY_LEVELS.NORMAL) {
      state.debounceCounter = 0
      state.pendingDirection = null
      return state.baseInterval
    }

    if (state.consecutiveSuccesses >= ac.successesToRecover) {
      if (state.currentLevel === FREQUENCY_LEVELS.HIGH) {
        if (ac.debounceChecks > 0) {
          if (state.pendingDirection !== 'up') {
            state.pendingDirection = 'up'
            state.debounceCounter = 1
            return state.currentInterval
          }
          state.debounceCounter++
          if (state.debounceCounter < ac.debounceChecks) {
            return state.currentInterval
          }
        }
        state.debounceCounter = 0
        state.pendingDirection = null
        state.consecutiveSuccesses = 0
        return getIntervalForLevel(FREQUENCY_LEVELS.MEDIUM, state.baseInterval)
      }

      if (state.currentLevel === FREQUENCY_LEVELS.MEDIUM) {
        if (ac.debounceChecks > 0) {
          if (state.pendingDirection !== 'up') {
            state.pendingDirection = 'up'
            state.debounceCounter = 1
            return state.currentInterval
          }
          state.debounceCounter++
          if (state.debounceCounter < ac.debounceChecks) {
            return state.currentInterval
          }
        }
        state.debounceCounter = 0
        state.pendingDirection = null
        state.consecutiveSuccesses = 0
        return state.baseInterval
      }
    }

    return state.currentInterval
  } else {
    state.consecutiveFailures++
    state.consecutiveSuccesses = 0

    if (state.currentLevel === FREQUENCY_LEVELS.HIGH) {
      return getIntervalForLevel(FREQUENCY_LEVELS.HIGH, state.baseInterval)
    }

    if (state.consecutiveFailures >= ac.failuresToMin && state.currentLevel === FREQUENCY_LEVELS.MEDIUM) {
      if (ac.debounceChecks > 0) {
        if (state.pendingDirection !== 'down') {
          state.pendingDirection = 'down'
          state.debounceCounter = 1
          return state.currentInterval
        }
        state.debounceCounter++
        if (state.debounceCounter < ac.debounceChecks) {
          return state.currentInterval
        }
      }
      state.debounceCounter = 0
      state.pendingDirection = null
      state.consecutiveFailures = 0
      return getIntervalForLevel(FREQUENCY_LEVELS.HIGH, state.baseInterval)
    }

    if (state.consecutiveFailures >= ac.failuresToMedium && state.currentLevel === FREQUENCY_LEVELS.NORMAL) {
      if (ac.debounceChecks > 0) {
        if (state.pendingDirection !== 'down') {
          state.pendingDirection = 'down'
          state.debounceCounter = 1
          return state.currentInterval
        }
        state.debounceCounter++
        if (state.debounceCounter < ac.debounceChecks) {
          return state.currentInterval
        }
      }
      state.debounceCounter = 0
      state.pendingDirection = null
      state.consecutiveFailures = 0
      return getIntervalForLevel(FREQUENCY_LEVELS.MEDIUM, state.baseInterval)
    }

    return state.currentInterval
  }
}

async function processCheckResult(serviceId, isSuccess, isMaintenance = false) {
  const ac = getAdaptiveConfig()
  if (!ac.enabled) {
    return { changed: false, interval: null }
  }

  const state = serviceStates.get(serviceId)
  if (!state) {
    return { changed: false, interval: null }
  }

  const oldInterval = state.currentInterval
  const oldLevel = state.currentLevel

  if (isMaintenance) {
    state.reset()
    state.targetInterval = state.baseInterval
    state.currentInterval = state.baseInterval
    state.currentLevel = FREQUENCY_LEVELS.NORMAL

    if (oldInterval !== state.currentInterval) {
      state.lastChangeTime = new Date().toISOString()
      await logFrequencyChange(serviceId, oldInterval, state.currentInterval, 'maintenance_mode', {
        baseInterval: state.baseInterval,
        consecutiveFailures: state.consecutiveFailures,
        consecutiveSuccesses: state.consecutiveSuccesses
      })
      return { changed: true, interval: state.currentInterval, level: state.currentLevel }
    }
    return { changed: false, interval: state.currentInterval }
  }

  const newTargetInterval = calculateTargetInterval(state, isSuccess, isMaintenance)
  state.targetInterval = newTargetInterval

  const newLevel = getLevelForInterval(newTargetInterval, state.baseInterval)

  if (state.currentInterval === newTargetInterval) {
    state.currentLevel = newLevel
    return { changed: false, interval: state.currentInterval }
  }

  const nextInterval = calculateSmoothTransition(state, newTargetInterval)

  if (Math.abs(nextInterval - state.currentInterval) < 0.5) {
    state.currentInterval = newTargetInterval
    state.currentLevel = newLevel
    state.transitionProgress = 0
  } else {
    state.currentInterval = nextInterval
    state.currentLevel = getLevelForInterval(nextInterval, state.baseInterval)
    state.transitionProgress++
  }

  state.lastLevel = oldLevel
  state.lastChangeTime = new Date().toISOString()

  const reason = isSuccess ? 'recovery' : 'degradation'
  await logFrequencyChange(serviceId, oldInterval, state.currentInterval, reason, {
    baseInterval: state.baseInterval,
    targetInterval: state.targetInterval,
    consecutiveFailures: state.consecutiveFailures,
    consecutiveSuccesses: state.consecutiveSuccesses,
    oldLevel,
    newLevel: state.currentLevel,
    isSmooth: ac.smoothTransition && state.currentInterval !== state.targetInterval
  })

  return {
    changed: true,
    interval: state.currentInterval,
    targetInterval: state.targetInterval,
    level: state.currentLevel,
    isAdjusting: state.currentInterval !== state.targetInterval
  }
}

function getAllStates() {
  const result = []
  for (const [serviceId, state] of serviceStates.entries()) {
    result.push({
      serviceId,
      ...getFrequencyInfo(serviceId)
    })
  }
  return result
}

function getGlobalStats() {
  updateGlobalCheckCounter()
  const ac = getAdaptiveConfig()
  return {
    checksLastMinute: globalChecksThisMinute,
    maxChecksPerMinute: ac.globalMaxChecksPerMinute,
    utilizationPercent: Math.round((globalChecksThisMinute / ac.globalMaxChecksPerMinute) * 100),
    adaptiveEnabled: ac.enabled,
    totalServices: serviceStates.size,
    highFrequencyServices: [...serviceStates.values()].filter(
      s => s.currentInterval <= ac.highFrequencyThresholdSeconds
    ).length
  }
}

module.exports = {
  initService,
  removeService,
  getState,
  getCurrentInterval,
  getFrequencyInfo,
  processCheckResult,
  canRunCheck,
  recordCheckExecution,
  getAllStates,
  getGlobalStats,
  getIntervalForLevel,
  getLevelForInterval
}
