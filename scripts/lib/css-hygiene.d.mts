export interface HoverGateViolation {
  line: number
  selector: string
}

export interface FocusRingErasureViolation {
  line: number
  selector: string
}

export declare function findUngatedHoverRules(css: string): HoverGateViolation[]
export declare function findFocusRingErasureRules(css: string): FocusRingErasureViolation[]
export declare function collectSourceCssFiles(repoRoot: string): string[]
