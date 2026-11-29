/**
 * LateBound: a named, bind-once cell for forward references inside `assembleRuntimeServices`.
 *
 * Why: the kernel's service graph contains real cycles — the `events` snapshot reads the very services that
 * publish through it, `tracker` ↔ `conversations` ↔ `asks` reference each other, `envFabric` ↔ `nodes` and
 * `conversations` ↔ `agentSpawn` are mutually dependent, and `envFabric.envOptions` needs `toolDeps` while
 * `toolDeps` embeds `envFabric`. Closures declared before such a cycle closes must name a service that does not
 * exist yet. Routing every forward reference through a cell makes the dependency explicit (one table to audit)
 * and turns a read-before-bind into a loud `internal_error` instead of the silent `undefined` / `[]` fallbacks
 * that `let` + `?.` used to produce.
 *
 * Scope: a single slot bound exactly once during assembly — deliberately not a registry or DI container.
 */
import { HelmxError } from '@helmx/protocol'

export class LateBound<T> {
  private current: T | undefined

  constructor(private readonly name: string) {}

  /** Bind the assembled instance (exactly once) and return it so callers keep a plain `const` reference. */
  bind(value: T): T {
    if (this.current !== undefined) {
      throw new HelmxError('internal_error', `LateBound('${this.name}') is already bound`, 500)
    }
    this.current = value
    return value
  }

  /** Resolve the bound instance; a read before `bind` fails explicitly (never a silent fallback). */
  get(): T {
    if (this.current === undefined) {
      throw new HelmxError('internal_error', `LateBound('${this.name}') read before bind`, 500)
    }
    return this.current
  }
}
