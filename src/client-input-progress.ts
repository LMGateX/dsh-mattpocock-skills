import { createElement as h, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactElement } from 'react'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { workflowReferenceSummaryLine } from './client-task-progress.js'
import { parseInputProgress } from './controls/remote-contract.js'
import type { InputProgress, TeamSummary } from './controls/remote-contract.js'

export type InputProgressChoice = 'T' | 'S' | 'M' | 'pending' | 'awaiting'
export const teamMemberCountText = (team: Extract<TeamSummary, { role: 'lead' }>): string => '成员 ' + (team.used ?? '未知')
export function teamDeliveryText(team: Extract<TeamSummary, { role: 'lead' }>): string {
  const delivery = team.delivery
  return delivery === undefined ? teamMemberCountText(team) : '整票负责人 ' + (delivery.owners ?? '未知')
    + ' · 待核 ' + (delivery.review ?? '未知') + ' · 等待 ' + (delivery.waiting ?? '未知') + ' · 待集成 ' + (delivery.candidates ?? '未知')
}
export function teamInputHint(team: TeamSummary | undefined, decisionOnly = false): string | null {
  if (decisionOnly && (team?.role === 'member' || team?.role === 'unknown')) return '当前会话无法查看裁决。'
  if (team?.role === 'member') return '团队成员：请使用原生共享任务和消息，票窗口与裁决在主会话处理。'
  return team?.role === 'unknown' ? '团队角色未知；不显示旧窗口或裁决。' : null
}
export type ReadInputProgress = (sessionId: string, signal: AbortSignal) => Promise<RemoteResult<InputProgress>>
type ProgressStatus = { state: 'ready'; value: InputProgress } | { state: 'loading' | 'unavailable' | 'unsupported' }
const LOADING: ProgressStatus = { state: 'loading' }
const INTERVAL = 15_000
const DEADLINE = 10_000

/** Only the input seat owns this observer. A conditional proof change cannot
 * reuse bytes from a previous proof, and abort does not release the physical slot. */
export function useInputProgress(read: ReadInputProgress | undefined, sessionId: string, proof: string | null, active: boolean): ProgressStatus {
  const cut = useMemo(() => ({ sessionId, proof }), [sessionId, proof])
  const [sample, setSample] = useState<{ cut: typeof cut; status: ProgressStatus }>()
  const [unsupported, setUnsupported] = useState<{ read: ReadInputProgress }>()
  const pending = useRef<Promise<void> | undefined>(undefined)
  useEffect(() => {
    if (read === undefined || unsupported?.read === read || proof === null || !active) return
    let live = true, timer: ReturnType<typeof setTimeout> | undefined, request: AbortController | undefined
    let deadline: ReturnType<typeof setTimeout> | undefined
    const arm = (): void => {
      if (!live) return
      const delay = typeof document !== 'undefined' && document.visibilityState === 'hidden' ? INTERVAL * 2 : INTERVAL
      timer = setTimeout(start, delay)
    }
    function start(): void {
      if (!live) return
      if (pending.current !== undefined) { void pending.current.then(start); return }
      const current = new AbortController()
      request = current
      const expires = Date.now() + DEADLINE
      const fail = (): void => { if (live) setSample({ cut, status: { state: 'unavailable' } }) }
      deadline = setTimeout(() => { current.abort(); fail() }, DEADLINE)
      let flight: Promise<void>
      flight = Promise.resolve().then(() => {
        current.signal.throwIfAborted()
        return read!(sessionId, current.signal)
      }).then(result => {
        if (!live || current.signal.aborted) return
        if (Date.now() >= expires) { fail(); return }
        if (!result.ok) {
          if (result.error.code === 'gateway/invocation-unavailable' || result.error.code === 'gateway/method-unavailable') setUnsupported({ read: read! })
          else fail()
          return
        }
        const value = parseInputProgress(result.value)
        if (Date.now() >= expires || value.sessionId !== sessionId) { fail(); return }
        setSample({ cut, status: { state: 'ready', value } })
      }).catch(fail).finally(() => {
        clearTimeout(deadline); deadline = undefined
        if (pending.current === flight) pending.current = undefined
        if (request === current) request = undefined
        arm()
      })
      pending.current = flight
    }
    start()
    return () => { live = false; clearTimeout(timer); clearTimeout(deadline); request?.abort() }
  }, [read, sessionId, proof, active, cut, unsupported])
  if (unsupported !== undefined && unsupported.read === read) return { state: 'unsupported' }
  return sample?.cut === cut ? sample.status : LOADING
}

type ChoiceLabels = Record<InputProgressChoice, { readonly entrance: string; readonly color: string }>
interface CompactProps {
  readonly status: ProgressStatus
  readonly authorized: (view: InputProgress) => boolean
  readonly select: (choice: InputProgressChoice, returnFocus: boolean) => void
  readonly showFull: () => void
  readonly restoreFocus: (section: HTMLElement) => void
  readonly openDetails: () => void
  readonly rightPanel: boolean
  readonly regionId: string
  readonly labels: ChoiceLabels
  readonly style: CSSProperties
  readonly buttonStyle: CSSProperties
}

