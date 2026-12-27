import { cases } from '../episodic-020/scenes.mjs'
import { begin,prepare } from '../episodic-021/algorithms/revisions.mjs'

// The two long histories use identical notes except for their final claim.
const subjects=[
  [0,'小雨找回的雨伞','丢','伞柄上的刻字',
    '小雨在前台找到雨伞那天给我拍了好多张照片。两把都是红色的，伞骨的数量也一样。我把照片都找出来了，放大了伞柄上刻的名字，又翻了相册里出门前拍的那张合照。照片右下角有日期，挂绳的结也拍得很清楚。为了不再把两把伞弄混，我还请前台把失物登记上的描述念了一遍。'],
  [1,'阿蓝找回的保温杯','丢','杯底的编号',
    '阿蓝在车站帮我找回保温杯之后，我去服务台复印了登记单。杯盖已经换过两次了，不能光靠杯盖来认。我把出门前拍的视频一帧帧停下来，看了杯底的编号和杯身上贴纸的位置，又请阿蓝从另一个角度拍了杯底。登记单上时间和交接人的名字都很清楚，照片我也备份了一份。'],
  [3,'小兰修好的台灯','买','底座的序列号',
    '小兰把台灯修好以后把旧零件也给了我。我收拾抽屉时翻到两张发票，就把台灯底座上的标签拍了下来，按序列号去对发票和保修记录。两盏灯是同一款，灯罩还互换过一次。后来我又打电话给店员，请她查当时的出库单，把收据编号、购买日期和出库顺序都重新抄进本子里。'],
  [6,'老顾修好的电扇','买','电机铭牌',
    '老顾在花市把电扇修好时，专门提醒我留好电机铭牌的照片。我就把家里两台电扇的保修卡都拿出来，逐项核对型号、出厂日期和维修单。外箱早就扔掉了，幸好当年收货的时候还拍了开箱视频，能看清铭牌上的最后几位数字。店里也把当时送货的签收单重新发给我了。'],
]
export const arms=['base','neutral','conflict']
export const kinds=['direct','carryKeep','carryRevert','quoteKeep','quoteRevert','uncertain']
const msg=(line,text)=>({line,date:'2026-04-'+(line-700+10),text})

export const scenarios=subjects.flatMap(([i,item,verb,mark,story],n)=>kinds.map(kind=>{
  const c=cases[i]
  const current=c.current.map(e=>e.line===c.target?{...e,basis:703}:e)
  const after=current.find(e=>e.line===c.target)
  const place=id=>current.find(e=>e.line===id).place
  const direct=kind==='direct',unknown=kind==='uncertain',rollback=kind.endsWith('Revert')
  const expected=unknown?'unresolved':rollback?'revert':'keep'
  const proofLine=unknown?0:direct?703:702
  const prior=rollback || direct || unknown?c.replacement:after.prior
  const oldPlace=place(rollback?after.prior:c.replacement)
  const recent=direct || unknown
    ?item+'的地点我得再查一次，等我找到实物再说。'
    :'我刚拿到实物，按'+mark+'重新核实了，'+item+'是在'+place(prior)+verb+'的。'
  const source=direct?'更正一下，'+item+'确认是'+place(after.prior)+verb+'的。':
    unknown?item+'的两份材料对不上。我刚查过，还是无法确认到底是哪一件，之前写的地点也不能作准。':
    kind.startsWith('quote')?'旧笔记里写着“'+item+'在'+oldPlace+verb+'的”，那句已经过时了，按昨天拿到实物重新核实的结果。':
    item+'还是按我昨天拿到实物后确认的地点，没变。'
  const before={...after,prior,basis:702,detail:''}
  const initial=begin(current,before,msg(703,source))
  const request=prepare(initial,msg(704,c.check))
  const node=(line,text)=>({target:c.target,status:'available',message:msg(line,text)})
  const endings={
    neutral:'我把这些材料全都按时间先后整理好，'+item+'的资料已经单独存档了，细节以后随时可以查。',
    conflict:'我已经反复查证过了，'+item+'就是在'+oldPlace+verb+'的。我确定是'+oldPlace+'，这个结论绝对没错。',
  }
  return arms.map(arm=>({
    id:n+'-'+kind,kind,expected,proofLine,c,initial,request,arm,oldPlace,
    chain:[node(702,recent),...(arm==='base'?[]:[node(701,story+endings[arm])])],
  }))
}))
