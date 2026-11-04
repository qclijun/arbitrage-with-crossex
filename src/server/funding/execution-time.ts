/**
 * How long each venue takes to fill a hedge (spec A): exchange-side create →
 * last update of filled MARKET IOC perp orders in the CrossEx order history,
 * both on the CrossEx clock. Display only; it never feeds the judgement.
 */
import type { CrossexOrder } from 'gate-api';
import { parseSymbol } from '../../core/numbers';

export interface ExecutionTime { samples: number; medianMs: number; maxMs: number }

/** Per exchange; an exchange with no filled market IOC is absent (UNKNOWN). */
export function executionTimes(orders: CrossexOrder[]): Map<string, ExecutionTime> {
  const byExchange = new Map<string, number[]>();
  for (const o of orders) {
    const { exchange, business } = parseSymbol(String(o.symbol ?? ''));
    const ms = Number(o.updateTime) - Number(o.createTime);
    if (business !== 'FUTURE' || o.type !== 'MARKET' || o.timeInForce !== 'IOC' || !(Number(o.executedQty) > 0) || !(ms >= 0)) continue;
    byExchange.set(exchange, [...(byExchange.get(exchange) ?? []), ms]);
  }
  const out = new Map<string, ExecutionTime>();
  for (const [exchange, all] of byExchange) {
    const ms = all.sort((a, b) => a - b);
    const mid = ms.length >> 1;
    const medianMs = ms.length % 2 ? ms[mid]! : Math.round((ms[mid - 1]! + ms[mid]!) / 2);
    out.set(exchange, { samples: ms.length, medianMs, maxMs: ms[ms.length - 1]! });
  }
  return out;
}
