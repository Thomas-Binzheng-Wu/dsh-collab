/**
 * DSH 的请求栅栏适配（2026-12-13 加）。
 *
 * 背景：DSH 0.2.3 把 `connection.requestRejection(req)` 换成了 `connection.admit(facts)`
 *   （返回 `{ peer }` 或 `{ rejection: status }`）。群聊页的所有 /dsh-collab/api/* 都过这道栅栏，
 *   旧代码只认 requestRejection，升级到 0.3.0-rc.1 之后它不存在 → fail-closed 503 →
 *   **整页报错**（页面能开、每个请求都 503）。
 *
 * 现在两代都认：有 requestRejection 就用它，没有就走 admit，都没有才算"栅栏不可用"。
 */

export const GATE_UNAVAILABLE = 503

/** 把 Node 的 IncomingMessage 变成 admit() 要的形状：headers / socket / 绝对 url */
export function admissionFacts(request) {
  const host = request?.headers?.host ?? 'localhost'
  const scheme = request?.socket?.encrypted === true ? 'https' : 'http'
  let url
  try {
    url = new URL(request?.url ?? '/', `${scheme}://${host}`).href
  } catch {
    url = `${scheme}://localhost/`
  }
  return { method: request?.method ?? 'GET', headers: request?.headers ?? {}, socket: request?.socket, url }
}

/**
 * @returns undefined = 放行；数字 = 拒绝（用这个状态码）；GATE_UNAVAILABLE = 栅栏读不到
 */
export function gateStatus(connection, request) {
  if (!connection) return GATE_UNAVAILABLE
  try {
    const reject = connection.requestRejection
    if (typeof reject === 'function') {
      const code = reject.call(connection, request)
      if (code === undefined || code === null || code === false) return undefined
      return typeof code === 'number' ? code : 403
    }
    const admit = connection.admit
    if (typeof admit === 'function') {
      const answer = admit.call(connection, admissionFacts(request))
      if (answer && typeof answer.rejection === 'number') return answer.rejection
      if (answer === undefined) return 403
      return undefined
    }
  } catch {
    // 栅栏自己抛错 = 没放行（fail-closed）
    return 403
  }
  return GATE_UNAVAILABLE
}