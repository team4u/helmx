type TestFilter = (file: string) => boolean
export declare function localTestFilter(repoRoot: string, files: string[]): TestFilter | undefined
export declare function resolveLocalTestFilter(repoRoot: string): TestFilter | undefined
