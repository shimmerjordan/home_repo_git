// 动作的叫法和标签颜色。识别结果、待确认方案、取放记录、改动记录都从这里取, 同一个动作只有一个名字。
const ACTIONS = {
  find: ['查找', 'bg-slate-100 text-slate-700'],
  list: ['列出', 'bg-slate-100 text-slate-700'],
  assist: ['推荐', 'bg-indigo-50 text-indigo-700'],
  take_out: ['取出', 'bg-amber-50 text-amber-800'],
  put_in: ['放入', 'bg-emerald-50 text-emerald-800'],
  consume: ['用完', 'bg-slate-200 text-slate-800'],
  move: ['挪动', 'bg-indigo-50 text-indigo-700'],
  same: ['没变', 'bg-slate-100 text-slate-700'],
  adjust: ['盘点', 'bg-slate-100 text-slate-700'],
  create: ['新建', 'bg-emerald-50 text-emerald-800'],
  create_item: ['新建', 'bg-emerald-50 text-emerald-800'],
  update: ['修改', 'bg-indigo-50 text-indigo-700'],
  delete: ['删除', 'bg-red-50 text-red-800'],
  delete_item: ['删除', 'bg-red-50 text-red-800'],
  unknown: ['没听懂', 'bg-amber-50 text-amber-800'],
}
// 说"放到某处"没说几件, 家里又有: 是把那件换个地方, 或者它本来就在那儿。
export const opAction = (op) => (!op.keep_quantity ? op.intent : op.pending || op.executed ? 'move' : 'same')
export const actionLabel = (a) => ACTIONS[a]?.[0] || a || ''
export const actionTone = (a) => ACTIONS[a]?.[1] || 'bg-slate-100 text-slate-700'
export const actionOptions = (...keys) => keys.map((value) => ({ value, label: actionLabel(value) }))
