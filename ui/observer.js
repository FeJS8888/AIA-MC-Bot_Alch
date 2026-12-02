const $ = id => document.getElementById(id)
const armorSlots = [["head", "头盔"], ["chest", "胸甲"], ["legs", "护腿"], ["feet", "靴子"]]
const pretty = value => String(value || "").replace(/^minecraft:/, "").replaceAll("_", " ")
const setText = (id, value) => { $(id).textContent = value }

function render(data) {
  const status = data.status || {}
  const pos = Array.isArray(status.pos) ? status.pos.map(value => Number(value).toFixed(1)).join(", ") : "—"
  const alive = status.ready && status.alive
  const connection = $("connection")
  connection.textContent = !status.ready ? "等待 Bot 上线" : alive ? "实时连接" : "Bot 已离线"
  connection.className = `connection ${alive ? "ok" : "dead"}`
  setText("player", status.username || "Alch")
  setText("dimension", status.dimension || "等待游戏状态")
  setText("position", pos)
  const health = Math.max(0, Math.min(20, Number(status.health || 0)))
  const food = Math.max(0, Math.min(20, Number(status.food || 0)))
  $("health").style.width = `${health * 5}%`
  $("food").style.width = `${food * 5}%`
  setText("health-label", `${health}/20`)
  setText("food-label", `${food}/20`)
  setText("oxygen", `${status.oxygen ?? 20}/20`)
  setText("held", status.held ? pretty(status.held) : "空手")

  const task = data.execution?.task
  setText("task-title", task?.title || "等待任务")
  setText("task-goal", task?.goal || "当前没有运行中的脚本任务。")
  setText("action", data.execution?.action || "空闲")
  setText("execution-status", data.execution?.status || "—")
  setText("automation-share", `脚本执行 ${Math.round((data.automation?.busyRatio || 0) * 100)}%`)

  const armor = $("armor")
  armor.replaceChildren(...armorSlots.map(([slot, label]) => {
    const card = document.createElement("div")
    card.className = "armor-item"
    const title = document.createElement("span")
    title.textContent = label
    const value = document.createElement("strong")
    value.textContent = pretty(status.armor?.[slot]) || "空"
    card.append(title, value)
    return card
  }))

  const inventory = data.inventory || []
  setText("item-count", `${inventory.length} 种物品`)
  const inventoryNode = $("inventory")
  inventoryNode.className = `inventory ${inventory.length ? "" : "empty"}`
  inventoryNode.replaceChildren(...(inventory.length ? inventory.map(item => {
    const card = document.createElement("div")
    card.className = "inventory-item"
    const name = document.createElement("span")
    name.textContent = pretty(item.name)
    const count = document.createElement("b")
    count.textContent = `×${item.count}`
    card.append(name, count)
    return card
  }) : [document.createTextNode("背包为空")]))

  const hostiles = data.hostiles || []
  setText("hostile-count", `${hostiles.length} 个`)
  const hostileNode = $("hostiles")
  hostileNode.className = `hostiles ${hostiles.length ? "" : "empty"}`
  hostileNode.replaceChildren(...(hostiles.length ? hostiles.map(entity => {
    const card = document.createElement("div")
    card.className = "hostile-item"
    card.textContent = pretty(entity.name)
    const distance = document.createElement("span")
    distance.textContent = Number.isFinite(entity.dist) ? `${entity.dist.toFixed(1)} 格` : "距离未知"
    card.append(distance)
    return card
  }) : [document.createTextNode("未发现可见敌对生物")]))
  setText("updated", data.observedAt ? `世界状态更新于 ${new Date(data.observedAt).toLocaleTimeString()}` : "等待首次更新")
}

async function refresh() {
  try {
    const response = await fetch("/api/observe", { cache: "no-store" })
    const body = await response.json()
    if (!response.ok || !body.ok) throw new Error(body.error || `HTTP ${response.status}`)
    render(body.observation)
  } catch (error) {
    const connection = $("connection")
    connection.textContent = "观察连接中断"
    connection.className = "connection dead"
    setText("updated", error.message)
  }
}

refresh()
setInterval(refresh, 2000)
