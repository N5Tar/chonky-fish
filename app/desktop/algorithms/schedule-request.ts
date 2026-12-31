// 只认本轮主人原文。普通作息、询问功能、讨论已有排期都不能打开代建工具。
const EXCLUDE_RE = /不要|不用|先别|暂不|别建|取消|仅讨论|只问|如何|怎么|介绍|查看|有哪些|列出|\b(?:do not|don't|cancel|how to|list|show)\b/i
const TIMING_RE = /定时|按时|每天|每日|每周|每星期|每个?礼拜|每晚|每早|工作日|(?:今天|今晚|明天|后天|周[一二三四五六日天]|\d+月\d+日).{0,12}(?:点|时|[:：])|\b(?:schedule|daily|weekly|every day|every week)\b/i
const REQUEST_RE = /帮我|给我|请|安排|新建|代建|创建|设[置个为]|让工作台|\b(?:please|create|set up|schedule (?:a|an|the))\b/i
const WORK_RE = /工作台|项目|仓库|构建|巡检|代码|测试|报表|部署|\b(?:workspace|workbench|project|build|repo|tests?)\b/i

export function requestsWorkSchedule(text: unknown): boolean {
  return typeof text === 'string'
    && !EXCLUDE_RE.test(text)
    && TIMING_RE.test(text)
    && REQUEST_RE.test(text)
    && WORK_RE.test(text)
}
