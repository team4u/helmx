export interface FlightOptions {
  casRoot: string | null
  key: string
  signal?: AbortSignal
  waitMs?: number
}

export declare const processBirth: string
export declare function ownerAlive(pid: number, birth: string): boolean
export declare function reapFlights(casRoot: string | null): void
export declare function tryAcquireFlight(options: FlightOptions): (() => void) | null
export declare function acquireFlight(options: FlightOptions): Promise<() => void>
export declare function withFlight<T>(options: FlightOptions, run: () => T | Promise<T>): Promise<T>
