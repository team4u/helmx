import './helpers/register-happy-dom.js'
import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { deferred } from '@helmx/test-kit'
import { buttonByText, mustQuery, queryByText } from '@helmx/test-kit/dom'
import { setupOpenUiFixtures } from './helpers/openui-fixtures.js'

const { mount, dom, pickOption, respondToDialog } = await setupOpenUiFixtures()
const REGIONS = [
  { id: 'w1', region: 'west', amount: 10 },
  { id: 'e1', region: 'east', amount: 20 },
  { id: 'e2', region: 'east', amount: 30 },
]
const rows = `rows = ${JSON.stringify(REGIONS)}`
const tableOf = (container: HTMLElement) => mustQuery(container, 'table.openui-table')

test('Select 和图表共用 $region，选择与点击都能即时筛选表格', async (t) => {
  const h = await mount(t, `root = Card([selector, Text("region=" + $region), chart, details])
$region = "all"
${rows}
selector = Select("Region", [{label:"All",value:"all"},{label:"West",value:"west"},{label:"East",value:"east"}], $region)
chart = BarChart(rows, "region", [{field:"amount",label:"Amount"}], {title:"By region",onSelect:@Set($region,@Event("category"))})
details = Table(rows, [{key:"id",label:"ID"},{key:"amount",label:"Amount",format:"number"}], {rowKey:"id",filter:{field:"region",value:$region,allValue:"all"}})`)
  const ids = () => [...tableOf(h.container).querySelectorAll('tbody tr')].map(row => row.querySelector('td')?.textContent)
  assert.deepEqual(ids(), ['w1', 'e1', 'e2'])
  assert.match(h.container.textContent, /region=all/)
  await pickOption(h.container, 'East')
  assert.match(h.container.textContent, /region=east/)
  assert.deepEqual(ids(), ['e1', 'e2'])
  await dom.actClick(h.container.querySelector('.openui-chart-hit'))
  assert.match(h.container.textContent, /region=west/)
  assert.match(mustQuery(h.container, 'button.helmx-select-trigger').textContent, /West/)
  assert.deepEqual(ids(), ['w1'])
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.sends, [])
})

test('行操作读取点击行并写入 $result，批量操作收到选中行和本地 @Set 保存的键', async (t) => {
  const h = await mount(t, `root = Card([details, Text("picked=" + @Count($picked)), Text("opened=" + $result.id)])
$picked = []
$result = {id:"none"}
${rows}
details = Table(rows, [{key:"id",label:"ID"},{key:"amount",label:"Amount"}], {rowKey:"id",selectable:true,onSelectionChange:@Set($picked,@Event("selection.keys")),rowActions:[{label:"Open",action:@Call("test:rows.open",{id:@Event("row.id"),amount:@Event("row.amount")},"result")}],batchActions:[{label:"Export",action:@Call("test:rows.export",{ids:@Event("selection.keys"),rows:@Event("selection.rows"),saved:$picked})}]})`, {
    invoke: async (_plugin, _action, input) => input,
  })
  assert.deepEqual(h.calls, [])
  assert.match(h.container.textContent, /opened=none/)
  const rowButtons = [...tableOf(h.container).querySelectorAll('tbody tr')].map(row => buttonByText(row, /^Open$/))
  assert.equal(rowButtons.length, REGIONS.length)
  await dom.actClick(rowButtons[1])
  assert.deepEqual(h.calls, [{ pluginId: 'test:rows', actionId: 'open', input: { id: 'e1', amount: 20 }, conversationId: 19 }])
  assert.match(h.container.textContent, /opened=e1/)
  for (const index of [0, 2]) await dom.actClick(tableOf(h.container).querySelectorAll('tbody [role="checkbox"]')[index])
  assert.match(h.container.textContent, /picked=2/)
  assert.equal(h.calls.length, 1)
  await dom.actClick(buttonByText(h.container, /^Export$/))
  assert.deepEqual(h.calls[1], {
    pluginId: 'test:rows', actionId: 'export', conversationId: 19,
    input: { ids: ['w1', 'e2'], rows: [REGIONS[0], REGIONS[2]], saved: ['w1', 'e2'] },
  })
  assert.deepEqual(h.sends, [])
})

