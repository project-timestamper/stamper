export const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err)

export const stamped = (message: string): string =>
  `${new Date().toISOString()} ${message}`

export const log = (message: string): void => {
  console.log(stamped(message))
}

export const logError = (message: string): void => {
  console.error(stamped(message))
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null
