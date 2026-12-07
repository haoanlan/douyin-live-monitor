/**
 * 主播上场提醒 API。
 *
 * 只保留规则里「关注的人」下拉需要的人选查询；
 * 名单维护已统一到通知规则（event=anchor_on_stage）。
 */
import request from '@/api/douyin-http'

export interface UpstagePerson {
  uid: string
  nickname?: string | null
  /** 最近一次在哪个房间出现（不返回给页面，仅用于补昵称） */
  last_seen_at: number
  rooms: number
  conf?: number | null
  /** seen=现场出现过 / rank=团员榜里有 / manual=当前规则里已选但不在候选 */
  from?: 'seen' | 'rank' | 'manual'
}

/**
 * 候选人（给规则里「关注的人」下拉用）。
 * rooms 传规则里选中的直播间（逗号分隔）；不传 = 所有房间。
 */
export function fetchUpstagePeople(params: { rooms?: string } = {}) {
  return request.get<{ items: UpstagePerson[] }>({ url: '/api/upstage/people', params })
}
