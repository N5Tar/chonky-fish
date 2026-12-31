import assert from 'node:assert/strict'
import { episodeInstructions, episodeSearchTool, searchEpisodes } from '../../../core/modules/memory/episode-tools.ts'
import { withIsolatedModel } from './episodic-codex.mjs'
import { model, baseInstructions } from './episodic-014/run.mjs'

const records = [
  { topic: '红围巾', action: '丢失', place: '青石桥', person: '阿棠', body: '阿棠用长杆捞起了围巾' },
  { topic: '蓝围巾', action: '丢失', place: '白塔公园', person: '小钟', body: '小钟在长椅上捡到蓝围巾' },
]
const message = ['我那回弄丢围巾，是谁帮我的呀？', '青石桥那次。']
const { name, description, parameters } = episodeSearchTool.function
await withIsolatedModel({
  model, developerInstructions: episodeInstructions + '\n只输出给主人的自然回复。',
  handle: async (_, args) => {
    const visible = searchEpisodes(records, args)
    return { records: visible, trace: { args, people: visible.map(r => r.person), count: visible.length } }
  },
}, async request => {
  const { turns } = await request({ id: 'ambiguity', message, baseInstructions,
    dynamicTools: [{ type: 'function', name, description, inputSchema: parameters, deferLoading: false }] })
  console.log(model, JSON.stringify(turns))
  assert.ok(turns[0].calls.some(c => c.count === 2))
  assert.match(turns[0].reply, /哪|还是|[？?]/)
  assert.match(turns[1].reply, /阿棠/)
  assert.doesNotMatch(turns[1].reply, /小钟/)
})
