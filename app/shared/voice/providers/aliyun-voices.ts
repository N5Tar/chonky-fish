// Selected system voices from the official catalog, checked 2026-11-29.
// This is a documented catalog, not an account discovery or connectivity check.
import type { VoiceTtsModelId, VoiceTtsRegion } from '../../../../core/modules/voice/config.ts'

export const ALIYUN_VOICE_SOURCE = 'https://help.aliyun.com/zh/model-studio/qwen-audio-tts-voice-list'

export interface AliyunVoiceEntry {
  id: string
  name: string
  description: string
  language: 'zh-CN'
  sample: null
  source: typeof ALIYUN_VOICE_SOURCE
  verifiedAt: null
  catalogSource: 'official-documentation'
}

export interface AliyunVoiceQuery {
  readonly modelId?: VoiceTtsModelId | string | null
  readonly region?: VoiceTtsRegion | string | null
}

type VoiceRow = readonly [id: string, name: string, description: string]

const SHARED_VOICES: readonly VoiceRow[] = [
  ['longanhuan_v3.1', '龙安欢', '女声，多语种与方言'],
  ['longanlingxin_v3.1', '龙安灵心', '女声，多语种与方言'],
  ['longanfengyue_v3.1', '龙安风悦', '女声，多语种与方言'],
  ['xunanchuan_v3.1', '许南川', '男声，多语种与方言'],
]

const FLASH_BEIJING_VOICES: readonly VoiceRow[] = [
  ['qiaoxiaojiao_v3.1', '乔小娇', '女声，俏丽可爱'],
  ['wenhuaiqing_v3.1', '温怀清', '女声，清亮柔和'],
  ['linxiaoling_v3.1', '林小灵', '女声，甜妹'],
  ['longfeifei_v3.1', '龙菲菲', '女声，社交陪伴'],
  ['longyan_v3.1', '龙颜', '女声，温暖自然'],
  ['yuxiaoyun_v3.1', '于小云', '女声，元气自然'],
]

const ALL_FLASH_BEIJING_VOICES: readonly VoiceRow[] = [...SHARED_VOICES, ...FLASH_BEIJING_VOICES]

export function aliyunVoices({ modelId, region }: AliyunVoiceQuery): AliyunVoiceEntry[] {
  const rows = modelId === 'qwen-audio-3.1-tts-flash' && region === 'cn-beijing'
    ? ALL_FLASH_BEIJING_VOICES
    : SHARED_VOICES
  const result: AliyunVoiceEntry[] = new Array(rows.length)
  for (let i = 0; i < rows.length; i++) {
    const [id, name, description] = rows[i]
    result[i] = {
      id,
      name,
      description,
      language: 'zh-CN',
      sample: null,
      source: ALIYUN_VOICE_SOURCE,
      verifiedAt: null,
      catalogSource: 'official-documentation',
    }
  }
  return result
}
