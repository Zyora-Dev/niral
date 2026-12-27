// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 ZyoraLabs. Runtime Library Exception applies — see LICENSE.
// The types every program knows, written as NiralScript. The checker reads a
// declaration the first time a program needs it. Members keyed by symbols are left
// out: iteration is read off the type itself.
export const LIBRARY = `
type PropertyKey = string | number | symbol
type Partial<T> = { [K in keyof T]?: T[K] }
type Required<T> = { [K in keyof T]-?: T[K] }
type Readonly<T> = { readonly [K in keyof T]: T[K] }
type Pick<T, K extends keyof T> = { [P in K]: T[P] }
type Record<K extends string | number | symbol, T> = { [P in K]: T }
type Exclude<T, U> = T extends U ? never : T
type Extract<T, U> = T extends U ? T : never
type Omit<T, K extends string | number | symbol> = Pick<T, Exclude<keyof T, K>>
type NonNullable<T> = T & {}
type Parameters<T extends (...args: any) => any> = T extends (...args: infer P) => any ? P : never
type ConstructorParameters<T extends abstract new (...args: any) => any> = T extends abstract new (...args: infer P) => any ? P : never
type ReturnType<T extends (...args: any) => any> = T extends (...args: any) => infer R ? R : any
type InstanceType<T extends abstract new (...args: any) => any> = T extends abstract new (...args: any) => infer R ? R : any
type Awaited<T> = T extends Promise<infer U> ? Awaited<U> : T

interface Function {
  readonly name: string
  readonly length: number
  prototype: any
  apply(self: any, args?: any): any
  call(self: any, ...args: any[]): any
  bind(self: any, ...args: any[]): any
  toString(): string
}
interface Object {
  constructor: Function
  toString(): string
  toLocaleString(): string
  valueOf(): any
  hasOwnProperty(key: string | number | symbol): boolean
  isPrototypeOf(value: any): boolean
  propertyIsEnumerable(key: string | number | symbol): boolean
}
interface Boolean { valueOf(): boolean }
interface Symbol { readonly description: string | undefined; valueOf(): symbol }
interface BigInt { toString(radix?: number): string; toLocaleString(locales?: any, options?: any): string; valueOf(): bigint }
interface Number {
  toString(radix?: number): string
  toFixed(digits?: number): string
  toExponential(digits?: number): string
  toPrecision(digits?: number): string
  toLocaleString(locales?: any, options?: any): string
  valueOf(): number
}
interface RegExpMatchArray {
  [index: number]: string
  index?: number
  input?: string
  groups?: { [key: string]: string }
  readonly length: number
}
interface String {
  readonly length: number
  at(index: number): string | undefined
  charAt(index: number): string
  charCodeAt(index: number): number
  codePointAt(index: number): number | undefined
  concat(...parts: string[]): string
  endsWith(text: string, end?: number): boolean
  includes(text: string, start?: number): boolean
  indexOf(text: string, start?: number): number
  isWellFormed(): boolean
  lastIndexOf(text: string, start?: number): number
  localeCompare(text: string, locales?: any, options?: any): number
  match(pattern: string | RegExp): any
  matchAll(pattern: RegExp): Iterable<any>
  normalize(form?: string): string
  padEnd(length: number, fill?: string): string
  padStart(length: number, fill?: string): string
  repeat(count: number): string
  replace(pattern: string | RegExp, text: string): string
  replace(pattern: string | RegExp, replacer: (match: string, ...args: any[]) => string): string
  replaceAll(pattern: string | RegExp, text: string): string
  replaceAll(pattern: string | RegExp, replacer: (match: string, ...args: any[]) => string): string
  search(pattern: string | RegExp): number
  slice(start?: number, end?: number): string
  split(separator: string | RegExp, limit?: number): string[]
  startsWith(text: string, start?: number): boolean
  substr(start: number, length?: number): string
  substring(start: number, end?: number): string
  toLocaleLowerCase(locales?: any): string
  toLocaleUpperCase(locales?: any): string
  toLowerCase(): string
  toString(): string
  toUpperCase(): string
  toWellFormed(): string
  trim(): string
  trimEnd(): string
  trimLeft(): string
  trimRight(): string
  trimStart(): string
  valueOf(): string
}
interface ReadonlyArray<T> {
  readonly length: number
  at(index: number): T | undefined
  concat(...items: (T | readonly T[])[]): T[]
  entries(): Iterable<[number, T]>
  every<S extends T>(test: (value: T, index: number, array: readonly T[]) => value is S): boolean
  every(test: (value: T, index: number, array: readonly T[]) => unknown): boolean
  filter<S extends T>(test: (value: T, index: number, array: readonly T[]) => value is S): S[]
  filter(test: (value: T, index: number, array: readonly T[]) => unknown): T[]
  find<S extends T>(test: (value: T, index: number, array: readonly T[]) => value is S): S | undefined
  find(test: (value: T, index: number, array: readonly T[]) => unknown): T | undefined
  findIndex(test: (value: T, index: number, array: readonly T[]) => unknown): number
  findLast<S extends T>(test: (value: T, index: number, array: readonly T[]) => value is S): S | undefined
  findLast(test: (value: T, index: number, array: readonly T[]) => unknown): T | undefined
  findLastIndex(test: (value: T, index: number, array: readonly T[]) => unknown): number
  flat(): (T extends readonly (infer U)[] ? U : T)[]
  flat(depth: number): any[]
  flatMap<U>(change: (value: T, index: number, array: readonly T[]) => U | readonly U[]): U[]
  forEach(run: (value: T, index: number, array: readonly T[]) => void): void
  includes(value: T, start?: number): boolean
  indexOf(value: T, start?: number): number
  join(separator?: string): string
  keys(): Iterable<number>
  lastIndexOf(value: T, start?: number): number
  map<U>(change: (value: T, index: number, array: readonly T[]) => U): U[]
  reduce(join: (total: T, value: T, index: number, array: readonly T[]) => T): T
  reduce<U>(join: (total: U, value: T, index: number, array: readonly T[]) => U, start: U): U
  reduceRight(join: (total: T, value: T, index: number, array: readonly T[]) => T): T
  reduceRight<U>(join: (total: U, value: T, index: number, array: readonly T[]) => U, start: U): U
  slice(start?: number, end?: number): T[]
  some(test: (value: T, index: number, array: readonly T[]) => unknown): boolean
  toReversed(): T[]
  toSorted(order?: (left: T, right: T) => number): T[]
  toSpliced(start: number, count?: number, ...items: T[]): T[]
  toLocaleString(): string
  toString(): string
  values(): Iterable<T>
  with(index: number, value: T): T[]
}
interface Array<T> extends ReadonlyArray<T> {
  length: number
  copyWithin(target: number, start: number, end?: number): T[]
  fill(value: T, start?: number, end?: number): T[]
  pop(): T | undefined
  push(...items: T[]): number
  reverse(): T[]
  shift(): T | undefined
  sort(order?: (left: T, right: T) => number): T[]
  splice(start: number, count?: number, ...items: T[]): T[]
  unshift(...items: T[]): number
}
interface ReadonlyMap<K, V> {
  readonly size: number
  entries(): Iterable<[K, V]>
  forEach(run: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void
  get(key: K): V | undefined
  has(key: K): boolean
  keys(): Iterable<K>
  values(): Iterable<V>
}
interface Map<K, V> extends ReadonlyMap<K, V> {
  clear(): void
  delete(key: K): boolean
  set(key: K, value: V): Map<K, V>
}
interface ReadonlySet<T> {
  readonly size: number
  difference(other: ReadonlySet<any>): Set<T>
  entries(): Iterable<[T, T]>
  forEach(run: (value: T, key: T, set: ReadonlySet<T>) => void): void
  has(value: T): boolean
  intersection(other: ReadonlySet<any>): Set<T>
  isDisjointFrom(other: ReadonlySet<any>): boolean
  isSubsetOf(other: ReadonlySet<any>): boolean
  isSupersetOf(other: ReadonlySet<any>): boolean
  keys(): Iterable<T>
  symmetricDifference<U>(other: ReadonlySet<U>): Set<T | U>
  union<U>(other: ReadonlySet<U>): Set<T | U>
  values(): Iterable<T>
}
interface Set<T> extends ReadonlySet<T> {
  add(value: T): Set<T>
  clear(): void
  delete(value: T): boolean
}
interface WeakMap<K, V> { delete(key: K): boolean; get(key: K): V | undefined; has(key: K): boolean; set(key: K, value: V): WeakMap<K, V> }
interface WeakSet<T> { add(value: T): WeakSet<T>; delete(value: T): boolean; has(value: T): boolean }
interface Promise<T> {
  then<A, B>(done: (value: T) => A | Promise<A>, failed: (reason: any) => B | Promise<B>): Promise<A | B>
  then<A>(done: (value: T) => A | Promise<A>): Promise<A>
  then(): Promise<T>
  catch<B>(failed: (reason: any) => B | Promise<B>): Promise<T | B>
  finally(run: () => void): Promise<T>
}
interface Iterator<T> {
  next(value?: any): { done?: boolean, value: any }
  return(value?: any): { done?: boolean, value: any }
  throw(reason?: any): { done?: boolean, value: any }
  drop(count: number): Iterable<T>
  every(test: (value: T, index: number) => unknown): boolean
  filter(test: (value: T, index: number) => unknown): Iterable<T>
  find(test: (value: T, index: number) => unknown): T | undefined
  flatMap<U>(change: (value: T, index: number) => Iterable<U>): Iterable<U>
  forEach(run: (value: T, index: number) => void): void
  map<U>(change: (value: T, index: number) => U): Iterable<U>
  reduce<U>(join: (total: U, value: T, index: number) => U, start: U): U
  some(test: (value: T, index: number) => unknown): boolean
  take(count: number): Iterable<T>
  toArray(): T[]
}
interface AsyncIterator<T> {
  next(value?: any): Promise<{ done?: boolean, value: any }>
  return(value?: any): Promise<{ done?: boolean, value: any }>
  throw(reason?: any): Promise<{ done?: boolean, value: any }>
}
interface RegExp {
  lastIndex: number
  readonly dotAll: boolean
  readonly flags: string
  readonly global: boolean
  readonly hasIndices: boolean
  readonly ignoreCase: boolean
  readonly multiline: boolean
  readonly source: string
  readonly sticky: boolean
  readonly unicode: boolean
  readonly unicodeSets: boolean
  exec(text: string): any
  test(text: string): boolean
  toString(): string
}
interface Error { name: string; message: string; stack?: string; cause?: unknown; toString(): string }
interface Date {
  getDate(): number
  getDay(): number
  getFullYear(): number
  getHours(): number
  getMilliseconds(): number
  getMinutes(): number
  getMonth(): number
  getSeconds(): number
  getTime(): number
  getTimezoneOffset(): number
  getUTCDate(): number
  getUTCDay(): number
  getUTCFullYear(): number
  getUTCHours(): number
  getUTCMilliseconds(): number
  getUTCMinutes(): number
  getUTCMonth(): number
  getUTCSeconds(): number
  setDate(day: number): number
  setFullYear(year: number, month?: number, day?: number): number
  setHours(hours: number, minutes?: number, seconds?: number, ms?: number): number
  setMilliseconds(ms: number): number
  setMinutes(minutes: number, seconds?: number, ms?: number): number
  setMonth(month: number, day?: number): number
  setSeconds(seconds: number, ms?: number): number
  setTime(time: number): number
  setUTCDate(day: number): number
  setUTCFullYear(year: number, month?: number, day?: number): number
  setUTCHours(hours: number, minutes?: number, seconds?: number, ms?: number): number
  setUTCMilliseconds(ms: number): number
  setUTCMinutes(minutes: number, seconds?: number, ms?: number): number
  setUTCMonth(month: number, day?: number): number
  setUTCSeconds(seconds: number, ms?: number): number
  toDateString(): string
  toISOString(): string
  toJSON(key?: any): string
  toLocaleDateString(locales?: any, options?: any): string
  toLocaleString(locales?: any, options?: any): string
  toLocaleTimeString(locales?: any, options?: any): string
  toString(): string
  toTimeString(): string
  toUTCString(): string
  valueOf(): number
}
`;
