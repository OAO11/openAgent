// Lazy materialization for the lanes===1 fast path. Backed by a
// Float64Array (stride 2: start, size, …); VirtualItems are constructed on
// first indexed read and cached. Saves the per-item object allocation at
// large list counts where most items are never visible.

import type { VirtualItem } from './index'

type Key = number | string | bigint

// A read-only indexed view like the measured layout, but without even a
// count-sized sparse array or typed backing store. Range, alignment and
// overscan can continue to consume the same geometry after a count change.
export function createFixedMeasurementsView(
  count: number,
  origin: number,
  size: number,
  gap: number,
  getItemKey: (i: number) => Key,
): Array<VirtualItem> {
  const isIndex = (prop: string | symbol): prop is string =>
    typeof prop === 'string' && /^\d+$/.test(prop) && +prop < count && String(+prop) === prop
  return new Proxy<VirtualItem[]>([], {
    get(target, prop, receiver) {
      if (prop === 'length') return count
      if (isIndex(prop)) {
        const index = +prop
        const start = origin + index * (size + gap)
        return { index, key: getItemKey(index), start, size, end: start + size, lane: 0 }
      }
      return Reflect.get(target, prop, receiver)
    },
    has: (target, prop) => isIndex(prop) || Reflect.has(target, prop),
  })
}

export function createLazyMeasurementsView(
  count: number,
  flat: Float64Array,
  getItemKey: (i: number) => Key,
): Array<VirtualItem> {
  const cache: Array<VirtualItem | undefined> = new Array(count)
  return new Proxy(cache as any, {
    get(target, prop, receiver) {
      if (typeof prop === 'string') {
        // Cheap digit-prefix sniff before number coerce.
        const c = prop.charCodeAt(0)
        if (c >= 48 && c <= 57) {
          const i = +prop
          if (Number.isInteger(i) && i >= 0 && i < count) {
            let v = target[i]
            if (!v) {
              const s = flat[i * 2]!
              v = target[i] = {
                index: i,
                key: getItemKey(i),
                start: s,
                size: flat[i * 2 + 1]!,
                end: s + flat[i * 2 + 1]!,
                lane: 0,
              }
            }
            return v
          }
        }
        if (prop === 'length') return count
      }
      return Reflect.get(target, prop, receiver)
    },
  }) as Array<VirtualItem>
}