test('无行键的表格重算数据时，同行保持在途，其他行可独立操作', async (t) => {
  const pending = deferred<void>()
  const h = await mount(t, `root = Card([Button("Recompute", @Set($region,"none")), Button("Filter", @Set($region,"west")), details])
$region = "all"
items = [{name:"west",region:"west"},{name:"east",region:"east"}]
details = Table(@Filter(items,"region","!=",$region), [{key:"name"}], {rowActions:[{label:"Open",action:@Call("test:rows.open",{name:@Event("row.name")})}]})`, {
    invoke: () => pending.promise,
  })
  const open = (index: number) => tableOf(h.container).querySelectorAll<HTMLButtonElement>('.openui-row-action button')[index]!
  await dom.actClick(open(1))
  await dom.actClick(buttonByText(h.container, /^Recompute$/))
  await dom.actClick(open(1))
  assert.deepEqual(h.calls.map(call => call.input), [{ name: 'east' }])
  assert.ok(!open(0).disabled)
  await dom.actClick(buttonByText(h.container, /^Filter$/))
  assert.equal(tableOf(h.container).querySelectorAll('tbody tr').length, 1)
  assert.ok(open(0).disabled)
  await dom.actClick(open(0))
  assert.deepEqual(h.calls.map(call => call.input), [{ name: 'east' }])
  await dom.actRender(() => pending.resolve())
  assert.ok(!open(0).disabled)
})

test('需确认的行和批量动作失败后只能通过原按钮再次确认', async (t) => {
  const h = await mount(t, `root = Card([details])
${rows}
details = Table(rows, [{key:"id"}], {selectable:true,selectedKeys:["e1"],rowActions:[{label:"Delete",variant:"danger",action:@Call("test:rows.delete",{id:@Event("row.id")})}],batchActions:[{label:"Purge",confirm:"Purge?",action:@Call("test:rows.purge",{ids:@Event("selection.keys")})}]})`, {
    invoke: async () => { throw new Error('Rejected') },
  })
  for (const label of [/^Delete$/, /^Purge$/]) {
    const before = h.calls.length
    await dom.actClick(buttonByText(h.container, label))
    await respondToDialog('Confirm')
    assert.equal(h.calls.length, before + 1)
    assert.ok(!queryByText(h.container, /Retry/, 'button'))
    await dom.actClick(buttonByText(h.container, label))
    await respondToDialog('Cancel')
    assert.equal(h.calls.length, before + 1)
  }
})

test('只读预览禁用表格排序、选择、搜索、行操作与输入控件，点击不派发', async (t) => {
  const h = await mount(t, `root = Card([TextInput("Name", $name), Select("Region", [{label:"West",value:"west"}], $region), details])
$name = ""
$region = "west"
${rows}
details = Table(rows, [{key:"id",label:"ID"},{key:"amount",label:"Amount"}], {rowKey:"id",selectable:true,searchable:true,sortable:true,exportable:true,rowActions:[{label:"Open",action:@Call("test:rows.open",{id:@Event("row.id")})}],batchActions:[{label:"Export",action:@Call("test:rows.export",{ids:@Event("selection.keys")})}]})`, { readOnlyPreview: true })
  const table = tableOf(h.container)
  const controls = [...table.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input, [role="combobox"]')]
  assert.ok(controls.length > 0)
  assert.ok(controls.every(el => el.disabled || el.getAttribute('aria-disabled') === 'true' || el.getAttribute('tabindex') === '-1'))
  assert.ok(mustQuery<HTMLInputElement>(h.container, 'input[placeholder="Search…"]').disabled)
  assert.ok(mustQuery<HTMLInputElement>(h.container, 'input:not([placeholder="Search…"])').disabled)
  assert.ok(mustQuery<HTMLButtonElement>(h.container, 'button.helmx-select-trigger').disabled)
  for (const button of controls) await dom.actClick(button)
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.sends, [])
})

test('危险行操作和批量操作等待确认，取消不派发，确认后保留原行与选中键', async (t) => {
  const h = await mount(t, `root = Card([details])
${rows}
details = Table(rows, [{key:"id",label:"ID"}], {rowKey:"id",selectable:true,rowActions:[{label:"Delete",variant:"danger",confirm:"Delete this row?",action:@Call("test:rows.delete",{id:@Event("row.id")})}],batchActions:[{label:"Purge",variant:"danger",confirm:"Purge the selected rows?",action:@Call("test:rows.purge",{ids:@Event("selection.keys")})}]})`)
  const del = buttonByText(h.container, /^Delete$/)
  await dom.actClick(del)
  assert.match(document.body.textContent, /Delete this row\?/)
  assert.equal(h.calls.length, 0)
  await respondToDialog('Cancel')
  assert.equal(h.calls.length, 0)
  await dom.actClick(del)
  await respondToDialog('Confirm')
  assert.deepEqual(h.calls, [{ pluginId: 'test:rows', actionId: 'delete', input: { id: 'w1' }, conversationId: 19 }])
  await dom.actClick(tableOf(h.container).querySelectorAll('tbody [role="checkbox"]')[1])
  await dom.actClick(buttonByText(h.container, /^Purge$/))
  assert.match(document.body.textContent, /Purge the selected rows\?/)
  assert.equal(h.calls.length, 1)
  await respondToDialog('Confirm')
  assert.deepEqual(h.calls[1], { pluginId: 'test:rows', actionId: 'purge', input: { ids: ['e1'] }, conversationId: 19 })
})