export function CompactInputProgress(props: CompactProps): ReactElement {
  const element = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => { if (element.current !== null) props.restoreFocus(element.current) })
  const section = (children: ReactElement): ReactElement => h('section', { ref: element, 'aria-label': '协作进度摘要', style: props.style }, children)
  if (props.status.state !== 'ready' || !props.authorized(props.status.value)) return section(h('div', null,
    h('p', { role: 'status' }, props.status.state === 'loading' ? '正在加载协作进度…' : '协作状态暂不可用，正在恢复；不显示旧正文或计数。'),
    props.status.state === 'unavailable' ? h('button', { type: 'button', 'aria-label': '查看完整协作摘要', style: props.buttonStyle, onClick: props.showFull }, '查看完整协作摘要') : null))
  const { value } = props.status
  const hint = teamInputHint(value.team, value.policy.decisionOnly)
  if (hint !== null) return section(h('p', { role: 'status' }, hint))
  const decisionOnly = value.policy.decisionOnly === true
  const data = value.records, summary = data?.summary, windows = value.windows
  const count = (n: number | undefined): string => n === undefined ? '未知' : String(n)
  const pick = (choice: InputProgressChoice, text: string, label = props.labels[choice].entrance): ReactElement =>
    h('button', { key: choice, type: 'button', 'aria-label': label, 'aria-expanded': false, 'data-input-entrance': choice,
      'aria-controls': props.regionId, style: { ...props.buttonStyle, color: label === '裁决设置' ? 'var(--dsw-alias-label-secondary, #61666b)' : props.labels[choice].color },
      onClick: (event: React.MouseEvent<HTMLButtonElement>) => {
        if (props.authorized(value)) props.select(choice, event.currentTarget.ownerDocument.activeElement === event.currentTarget)
      } }, text)
  const windowEntry = (choice: 'T' | 'S'): ReactElement => {
    const usage = windows?.[choice], depth = choice === 'S' ? windows?.S.depth : null
    const countKnown = choice === 'T' || windows?.S.countKnown !== false
    return h('span', { key: choice }, pick(choice, choice + ' ' + (usage === undefined ? '未知' : usage.used + '/' + (usage.capacity ?? '不设参考'))),
      countKnown ? null : '（下界；总数未知）',
      depth == null ? null : '（直接 ' + depth.direct + ' · 更深 ' + depth.deeper + (depth.unknown ? ' · 深度未知 ' + depth.unknown : '') + '）',
      usage === undefined ? null : h('span', null, usage.overage !== null && usage.overage > 0
        ? h('span', { style: { color: 'var(--dsw-alias-state-warn-label, #b7791f)' } }, ' · 超出 ' + usage.overage) : null,
      ' · 差额 ' + (usage.gap ?? '未知')))
  }
  const rows = data?.workflows ?? [], visible = props.rightPanel ? rows.slice(0, 2) : rows
  const policy = value.ownerDecisionPolicy, pending = summary?.pendingUserDecisionCount
  return section(h('div', { style: { width: '100%' } },
    h('div', { 'aria-label': '常驻协作提醒' },
      decisionOnly ? null : summary === undefined ? h('p', { role: 'status' }, '任务引用与旧票报告未知') :
        h('span', null, '任务引用 ' + summary.totalTaskReferences + ' · 旧票 ' + summary.totalTickets + '（业务报告） · ' + (summary.countingScope === 'assignment' ? '当前分配范围统计' : '当前实例统计')),
      h('div', { style: { display: 'flex', justifyContent: 'center', flexWrap: 'wrap', gap: '4px 12px' } },
        pending === 0 ? pick('pending', '裁决设置', '裁决设置') : pick('pending', '待你裁决 ' + count(pending)),
        decisionOnly ? null : windowEntry('T'), decisionOnly ? null : value.team?.role === 'lead' ? pick('M', teamDeliveryText(value.team)) : windowEntry('S'),
        policy?.status === 'active' ? h('span', { 'data-recommendation-policy': 'active',
          title: '推荐支持预授权已启用' + (policy.expiresAt === null ? ' · 持续生效' : ''),
          'aria-label': '推荐支持预授权已启用' + (policy.expiresAt === null ? '（持续生效）' : ''),
          style: { color: 'var(--dsw-alias-state-success-primary)' } }, '推荐支持 启用') : null,
        !decisionOnly && pending === 0 && data?.needsRecordCheck ? pick('awaiting', '记录核对', '直接查看记录核对') : null)),
    decisionOnly ? null : h('div', { 'aria-label': '工作流进度', style: { maxHeight: '96px', overflowY: 'auto', width: '100%' } },
      ...visible.flatMap(row => {
        const lines = row.axes.map(axis => {
          const counts = axis.statuses.filter(item => item.count !== 0).map(item => item.label + ' ' + item.count)
          return h('div', { key: row.workflowId + ':' + axis.axisKey }, row.workflowId + ' / ' + axis.label + (axis.counting === 'exclusive' ? '（互斥统计）' : '（可重叠统计）') + ' · ' + (counts.join(' · ') || '当前无非零状态计数'))
        })
        if (row.referenceCount > 0) return [workflowReferenceSummaryLine(row.workflowId, row.referenceCount, String(row.ticketCount), row.progressCounts), ...lines]
        if (row.ticketCount === 0) return [h('div', { key: row.workflowId + ':no-tickets' }, row.workflowId + ' / ' + row.axes.map(axis => axis.label).join(' / ') + ' · 暂无票')]
        return lines
      }),
      visible.length === rows.length ? null : h('button', { type: 'button', style: props.buttonStyle,
        'aria-label': '查看其余 ' + (rows.length - visible.length) + ' 个工作流的完整详情',
        onClick: () => { if (props.authorized(value)) props.openDetails() } }, '其余 ' + (rows.length - visible.length) + ' 个工作流 · 查看详情')),
    h('div', { id: props.regionId, hidden: true })))
}
