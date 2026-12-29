// JSON.parse alone loses duplicate property names and can silently round numeric IDs.
// Inspect the wire tokens before a parser discards that information. No request data in errors.
const maxDepth = 128

function invalid(): never {
  throw new SyntaxError('invalid_json')
}

function checkNumber(n: number) {
  if (!Number.isFinite(n) || (Number.isInteger(n) && !Number.isSafeInteger(n))) invalid()
}

// Equivalent JSON number spellings (1.20, 12e-1, 1.2) must compare equal.
// Normalize digits and decimal scale without parsing the significand as a JS number.
function decimal(raw: string): string {
  const [mantissa, exponent = '0'] = raw.split(/[eE]/)
  const point = mantissa.indexOf('.')
  const digits = mantissa.replace('.', '')
  let start = digits[0] === '-' ? 1 : 0
  while (digits[start] === '0') start++
  if (start === digits.length) return '0'
  let end = digits.length
  while (digits[end - 1] === '0') end--
  const places = point < 0 ? 0 : mantissa.length - point - 1
  const scale = Number(exponent) - places + (digits.length - end)
  return (digits[0] === '-' ? '-' : '') + digits.slice(start, end) + 'e' + scale
}

/** Extra lexical checks only. Always pair with a real JSON parser (e.g. Fastify's default). */
export function validateJSONTokens(raw: string): void {
  if (typeof raw !== 'string') invalid()
  const stack: (Set<string> | null)[] = []
  for (let i = 0; i < raw.length;) {
    const c = raw[i++]
    if (c === '{' || c === '[') {
      if (stack.length >= maxDepth) invalid()
      stack.push(c === '{' ? new Set<string>() : null)
    } else if (c === '}' || c === ']') {
      stack.pop()
    } else if (c === '"') {
      const start = i - 1
      while (i < raw.length && raw[i] !== '"') i += raw[i] === '\\' ? 2 : 1
      if (i >= raw.length) invalid()
      const end = ++i
      while (i < raw.length && /\s/.test(raw[i])) i++
      if (raw[i] !== ':') continue
      // Decode only keys. An escaped key and its literal spelling share a namespace.
      const keys = stack.at(-1)
      if (!keys) invalid()
      let key: string
      try {
        key = JSON.parse(raw.slice(start, end))
      } catch {
        invalid()
      }
      if (keys.has(key)) invalid()
      keys.add(key)
    } else if (c === '-' || (c >= '0' && c <= '9')) {
      const start = i - 1
      while (i < raw.length && /[0-9.eE+-]/.test(raw[i])) i++
      const token = raw.slice(start, i)
      const n = Number(token)
      checkNumber(n)
      const encoded = String(n)
      if (token !== encoded && decimal(token) !== decimal(encoded)) invalid()
    }
  }
}

export function parseToolJSON(raw: string): unknown {
  validateJSONTokens(raw)
  try {
    return JSON.parse(raw)
  } catch {
    invalid()
  }
}

export { parseToolJSON as parseWireJSON }

/** Check native object inputs before serialization, including numbers below nested arrays. */
export function validateToolValue(value: unknown): void {
  function visit(item: unknown, depth: number): void {
    if (typeof item === 'number') return checkNumber(item)
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return
    if (typeof item !== 'object' || depth >= maxDepth) invalid()
    if (Array.isArray(item)) {
      for (const child of item) visit(child, depth + 1)
    } else {
      const prototype = Object.getPrototypeOf(item)
      if (prototype !== null && prototype !== Object.prototype) invalid()
      for (const child of Object.values(item)) visit(child, depth + 1)
    }
  }
  visit(value, 0)
}
