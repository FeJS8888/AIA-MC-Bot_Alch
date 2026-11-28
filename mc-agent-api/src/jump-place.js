'use strict'

function waitForPosition (bot, active, reached, timeoutMs) {
  return new Promise(resolve => {
    const finish = result => {
      clearTimeout(timer)
      bot.removeListener('physicsTick', onTick)
      bot.removeListener('end', onEnd)
      resolve(result)
    }
    const onEnd = () => finish(false)
    const onTick = () => {
      if (!active()) return finish(false)
      if (reached(bot.entity)) finish(true)
    }
    const timer = setTimeout(onEnd, timeoutMs)
    bot.once('end', onEnd)
    bot.on('physicsTick', onTick)
  })
}

async function jumpPlace (bot, target, support, active) {
  if (!active()) return false
  const { position, onGround } = bot.entity
  const inColumn = pos => Math.floor(pos.x) === target.x && Math.floor(pos.z) === target.z
  if (!onGround || !inColumn(position) || Math.abs(position.y - target.y) > 0.05) return false
  await bot.lookAt(target.offset(0.5, 0, 0.5), true)
  if (!active()) return false
  const airborne = waitForPosition(bot, active, e => inColumn(e.position) && e.position.y >= target.y + 1.01, 700)
  try {
    bot.setControlState('jump', true)
    if (!await airborne || !active()) return false
    const feet = bot.entity.position
    if (!inColumn(feet) || feet.y < target.y + 1.01) return false
    bot.setControlState('jump', false)
    // The physics tick has sent the airborne position by the time this
    // continuation runs. Pre-aiming keeps placement within that jump.
    await bot._placeBlockWithOptions(support, target.minus(support.position), { forceLook: 'ignore', swingArm: 'right' })
    return active() && ((bot.entity.onGround && bot.entity.position.floored().equals(target.offset(0, 1, 0))) ||
      await waitForPosition(bot, active, e => e.onGround && e.position.floored().equals(target.offset(0, 1, 0)), 700))
  } finally {
    bot.setControlState('jump', false)
  }
}

module.exports = { jumpPlace }
