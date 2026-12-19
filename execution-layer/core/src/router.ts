import type { Notification, NotificationOption, RouterBinding } from "./io.ts"
import type { MessageTools } from "./message-tools.ts"
import type { Tool } from "./ports.ts"
import type { Candidate, Ref } from "./types.ts"
import { id, obj, readPackage, readRawInBatch, str } from "./tools.ts"
import { key, newTicketId } from "./ids.ts"
import { nonBlank } from "./operation-input.ts"
import { KeyedSerial } from "./serial.ts"

export type Route = { refs: Ref[] } & (
  | { kind: "create" | "attach"; ticket_id: string }
  | { kind: "review"; notice: Notification }
  | { kind: "extend"; notification_id: string }
)
export type RouteCandidate = Candidate | { ticket_id: string; pending: true; package_refs: Ref[] }

type Decision = { package_ids: string[]; ticket_id: string; notification_id: string; content: string; options: NotificationOption[] }
type RouterContext = {
  binding: RouterBinding
  msg: MessageTools
  clock: () => string
  candidates(): Promise<RouteCandidate[]>
  commit(route: Route): Promise<boolean>
}

// 历史消息可以帮助辨认任务，只有本轮读过的包和重新查询的候选才允许提交。
export function routerTools({ binding, msg, clock, candidates, commit }: RouterContext): Tool[] {
  const remaining = new Set(binding.package_refs.map(ref => ref.id))
  const opened = new Set<string>()
  const serial = new KeyedSerial()
  const reviews = new Map(binding.pending_reviews.map(n => [n.notification_id, n]))
  let visible: Map<string, RouteCandidate> | undefined
  const invalid = (detail: string) => ({ code: "INVALID_INPUT", detail, remaining: [...remaining] })
  const decide = (name: string, description: string, extra: object = {}): Tool => ({
    name, description,
    parameters: obj({ package_ids: { type: "array", items: str, minItems: 1 }, ...extra }, ["package_ids", ...Object.keys(extra)]),
    execute: args => serial.run("decide", async () => {
      const { package_ids: ids, ticket_id, notification_id, content, options } = args as Decision
      if (!visible) return invalid("先读完本批原包，再查询候选工单。")
      if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length || ids.some(id => !remaining.has(id)))
        return invalid("只能选择 remaining 中尚未处理的包，不能重复提交。")
      if (binding.notification && (ids.length !== remaining.size || name === "extendReview"))
        return invalid("只落实本次答复，整组提交原卡的全部包。")
      if (binding.notification?.answer === "create" && name !== "createTicket")
        return invalid("用户已选择建单，按整组新建。")
      if (binding.notification?.answer?.startsWith("attach:") && name !== "recordNotification")
        return invalid("原归入目标已失效，请重新询问去向。")
      const selected = new Set(ids)
      const refs = binding.package_refs.filter(ref => selected.has(ref.id))
      let route: Route
      if (name === "createTicket") route = { kind: "create", refs, ticket_id: newTicketId(refs[0].id) }
      else if (name === "attachToTicket") {
        const target = visible.get(ticket_id)
        if (!target) return invalid("请查证本轮可见候选。")
        if ("pending" in target && target.package_refs.some(ref => !opened.has(ref.id))) return invalid("先核实待建工单的原包。")
        route = { kind: "attach", refs, ticket_id }
      } else if (name === "extendReview") {
        const review = reviews.get(notification_id)
        if (!review) return invalid("只能补充本轮 pending_reviews 中的未决卡。")
        const missing = review.package_refs.filter(ref => !opened.has(ref.id))
        if (missing.length) return { ...invalid("先用 readPackage 核对原卡中的每个包。"), missing }
        route = { kind: "extend", refs, notification_id }
      } else {
        if (!nonBlank(content) || !Array.isArray(options) || options.length < 2 || new Set(options.map(o => o.value)).size !== options.length ||
          options.some(({ value, label }) => !nonBlank(label) || !(value === "ignore" || value === "create" ||
            nonBlank(value) && value.startsWith("attach:") && visible!.has(value.slice(7)))))
          return invalid("请给出明确选项：create、ignore 或 attach:可见工单号。")
        route = { kind: "review", refs, notice: { origin: "router", code: "ROUTE_REVIEW", content, options,
          notification_id: "route-" + key(binding.batch_id, binding.notification?.notification_id, refs), occurred_at: clock(),
          package_ref: refs[0], package_refs: refs, session_id: binding.session_id } }
      }
      if (!await commit(route)) return invalid("目标状态已变化，请重新查证。")
      for (const id of ids) remaining.delete(id)
      return { code: "OK", remaining: [...remaining], ...("ticket_id" in route && { ticket_id: route.ticket_id }),
        ...(route.kind === "review" && { notification_id: route.notice.notification_id }) }
    }),
  })
  return [
    readPackage(async args => {
      const result = await msg.readPackage(args)
      if (result.code === "OK") opened.add(args.package_id)
      return result
    }),
    readRawInBatch({ msg }),
    { name: "readCandidateTickets", description: "读齐本批后查询可见工单。尚未生成正文的工单按 package_refs 核实原包。",
      parameters: obj({}, []), execute: async () => {
        if ([...remaining].some(id => !opened.has(id))) return invalid("先用 readPackage 逐个读取本批原包。")
        const list = await candidates()
        visible = new Map(list.map(c => [c.ticket_id, c]))
        return list
      } },
    decide("createTicket", "将同一事项的包分给一张新工单，Worker 负责整合和填写内容。"),
    decide("attachToTicket", "将同一事项的包作为一组交给可见工单的原 Worker。", { ticket_id: id }),
    decide("recordNotification", "为一组去向未定的包询问用户。发卡后继续处理剩余包，不等答复。", {
      content: str, options: { type: "array", items: obj({ value: str, label: str }, ["value", "label"]), minItems: 2 },
    }),
    decide("extendReview", "先查 readCandidateTickets，再用 readPackage 读齐原卡 package_refs。只提交同一事项的新增包号，不重复询问。", { notification_id: id }),
  ]
}
