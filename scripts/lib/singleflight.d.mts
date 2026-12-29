export interface FlightOptions {
  casRoot: string | null
  key: string
  signal?: AbortSignal
  waitMs?: number
}

export declare function tryAcquireFlight(options: FlightOptions): (() => void) | null
export declare function acquireFlight(options: FlightOptions): Promise<() => void>
export declare function withFlight<T>(options: FlightOptions, run: () => T | Promise<T>): Promise<T>
