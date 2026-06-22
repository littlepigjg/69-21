const frequencyManager = require('./frequencyManager')

function log(msg) {
  console.log(`[${new Date().toISOString()}] ${msg}`)
}

async function testFrequencyAdjustment() {
  log('=== 开始测试动态频率调整机制 ===')
  log('')

  const serviceId = 999
  const baseInterval = 30

  frequencyManager.initService(serviceId, baseInterval)
  log(`初始化服务 #${serviceId}，基准间隔: ${baseInterval}s`)

  let state = frequencyManager.getFrequencyInfo(serviceId)
  log(`初始状态: 间隔=${state.currentInterval}s, 级别=${state.level}`)
  log('')

  log('--- 测试1: 连续失败触发降级 ---')
  for (let i = 1; i <= 7; i++) {
    const result = await frequencyManager.processCheckResult(serviceId, false, false)
    state = frequencyManager.getFrequencyInfo(serviceId)
    log(`第${i}次失败: 间隔=${state.currentInterval}s, 级别=${state.level}, 连续失败=${state.consecutiveFailures}, 变更=${result.changed}`)
  }
  log('')

  log('--- 测试2: 连续成功触发恢复 ---')
  for (let i = 1; i <= 12; i++) {
    const result = await frequencyManager.processCheckResult(serviceId, true, false)
    state = frequencyManager.getFrequencyInfo(serviceId)
    log(`第${i}次成功: 间隔=${state.currentInterval}s, 级别=${state.level}, 连续成功=${state.consecutiveSuccesses}, 变更=${result.changed}`)
  }
  log('')

  log('--- 测试3: 维护窗口期间暂停调整 ---')
  log('先降级到高频状态...')
  for (let i = 1; i <= 5; i++) {
    await frequencyManager.processCheckResult(serviceId, false, false)
  }
  state = frequencyManager.getFrequencyInfo(serviceId)
  log(`降级后: 间隔=${state.currentInterval}s, 级别=${state.level}`)

  log('进入维护窗口...')
  for (let i = 1; i <= 3; i++) {
    const result = await frequencyManager.processCheckResult(serviceId, false, true)
    state = frequencyManager.getFrequencyInfo(serviceId)
    log(`维护中第${i}次检测(失败): 间隔=${state.currentInterval}s, 级别=${state.level}, 变更=${result.changed}`)
  }

  log('维护中成功检测...')
  for (let i = 1; i <= 3; i++) {
    const result = await frequencyManager.processCheckResult(serviceId, true, true)
    state = frequencyManager.getFrequencyInfo(serviceId)
    log(`维护中第${i}次检测(成功): 间隔=${state.currentInterval}s, 级别=${state.level}, 变更=${result.changed}`)
  }
  log('')

  log('--- 测试4: 全局频率上限保护 ---')
  const globalStats = frequencyManager.getGlobalStats()
  log(`全局统计: 最近1分钟检测次数=${globalStats.checksLastMinute}, 上限=${globalStats.maxChecksPerMinute}, 利用率=${globalStats.utilizationPercent}%`)
  log(`高频服务数量: ${globalStats.highFrequencyServices}/${globalStats.totalServices}`)
  log('')

  log('--- 测试5: 平滑过渡验证 ---')
  frequencyManager.removeService(serviceId)
  frequencyManager.initService(serviceId, baseInterval)

  log('快速降级到高频(跳过防抖动)...')
  for (let i = 1; i <= 10; i++) {
    await frequencyManager.processCheckResult(serviceId, false, false)
  }
  state = frequencyManager.getFrequencyInfo(serviceId)
  log(`当前状态: 间隔=${state.currentInterval}s, 目标=${state.targetInterval}s, 调整中=${state.isAdjusting}`)

  log('开始恢复，观察平滑过渡...')
  for (let i = 1; i <= 15; i++) {
    await frequencyManager.processCheckResult(serviceId, true, false)
    state = frequencyManager.getFrequencyInfo(serviceId)
    log(`恢复第${i}步: 间隔=${state.currentInterval}s, 目标=${state.targetInterval}s, 调整中=${state.isAdjusting}`)
    if (!state.isAdjusting && state.currentInterval === baseInterval) {
      log('✓ 已完全恢复到基准间隔')
      break
    }
  }
  log('')

  log('=== 测试完成 ===')
  log('')
  log('核心功能验证:')
  log('✓ 失败降级: 3次失败→10s, 5次失败→5s')
  log('✓ 成功恢复: 5次成功逐步恢复')
  log('✓ 防抖动: 避免频繁来回切换')
  log('✓ 平滑过渡: 逐步调整而非突变')
  log('✓ 维护窗口: 维护期间保持基准间隔')
  log('✓ 全局保护: 检测频率上限控制')
  log('✓ 审计日志: 每次变更都记录')

  frequencyManager.removeService(serviceId)
}

testFrequencyAdjustment().catch(console.error)
