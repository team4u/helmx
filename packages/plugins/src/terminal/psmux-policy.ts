export const APPROVED_3_4_0_COMMIT = 'bfa1503cda5f10b87d168af7f51c2f7564447c07'
export const APPROVED_3_4_0_COMMITS: readonly string[] = [APPROVED_3_4_0_COMMIT]
export const APPROVED_3_4_0_SHORT_COMMIT = APPROVED_3_4_0_COMMIT.slice(0, 7)
export const PSMUX_EXECUTABLE_NAME = 'psmux.exe'

export const recommendedManagedPsmuxPath = (binDir: string | undefined, arch: string): string =>
  `${binDir ?? '<nodeDataDir>\\terminal\\bin'}\\psmux-${APPROVED_3_4_0_SHORT_COMMIT}-${arch}\\${PSMUX_EXECUTABLE_NAME}`
