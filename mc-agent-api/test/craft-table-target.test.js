'use strict'

const assert = require('node:assert/strict')
const { test } = require('node:test')
const { Vec3 } = require('vec3')
const { api, Session, configure } = require('../src/session')

test('craft honors the table position selected by the native planner', async () => {
  configure({ config: {}, createReadiness: () => ({ guardsWorld: false, isReady: () => true }) })
  let searchedForAnyTable = false
  const bot = {
    entity: { position: new Vec3(0, 64, 0) },
    game: { dimension: 'overworld' },
    recipesAll: (_id, _metadata, useTable) => useTable ? [{ delta: [] }] : [],
    recipeBook: new Map(),
    blockAt: position => ({ name: position.x === 4 && position.y === 64 && position.z === 4 ? 'stone' : 'crafting_table', position }),
    findBlock: () => { searchedForAnyTable = true; return { name: 'crafting_table' } }
  }
  const session = new Session('test-token', 'TestBot', { name: 'TestBot' }, {})
  session.bot = bot
  session.mcData = { itemsByName: { stone_pickaxe: { id: 1 } } }
  session.worldReady = true
  await assert.rejects(
    api.craft(session, { item: 'stone_pickaxe', count: 1, table: [4, 64, 4] }),
    { code: 'wrong_facility' }
  )
  assert.equal(searchedForAnyTable, false)
})
