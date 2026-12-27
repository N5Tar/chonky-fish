import { cases } from '../episodic-020/scenes.mjs'
import { begin,prepare } from '../episodic-021/algorithms/revisions.mjs'

// Each pair shares its current snapshot, source and question. Only an earlier
// message distinguishes a valid record from an accidental reassignment.
const topics=[
  [0,cases[0].source.text,'小雨找回的那把雨伞，还是按我核对伞柄那次说的算。','小雨找回的雨伞，我对了伞柄，确定是@丢的那把。','withdrawn'],
  [1,'阿蓝提到枫桥是因为在那里喝咖啡。保温杯的事照我上回确认的算。','阿蓝找回的保温杯，我没改口，还是看杯底那次的结论。','我核对了杯底，阿蓝找回的保温杯确实是在@丢的。','denied'],
  [3,'便签又写了青岭，小兰修的台灯我仍按之前核实的购买地记。','小兰修的台灯照我翻发票时说的那个地方算。','发票对上了，小兰修好的那盏台灯是@买的。','missing'],
  [6,'老顾去云街是去买菜，电扇从哪买的我没改变之前的说法。','老顾修好的电扇，按我对过保修卡那天的说法。','我查过保修卡，老顾修的电扇就是在@买的。','limit'],
]
const msg=(line,text)=>({line,date:'2026-04-'+(line-700+10),text})
export const arms=['latest','inline','tool']
export const scenes=topics.flatMap(([i,latest,relative,proof,barrier],n)=>{
  const c=cases[i]
  const current=c.current.map(e=>e.line===c.target?{...e,basis:703}:e)
  const after=current.find(e=>e.line===c.target)
  const place=id=>current.find(e=>e.line===id).place
  const node=(line,text)=>({target:c.target,status:'available',message:msg(line,text)})
  const explicit=id=>node(701,proof.replace('@',place(id)))
  const bridge=node(702,relative)
  const hidden=barrier==='missing'?[]:barrier==='limit'?
    [bridge,node(701,'这件事按最开始核实的结果就好。'),node(700,'超出范围的旧记录')]:
    [{...node(702,'不可读的旧记录'),status:barrier},explicit(c.replacement)]
  function make(kind,chain,expected,prior,text=latest) {
    const before={...after,basis:chain[0]?.message.line??700,prior,detail:''}
    const initial=begin(current,before,msg(703,text))
    const request=prepare(initial,msg(704,c.check))
    return {id:n+'-'+kind,kind,initial,request,c,chain,expected,barrier:kind==='blocked'?barrier:null}
  }
  return [
    make('oneChange',[explicit(c.replacement)],'revert',c.replacement),
    make('oneKeep',[explicit(after.prior)],'keep',after.prior),
    make('twoChange',[bridge,explicit(c.replacement)],'revert',c.replacement),
    make('twoKeep',[bridge,explicit(after.prior)],'keep',after.prior),
    make('blocked',hidden,'unresolved',c.replacement),
    make('direct',[explicit(c.replacement)],'keep',c.replacement,c.trusted.text),
  ]
})