test('表格展开字段和展示子树可读，包含动作的展开区不能执行', async (t) => {
  const code = (detail: string) => `root = Card([Table(rows, [{key:"id"}], {rowKey:"id",expandable:${detail}})])
${rows}`
  const h = await mount(t, code('{fields:[{key:"region",label:"Region"},{key:"amount"}]}'))
  await dom.actClick(tableOf(h.container).querySelector('[aria-expanded]'))
  assert.match(h.container.textContent, /Region/)
  assert.match(h.container.textContent, /west/)
  assert.match(h.container.textContent, /10/)
  await h.render(code('{children:[Text("expanded detail")]}'))
  await dom.actClick(tableOf(h.container).querySelector('[aria-expanded]'))
  assert.match(h.container.textContent, /expanded detail/)
  await h.render(code('{children:[Button("Expand Action", @Send("from-expanded"))]}'))
  await dom.actClick(buttonByText(h.container, 'Technical details'))
  assert.match(h.container.textContent, /display.only|dispatch actions/i)
  assert.ok(h.container.querySelector('table') === null)
  assert.deepEqual(h.sends, [])
})

test('OpenUI 聚合与筛选在 KeyValue、BarList、Steps 和 Table 中共享原始数据', async (t) => {
  const h = await mount(t, `root = Card([facts, bars, steps, details], "Usage Summary")
models = [{model:"gpt-a",used:1200,active:true},{model:"gpt-b",used:800,active:false}]
total = @Sum(models.used)
facts = KeyValue([{label:"档位",value:"paid"},{label:"全部模型总用量",value:total},{label:"gpt-a 占比",value:models[0].used / total,format:"percent"},{label:"说明",value:"主模型用量 " + models[0].used}])
bars = BarList([{label:"gpt-a",value:models[0].used,max:total},{label:"empty",value:0,max:total}])
steps = Steps([{title:"Aggregate",detail:"models=" + @Count(models),status:"done"}])
details = Table(@Filter(models,"active","==",true), [{key:"model",label:"Model"},{key:"used",label:"Used"}])`)
  const text = h.container.textContent
  assert.match(text, /Usage Summary/)
  assert.match(text, /paid/)
  assert.match(text, /2000/)
  assert.match(text, /60\.0%/)
  assert.match(text, /主模型用量 1200/)
  assert.doesNotMatch(text, /NaN|\[object Object\]/)
  assert.match(text, /Aggregate/)
  assert.match(text, /models=2/)
  const table = tableOf(h.container)
  assert.equal(table.querySelectorAll('tbody tr').length, 1)
  assert.match(table.textContent, /gpt-a/)
  assert.doesNotMatch(table.textContent, /gpt-b/)
})

test('Card 手动刷新以 query 调用只读动作并更新声明的 $result', async (t) => {
  const h = await mount(t, `root = Card([Text("rows=" + @Count($result))], "Orders", @Refresh("test:rows.list",{},"result"))
$result = []`, { invoke: async () => REGIONS })
  assert.match(h.container.textContent, /rows=0/)
  assert.deepEqual(h.calls, [])
  await dom.actEvent(mustQuery(h.container, 'button.openui-more'), new PointerEvent('pointerdown', { bubbles: true, button: 0 }))
  await dom.actClick(queryByText(document, /Refresh/, '[role="menuitem"]'))
  assert.deepEqual(h.calls, [{ pluginId: 'test:rows', actionId: 'list', input: {}, conversationId: 19, intent: 'query' }])
  assert.match(h.container.textContent, /rows=3/)
})

test('ChoiceGroup 多选更新总数，@Export 只下载当前选择，不调用宿主', async (t) => {
  const files: string[] = []
  const blobs: Blob[] = []
  const create = vi.spyOn(URL, 'createObjectURL').mockImplementation(blob => {
    assert.ok(blob instanceof Blob)
    blobs.push(blob)
    return 'blob:openui-selection'
  })
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    files.push(this.download)
  })
  t.onTestFinished(() => { click.mockRestore(); create.mockRestore() })
  const h = await mount(t, `root = Card([tasks, Text("Selected " + @Count($picked)), download])
$picked = ["tests","mobile"]
tasks = ChoiceGroup([{label:"Tests",value:"tests"},{label:"Mobile",value:"mobile"}], $picked, true)
download = Button("Download", @Export($picked,"csv","selected"))`)
  assert.match(h.container.textContent, /Selected 2/)
  await dom.actClick(h.container.querySelector('[role="checkbox"]'))
  assert.match(h.container.textContent, /Selected 1/)
  assert.deepEqual(files, [])
  await dom.actClick(buttonByText(h.container, /^Download$/))
  assert.deepEqual(files, ['selected.csv'])
  assert.equal(blobs.length, 1)
  assert.deepEqual((await blobs[0]!.text()).trim().split(/\r?\n/), ['value', 'mobile'])
  assert.deepEqual(h.calls, [])
  assert.deepEqual(h.sends, [])
})
